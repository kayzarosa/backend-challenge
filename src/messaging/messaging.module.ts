import type { SQSClient } from "@aws-sdk/client-sqs";
import { EntityManager } from "@mikro-orm/postgresql";
import {
  Logger,
  Module,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import type { AppLogger } from "../shared/application/logger";
import type { Metrics } from "../shared/application/metrics";
import {
  PollingWorker,
  type WorkerLogger,
} from "../shared/application/polling-worker";
import type { Clock } from "../shared/application/ports";
import {
  CLOCK,
  LOGGER,
  METRICS,
  QUEUE_URLS,
  SQS_CLIENT,
} from "../shared/infrastructure/tokens";
import { ReprocessPendingReferencesUseCase } from "../wagering/application/reprocess-pending-references";
import { SubmitWagerTransactionUseCase } from "../wagering/application/submit-wager-transaction";
import { WageringModule } from "../wagering/wagering.module";
import { OutboxPublisher } from "./application/outbox-publisher";
import { WagerMessageHandler } from "./application/wager-message-handler";
import { PostgresOutboxUnitOfWork } from "./infrastructure/postgres-outbox-store";
import {
  createSqsClient,
  ensureQueues,
  MAX_RECEIVE_COUNT,
  type QueueUrls,
} from "./infrastructure/sqs";
import { SqsConsumer } from "./infrastructure/sqs-consumer";
import { SqsEventPublisher } from "./infrastructure/sqs-event-publisher";

const OUTBOX_BATCH_SIZE = Number(process.env.OUTBOX_BATCH_SIZE ?? 100);
const OUTBOX_SEND_CONCURRENCY = Number(
  process.env.OUTBOX_SEND_CONCURRENCY ?? 4,
);
const OUTBOX_WORKER = Symbol("OUTBOX_WORKER");
const PENDING_REFERENCE_WORKER = Symbol("PENDING_REFERENCE_WORKER");

const roleEnabled = (name: string): boolean => process.env[name] !== "0";

class WorkerRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(
    private readonly worker: PollingWorker,
    private readonly enabled: boolean,
  ) {}

  onApplicationBootstrap(): void {
    if (this.enabled) this.worker.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker.stop();
  }
}

class ConsumerRunner implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(
    private readonly consumer: SqsConsumer,
    private readonly enabled: boolean,
  ) {}

  onApplicationBootstrap(): void {
    if (this.enabled) this.consumer.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.consumer.stop();
  }
}

const loggerFor = (name: string): WorkerLogger => {
  const logger = new Logger(name);
  return {
    error: (message, error) =>
      logger.error(
        JSON.stringify({
          msg: message,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
  };
};

@Module({
  imports: [WageringModule],
  providers: [
    { provide: SQS_CLIENT, useFactory: () => createSqsClient() },
    {
      provide: QUEUE_URLS,
      useFactory: (client: SQSClient) => ensureQueues(client),
      inject: [SQS_CLIENT],
    },
    {
      provide: OutboxPublisher,
      useFactory: (
        em: EntityManager,
        client: SQSClient,
        urls: QueueUrls,
        clock: Clock,
        metrics: Metrics,
      ) =>
        new OutboxPublisher(
          new PostgresOutboxUnitOfWork(em),
          new SqsEventPublisher(client, urls.events, OUTBOX_SEND_CONCURRENCY),
          clock,
          OUTBOX_BATCH_SIZE,
          metrics,
        ),
      inject: [EntityManager, SQS_CLIENT, QUEUE_URLS, CLOCK, METRICS],
    },
    {
      provide: OUTBOX_WORKER,
      useFactory: (publisher: OutboxPublisher) =>
        new WorkerRunner(
          new PollingWorker(
            async () => (await publisher.publishOnce()).claimed > 0,
            Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 500),
            loggerFor("OutboxWorker"),
            "outbox",
          ),
          roleEnabled("OUTBOX_WORKER_ENABLED"),
        ),
      inject: [OutboxPublisher],
    },
    {
      provide: PENDING_REFERENCE_WORKER,
      useFactory: (useCase: ReprocessPendingReferencesUseCase) =>
        new WorkerRunner(
          new PollingWorker(
            async () => (await useCase.runOnce()).checked > 0,
            Number(process.env.PENDING_REFERENCE_POLL_INTERVAL_MS ?? 1000),
            loggerFor("PendingReferenceWorker"),
            "pending-reference",
          ),
          roleEnabled("PENDING_REFERENCE_WORKER_ENABLED"),
        ),
      inject: [ReprocessPendingReferencesUseCase],
    },
    {
      provide: ConsumerRunner,
      useFactory: (
        client: SQSClient,
        urls: QueueUrls,
        useCase: SubmitWagerTransactionUseCase,
        metrics: Metrics,
        logger: AppLogger,
      ) =>
        new ConsumerRunner(
          new SqsConsumer(
            client,
            new WagerMessageHandler(useCase, MAX_RECEIVE_COUNT),
            {
              requestsUrl: urls.requests,
              dlqUrl: urls.requestsDlq,
              waitTimeSeconds: Number(process.env.CONSUMER_WAIT_SECONDS ?? 5),
              metrics: {
                processed: () => undefined,
                duplicate: () => undefined,
                retried: (reason) => metrics.retry("consumer", reason),
                deadLettered: (reason) => metrics.deadLettered(reason),
              },
              logger: {
                info: (event) => logger.info(String(event.msg), event),
                error: (event) => logger.error(String(event.msg), event),
              },
              onBeforeAck:
                process.env.FAULT_CRASH_BEFORE_ACK === "1"
                  ? () => process.kill(process.pid, "SIGKILL")
                  : undefined,
            },
          ),
          roleEnabled("CONSUMER_ENABLED"),
        ),
      inject: [
        SQS_CLIENT,
        QUEUE_URLS,
        SubmitWagerTransactionUseCase,
        METRICS,
        LOGGER,
      ],
    },
  ],
  exports: [SQS_CLIENT, QUEUE_URLS, OutboxPublisher],
})
export class MessagingModule {}

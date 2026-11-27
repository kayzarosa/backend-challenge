import { GetQueueAttributesCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { EntityManager } from "@mikro-orm/postgresql";
import { type DynamicModule, Module } from "@nestjs/common";
import type { QueueUrls } from "../messaging/infrastructure/sqs";
import { MessagingModule } from "../messaging/messaging.module";
import { QUEUE_URLS, SQS_CLIENT } from "../shared/infrastructure/tokens";
import { HealthService, type ReadinessCheck } from "./health";
import { HealthController } from "./health.controller";

class ShutdownHook {
  constructor(private readonly health: HealthService) {}

  beforeApplicationShutdown(): void {
    this.health.markShuttingDown();
  }
}

const SHUTDOWN_HOOK = Symbol("HEALTH_SHUTDOWN_HOOK");

@Module({})
export class HealthModule {
  static forRoot(options: { sqs: boolean }): DynamicModule {
    const postgres = (em: EntityManager): ReadinessCheck => ({
      name: "postgres",
      check: async () => {
        await em.execute("select 1");
      },
    });
    const sqs = (client: SQSClient, urls: QueueUrls): ReadinessCheck => ({
      name: "sqs",
      check: async () => {
        await client.send(
          new GetQueueAttributesCommand({
            QueueUrl: urls.requests,
            AttributeNames: ["QueueArn"],
          }),
        );
      },
    });

    return {
      module: HealthModule,
      imports: options.sqs ? [MessagingModule] : [],
      controllers: [HealthController],
      providers: [
        {
          provide: HealthService,
          useFactory: (
            em: EntityManager,
            client?: SQSClient,
            urls?: QueueUrls,
          ) =>
            new HealthService([
              postgres(em),
              ...(client && urls ? [sqs(client, urls)] : []),
            ]),
          inject: options.sqs
            ? [EntityManager, SQS_CLIENT, QUEUE_URLS]
            : [EntityManager],
        },
        {
          provide: SHUTDOWN_HOOK,
          useFactory: (health: HealthService) => new ShutdownHook(health),
          inject: [HealthService],
        },
      ],
    };
  }
}

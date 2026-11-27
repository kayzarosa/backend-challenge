import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type {
  HandlerOutcome,
  WagerMessageHandler,
} from "../application/wager-message-handler";

export interface ConsumerMetrics {
  processed(status: string): void;
  duplicate(): void;
  retried(reason: string): void;
  deadLettered(reason: string): void;
}

export const noopConsumerMetrics: ConsumerMetrics = {
  processed: () => undefined,
  duplicate: () => undefined,
  retried: () => undefined,
  deadLettered: () => undefined,
};

export interface ConsumerLogger {
  info(event: Record<string, unknown>): void;
  error(event: Record<string, unknown>): void;
}

export interface SqsConsumerOptions {
  requestsUrl: string;
  dlqUrl: string;
  waitTimeSeconds?: number;
  retryBackoffBaseSeconds?: number;
  retryBackoffMaxSeconds?: number;
  metrics?: ConsumerMetrics;
  logger?: ConsumerLogger;
  onBeforeAck?: () => void;
}

const consoleLogger: ConsumerLogger = {
  info: (event) => console.log(JSON.stringify({ level: "info", ...event })),
  error: (event) => console.error(JSON.stringify({ level: "error", ...event })),
};

export class SqsConsumer {
  private running = false;
  private loop: Promise<void> | undefined;
  private pollAbort: AbortController | undefined;
  private readonly inFlight = new Set<Promise<void>>();

  private readonly waitTimeSeconds: number;
  private readonly backoffBase: number;
  private readonly backoffMax: number;
  private readonly metrics: ConsumerMetrics;
  private readonly logger: ConsumerLogger;

  constructor(
    private readonly client: Pick<SQSClient, "send">,
    private readonly handler: WagerMessageHandler,
    private readonly options: SqsConsumerOptions,
  ) {
    this.waitTimeSeconds = options.waitTimeSeconds ?? 5;
    this.backoffBase = options.retryBackoffBaseSeconds ?? 2;
    this.backoffMax = options.retryBackoffMaxSeconds ?? 300;
    this.metrics = options.metrics ?? noopConsumerMetrics;
    this.logger = options.logger ?? consoleLogger;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.pollAbort?.abort();
    await this.loop;
    await Promise.allSettled([...this.inFlight]);
  }

  private async run(): Promise<void> {
    while (this.running) {
      let messages: Message[] = [];
      try {
        messages = await this.receive();
      } catch (error) {
        if (this.running) {
          this.logger.error({ msg: "receive failed", error: describe(error) });
          await Bun.sleep(1000);
        }
        continue;
      }
      if (messages.length === 0) continue;

      const batch = this.processBatch(messages);
      this.inFlight.add(batch);
      await batch.finally(() => this.inFlight.delete(batch));
    }
  }

  private async receive(): Promise<Message[]> {
    this.pollAbort = new AbortController();
    const result = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: this.options.requestsUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: this.waitTimeSeconds,
        MessageSystemAttributeNames: ["All"],
      }),
      { abortSignal: this.pollAbort.signal },
    );
    return result.Messages ?? [];
  }

  private async processBatch(messages: Message[]): Promise<void> {
    const groups = new Map<string, Message[]>();
    for (const message of messages) {
      const group = message.Attributes?.MessageGroupId ?? "default";
      groups.set(group, [...(groups.get(group) ?? []), message]);
    }
    await Promise.all(
      [...groups.values()].map(async (queue) => {
        for (const message of queue) {
          if (!this.running) {
            await this.release(message);
            continue;
          }
          await this.processOne(message);
        }
      }),
    );
  }

  private async processOne(message: Message): Promise<void> {
    const receiveCount = Number(
      message.Attributes?.ApproximateReceiveCount ?? 1,
    );
    let outcome: HandlerOutcome;
    try {
      outcome = await this.handler.handle(message.Body ?? "", receiveCount);
    } catch (error) {
      outcome = { action: "retry", reason: `HANDLER_CRASH:${describe(error)}` };
    }

    try {
      switch (outcome.action) {
        case "ack":
          this.options.onBeforeAck?.();
          await this.delete(message);
          this.metrics.processed(outcome.status);
          if (outcome.duplicate) this.metrics.duplicate();
          return;
        case "retry":
          await this.delay(message, receiveCount);
          this.metrics.retried(outcome.reason);
          this.logger.info({
            msg: "message will be retried",
            messageId: outcome.messageId,
            sqsMessageId: message.MessageId,
            reason: outcome.reason,
            receiveCount,
          });
          return;
        case "dead-letter":
          await this.deadLetter(message, outcome.reason, receiveCount);
          this.metrics.deadLettered(outcome.reason);
          this.logger.error({
            msg: "message sent to DLQ",
            messageId: outcome.messageId,
            sqsMessageId: message.MessageId,
            reason: outcome.reason,
            receiveCount,
          });
          return;
      }
    } catch (error) {
      this.logger.error({
        msg: "could not settle message, it will be redelivered",
        messageId: outcome.messageId,
        sqsMessageId: message.MessageId,
        action: outcome.action,
        error: describe(error),
      });
    }
  }

  private async delete(message: Message): Promise<void> {
    await this.client.send(
      new DeleteMessageCommand({
        QueueUrl: this.options.requestsUrl,
        ReceiptHandle: message.ReceiptHandle,
      }),
    );
  }

  private async delay(message: Message, receiveCount: number): Promise<void> {
    const seconds = Math.min(
      this.backoffBase * 2 ** (receiveCount - 1),
      this.backoffMax,
    );
    await this.client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.options.requestsUrl,
        ReceiptHandle: message.ReceiptHandle,
        VisibilityTimeout: Math.round(seconds),
      }),
    );
  }

  private async release(message: Message): Promise<void> {
    try {
      await this.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: this.options.requestsUrl,
          ReceiptHandle: message.ReceiptHandle,
          VisibilityTimeout: 0,
        }),
      );
    } catch (error) {
      this.logger.error({
        msg: "could not release message",
        error: describe(error),
      });
    }
  }

  private async deadLetter(
    message: Message,
    reason: string,
    receiveCount: number,
  ): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.options.dlqUrl,
        MessageBody: message.Body ?? "",
        MessageGroupId: message.Attributes?.MessageGroupId ?? "default",
        MessageDeduplicationId: `${message.MessageId}:dlq`,
        MessageAttributes: {
          failureReason: { DataType: "String", StringValue: reason },
          receiveCount: {
            DataType: "Number",
            StringValue: String(receiveCount),
          },
          originalMessageId: {
            DataType: "String",
            StringValue: message.MessageId ?? "unknown",
          },
        },
      }),
    );
    await this.delete(message);
  }
}

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

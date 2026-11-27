import {
  SendMessageBatchCommand,
  type SendMessageBatchRequestEntry,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { EventPublisher } from "../application/outbox-publisher";
import type { OutboxMessage } from "../domain/outbox-message";

const SQS_BATCH_LIMIT = 10;

const groupOf = (message: OutboxMessage): string => {
  const data = message.payload.data as { walletId?: unknown } | undefined;
  return typeof data?.walletId === "string"
    ? data.walletId
    : message.aggregateId;
};

const entryFor = (
  message: OutboxMessage,
  index: number,
): SendMessageBatchRequestEntry => ({
  Id: String(index),
  MessageBody: JSON.stringify(message.payload),
  MessageGroupId: groupOf(message),
  MessageDeduplicationId: message.id,
  MessageAttributes: {
    eventType: { DataType: "String", StringValue: message.eventType },
  },
});

export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly client: Pick<SQSClient, "send">,
    private readonly queueUrl: string,
    private readonly concurrency = 4,
  ) {}

  async publishBatch(messages: OutboxMessage[]): Promise<OutboxMessage[]> {
    const chunks: OutboxMessage[][] = [];
    for (let i = 0; i < messages.length; i += SQS_BATCH_LIMIT) {
      chunks.push(messages.slice(i, i + SQS_BATCH_LIMIT));
    }

    const published: OutboxMessage[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < chunks.length) {
        const chunk = chunks[cursor++] as OutboxMessage[];
        published.push(...(await this.sendChunk(chunk)));
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, chunks.length) }, worker),
    );
    return published;
  }

  private async sendChunk(chunk: OutboxMessage[]): Promise<OutboxMessage[]> {
    try {
      const result = await this.client.send(
        new SendMessageBatchCommand({
          QueueUrl: this.queueUrl,
          Entries: chunk.map(entryFor),
        }),
      );
      const rejected = new Set((result.Failed ?? []).map((entry) => entry.Id));
      return chunk.filter((_, index) => !rejected.has(String(index)));
    } catch {
      return [];
    }
  }
}

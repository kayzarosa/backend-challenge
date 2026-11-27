import { type Metrics, noopMetrics } from "../../shared/application/metrics";
import type { Clock } from "../../shared/application/ports";
import type { OutboxMessage } from "../domain/outbox-message";

export interface EventPublisher {
  publishBatch(messages: OutboxMessage[]): Promise<OutboxMessage[]>;
}

export const publishEach = (
  publishOne: (message: OutboxMessage) => Promise<void>,
): EventPublisher => ({
  publishBatch: async (messages) => {
    const published: OutboxMessage[] = [];
    for (const message of messages) {
      try {
        await publishOne(message);
        published.push(message);
      } catch {}
    }
    return published;
  },
});

export interface OutboxStore {
  claimDue(now: Date, limit: number): Promise<OutboxMessage[]>;
  saveMany(messages: OutboxMessage[]): Promise<void>;
}

export interface OutboxUnitOfWork {
  run<T>(work: (store: OutboxStore) => Promise<T>): Promise<T>;
}

export interface PublishReport {
  claimed: number;
  published: number;
  failed: number;
}

export class OutboxPublisher {
  constructor(
    private readonly uow: OutboxUnitOfWork,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly batchSize = 100,
    private readonly metrics: Metrics = noopMetrics,
  ) {}

  publishOnce(): Promise<PublishReport> {
    return this.uow.run(async (store) => {
      const claimStartedAt = performance.now();
      const batch = await store.claimDue(this.clock.now(), this.batchSize);
      if (batch.length === 0) return { claimed: 0, published: 0, failed: 0 };
      this.phase("claim", claimStartedAt);

      const publishStartedAt = performance.now();
      let delivered: OutboxMessage[];
      try {
        delivered = await this.publisher.publishBatch(batch);
      } catch {
        delivered = [];
      }
      this.phase("publish", publishStartedAt);
      const deliveredIds = new Set(delivered.map((message) => message.id));
      const at = this.clock.now();

      let failed = 0;
      for (const message of batch) {
        if (deliveredIds.has(message.id)) {
          message.markPublished(at);
        } else {
          message.scheduleRetry(at);
          this.metrics.retry("outbox", "publish_failed");
          failed += 1;
        }
      }

      const saveStartedAt = performance.now();
      await store.saveMany(batch);
      this.phase("save", saveStartedAt);
      this.metrics.outboxPublished(batch.length - failed);
      return {
        claimed: batch.length,
        published: batch.length - failed,
        failed,
      };
    });
  }

  private phase(name: string, startedAt: number): void {
    this.metrics.outboxPhaseSeconds(
      name,
      (performance.now() - startedAt) / 1000,
    );
  }
}

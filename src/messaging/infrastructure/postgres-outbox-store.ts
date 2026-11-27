import type { EntityManager } from "@mikro-orm/postgresql";
import type {
  OutboxStore,
  OutboxUnitOfWork,
} from "../application/outbox-publisher";
import { OutboxMessage } from "../domain/outbox-message";

interface OutboxDbRow {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  occurred_at: string;
  attempts: number;
  next_attempt_at: string | null;
  published_at: string | null;
}

const iso = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${column}`;

const COLUMNS = `id, aggregate_id, event_type, payload, ${iso("occurred_at")}, attempts, ${iso("next_attempt_at")}, ${iso("published_at")}`;

const toDomain = (row: OutboxDbRow): OutboxMessage =>
  OutboxMessage.rehydrate({
    id: row.id,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: row.payload,
    occurredAt: new Date(row.occurred_at),
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at
      ? new Date(row.next_attempt_at)
      : undefined,
    publishedAt: row.published_at ? new Date(row.published_at) : undefined,
  });

export class PostgresOutboxStore implements OutboxStore {
  constructor(private readonly em: EntityManager) {}

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    const rows = (await this.em.execute(
      `with heads as (
         select distinct on (grp) id, next_attempt_at
         from (
           select id, next_attempt_at, occurred_at,
                  coalesce(payload->'data'->>'walletId', aggregate_id::text) as grp
           from outbox_messages
           where published_at is null
         ) pending
         order by grp, occurred_at, id
       )
       select ${COLUMNS}
       from outbox_messages
       where published_at is null
         and id in (
         select id from heads
         where next_attempt_at is null or next_attempt_at <= ?
       )
       order by occurred_at, id
       limit ?
       for update skip locked`,
      [now, limit],
    )) as unknown as OutboxDbRow[];
    return rows.map(toDomain);
  }

  async saveMany(messages: OutboxMessage[]): Promise<void> {
    const published = messages.filter((message) => message.publishedAt);
    const retried = messages.filter((message) => !message.publishedAt);

    const publishedAt = published[0]?.publishedAt;
    if (publishedAt) {
      await this.em.execute(
        `update outbox_messages set published_at = ? where id in (?)`,
        [publishedAt, published.map((message) => message.id)],
      );
    }
    for (const message of retried) {
      await this.em.execute(
        `update outbox_messages set attempts = ?, next_attempt_at = ? where id = ?`,
        [message.attempts, message.nextAttemptAt ?? null, message.id],
      );
    }
  }
}

export class PostgresOutboxUnitOfWork implements OutboxUnitOfWork {
  constructor(private readonly em: EntityManager) {}

  run<T>(work: (store: OutboxStore) => Promise<T>): Promise<T> {
    return this.em
      .fork()
      .transactional((em) => work(new PostgresOutboxStore(em)));
  }
}

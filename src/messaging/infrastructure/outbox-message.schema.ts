import { EntitySchema } from "@mikro-orm/core";

export interface OutboxMessageRow {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt: Date | null;
  publishedAt: Date | null;
}

export const OutboxMessageSchema = new EntitySchema<OutboxMessageRow>({
  name: "OutboxMessageRow",
  tableName: "outbox_messages",
  properties: {
    id: { type: "uuid", primary: true },
    aggregateId: { type: "uuid" },
    eventType: { type: "string" },
    payload: { type: "json" },
    occurredAt: { type: "Date" },
    attempts: { type: "integer", default: 0 },
    nextAttemptAt: { type: "Date", nullable: true },
    publishedAt: { type: "Date", nullable: true },
  },
});

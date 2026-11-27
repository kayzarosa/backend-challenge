import { EntitySchema } from "@mikro-orm/core";

export interface WagerTransactionRow {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  amount: string;
  currency: string;
  status: string;
  observedBalance: string;
  referenceAttempts: number;
  nextReferenceAttemptAt: Date | null;
  referenceExternalTransactionId: string | null;
  referenceTransactionId: string | null;
  failureCode: string | null;
  createdAt: Date;
  processedAt: Date | null;
}

export const WagerTransactionSchema = new EntitySchema<WagerTransactionRow>({
  name: "WagerTransactionRow",
  tableName: "wager_transactions",
  properties: {
    id: { type: "uuid", primary: true },
    providerId: { type: "string" },
    externalTransactionId: { type: "string" },
    idempotencyKey: { type: "string" },
    payloadHash: { type: "string" },
    walletId: { type: "uuid" },
    playerId: { type: "uuid" },
    roundId: { type: "string" },
    gameId: { type: "string" },
    kind: { type: "string" },
    amount: { type: "decimal", precision: 19, scale: 2 },
    currency: { type: "string", length: 3 },
    status: { type: "string" },
    observedBalance: { type: "decimal", precision: 19, scale: 2 },
    referenceAttempts: { type: "integer", default: 0 },
    nextReferenceAttemptAt: { type: "Date", nullable: true },
    referenceExternalTransactionId: { type: "string", nullable: true },
    referenceTransactionId: { type: "uuid", nullable: true },
    failureCode: { type: "string", nullable: true },
    createdAt: { type: "Date" },
    processedAt: { type: "Date", nullable: true },
  },
  uniques: [
    { properties: ["idempotencyKey"] },
    { properties: ["providerId", "externalTransactionId"] },
  ],
});

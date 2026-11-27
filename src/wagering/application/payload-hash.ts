import { createHash } from "node:crypto";
import type { MoneyProps } from "../../shared/domain/money";

export interface HashablePayload {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
}

export const computePayloadHash = (payload: HashablePayload): string => {
  const canonical = JSON.stringify({
    externalTransactionId: payload.externalTransactionId,
    gameId: payload.gameId,
    kind: payload.kind,
    money: { amount: payload.money.amount, currency: payload.money.currency },
    playerId: payload.playerId,
    providerId: payload.providerId,
    ...(payload.referenceExternalTransactionId !== undefined && {
      referenceExternalTransactionId: payload.referenceExternalTransactionId,
    }),
    roundId: payload.roundId,
    walletId: payload.walletId,
  });
  return createHash("sha256").update(canonical).digest("hex");
};

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    );
  }
  return value;
};

export const canonicalHash = (value: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(sortKeys(value)))
    .digest("hex");

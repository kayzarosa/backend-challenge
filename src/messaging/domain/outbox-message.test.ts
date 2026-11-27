import { describe, expect, test } from "bun:test";
import { Money } from "../../shared/domain/money";
import { WagerTransactionProcessed } from "../../wagering/domain/events";
import { WagerTransaction } from "../../wagering/domain/wager-transaction";
import { WagerTransactionKind } from "../../wagering/domain/wager-transaction-kind";
import { Wallet } from "../../wallets/domain/wallet";
import { InvalidOutboxStateError, OutboxMessage } from "./outbox-message";

const at = new Date("2026-07-29T15:00:00.000Z");

const buildEvent = () => {
  const money = Money.from({ amount: "25.00", currency: "BRL" });
  const tx = WagerTransaction.create({
    id: "tx-1",
    providerId: "provider-a",
    externalTransactionId: "ext-1",
    idempotencyKey: "k",
    payloadHash: "h",
    walletId: "w1",
    playerId: "p1",
    roundId: "r",
    gameId: "g",
    kind: WagerTransactionKind.Bet,
    money,
    createdAt: at,
  });
  const wallet = Wallet.open({
    id: "w1",
    playerId: "p1",
    initialBalance: money,
    at,
  });
  return WagerTransactionProcessed.from(tx, wallet, {
    eventId: "evt-1",
    correlationId: "corr-1",
    causationId: "tx-1",
    occurredAt: at,
  });
};

describe("envelope do evento", () => {
  test("toJSON tem o formato versionado e data só com tipos JSON", () => {
    const json = buildEvent().toJSON();

    expect(json).toMatchObject({
      eventId: "evt-1",
      eventType: "WagerTransactionProcessed",
      aggregateId: "tx-1",
      correlationId: "corr-1",
      causationId: "tx-1",
      occurredAt: "2026-07-29T15:00:00.000Z",
      version: 1,
    });
    expect(json.data.money).toEqual({ amount: "25.00", currency: "BRL" });
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  test("sem causationId a chave não aparece", () => {
    const money = Money.from({ amount: "1.00", currency: "BRL" });
    const wallet = Wallet.open({
      id: "w1",
      playerId: "p1",
      initialBalance: money,
      at,
    });
    const tx = WagerTransaction.create({
      id: "tx-2",
      providerId: "p",
      externalTransactionId: "e",
      idempotencyKey: "k",
      payloadHash: "h",
      walletId: "w1",
      playerId: "p1",
      roundId: "r",
      gameId: "g",
      kind: WagerTransactionKind.Bet,
      money,
      createdAt: at,
    });
    const event = WagerTransactionProcessed.from(tx, wallet, {
      eventId: "e1",
      correlationId: "c1",
      occurredAt: at,
    });
    expect("causationId" in event.toJSON()).toBe(false);
  });
});

describe("OutboxMessage", () => {
  test("enqueue nasce pendente e vencida", () => {
    const message = OutboxMessage.enqueue(buildEvent());

    expect(message.id).toBe("evt-1");
    expect(message.eventType).toBe("WagerTransactionProcessed");
    expect(message.attempts).toBe(0);
    expect(message.isPending()).toBe(true);
    expect(message.isDue(at)).toBe(true);
  });

  test("scheduleRetry incrementa attempts e adia com backoff exponencial", () => {
    const message = OutboxMessage.enqueue(buildEvent());

    message.scheduleRetry(at);
    const first = message.nextAttemptAt?.getTime() ?? 0;
    message.scheduleRetry(at);
    const second = message.nextAttemptAt?.getTime() ?? 0;

    expect(message.attempts).toBe(2);
    expect(first - at.getTime()).toBe(1000);
    expect(second - at.getTime()).toBe(2000);
    expect(message.isDue(at)).toBe(false);
    expect(message.isDue(new Date(second))).toBe(true);
  });

  test("o backoff tem teto", () => {
    const message = OutboxMessage.enqueue(buildEvent());
    for (let i = 0; i < 30; i += 1) message.scheduleRetry(at);
    expect((message.nextAttemptAt?.getTime() ?? 0) - at.getTime()).toBe(
      5 * 60_000,
    );
  });

  test("publicada não está mais pendente nem vencida e não aceita mudança", () => {
    const message = OutboxMessage.enqueue(buildEvent());
    message.markPublished(at);

    expect(message.isPending()).toBe(false);
    expect(message.isDue(at)).toBe(false);
    expect(() => message.markPublished(at)).toThrow(InvalidOutboxStateError);
    expect(() => message.scheduleRetry(at)).toThrow(InvalidOutboxStateError);
  });
});

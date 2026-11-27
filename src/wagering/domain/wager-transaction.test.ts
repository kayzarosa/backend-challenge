import { describe, expect, test } from "bun:test";
import { Money } from "../../shared/domain/money";
import { FailureCode } from "./failure-code";
import { LedgerDirection } from "./ledger-direction";
import {
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  WagerTransaction,
} from "./wager-transaction";
import { WagerTransactionKind } from "./wager-transaction-kind";
import { WagerTransactionStatus } from "./wager-transaction-status";

const at = new Date("2026-07-29T15:00:00.000Z");
const money = (amount: string, currency = "BRL") =>
  Money.from({ amount, currency });

const build = (
  kind: WagerTransactionKind,
  overrides: Partial<Parameters<typeof WagerTransaction.create>[0]> = {},
) =>
  WagerTransaction.create({
    id: "tx-1",
    providerId: "provider-a",
    externalTransactionId: "ext-1",
    idempotencyKey: "provider-a:ext-1",
    payloadHash: "hash-1",
    walletId: "w1",
    playerId: "p1",
    roundId: "round-1",
    gameId: "game-1",
    kind,
    money: money("25.00"),
    createdAt: at,
    ...overrides,
  });

const processedBet = () => {
  const bet = build(WagerTransactionKind.Bet, {
    id: "bet-1",
    externalTransactionId: "bet-ext",
  });
  bet.markProcessed(undefined, at);
  return bet;
};

describe("criação", () => {
  test("nasce em PENDING", () => {
    expect(build(WagerTransactionKind.Bet).status).toBe(
      WagerTransactionStatus.Pending,
    );
  });

  test("OPENING não pode ser submetido", () => {
    expect(() => build(WagerTransactionKind.Opening)).toThrow(
      InvalidWagerTransactionError,
    );
  });

  test("createOpening cria uma transação interna OPENING", () => {
    const opening = WagerTransaction.createOpening({
      id: "op-1",
      providerId: "internal",
      externalTransactionId: "opening:w1",
      idempotencyKey: "opening:w1",
      payloadHash: "h",
      walletId: "w1",
      playerId: "p1",
      roundId: "opening",
      gameId: "opening",
      money: money("1000.00"),
      createdAt: at,
    });
    expect(opening.kind).toBe(WagerTransactionKind.Opening);
    expect(opening.ledgerDirectionFor()).toBe(LedgerDirection.Credit);
  });

  test.each([WagerTransactionKind.Refund, WagerTransactionKind.Rollback])(
    "%s sem referência é recusado",
    (kind) => {
      expect(() => build(kind)).toThrow(InvalidWagerTransactionError);
    },
  );

  test("BET com valor zero é recusada", () => {
    expect(() =>
      build(WagerTransactionKind.Bet, { money: money("0.00") }),
    ).toThrow(InvalidWagerTransactionError);
  });

  test("LOSS pode ter valor zero", () => {
    expect(() =>
      build(WagerTransactionKind.Loss, { money: money("0.00") }),
    ).not.toThrow();
  });
});

describe("consultas de domínio", () => {
  test("affectsBalance é false só para LOSS", () => {
    expect(build(WagerTransactionKind.Loss).affectsBalance()).toBe(false);
    expect(build(WagerTransactionKind.Bet).affectsBalance()).toBe(true);
    expect(build(WagerTransactionKind.Win).affectsBalance()).toBe(true);
  });

  test("requiresReference é true só para REFUND e ROLLBACK", () => {
    const ref = { referenceExternalTransactionId: "bet-ext" };
    expect(build(WagerTransactionKind.Refund, ref).requiresReference()).toBe(
      true,
    );
    expect(build(WagerTransactionKind.Rollback, ref).requiresReference()).toBe(
      true,
    );
    expect(build(WagerTransactionKind.Bet).requiresReference()).toBe(false);
  });

  test("matchesPayload compara o hash", () => {
    const tx = build(WagerTransactionKind.Bet);
    expect(tx.matchesPayload("hash-1")).toBe(true);
    expect(tx.matchesPayload("outro")).toBe(false);
  });
});

describe("transições de estado", () => {
  test("PENDING → PENDING_REFERENCE → PROCESSED", () => {
    const refund = build(WagerTransactionKind.Refund, {
      referenceExternalTransactionId: "bet-ext",
    });
    refund.markPendingReference();
    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
    refund.markProcessed("bet-1", at);
    expect(refund.status).toBe(WagerTransactionStatus.Processed);
    expect(refund.referenceTransactionId).toBe("bet-1");
    expect(refund.processedAt).toEqual(at);
  });

  test("reject grava o failureCode e vira terminal", () => {
    const bet = build(WagerTransactionKind.Bet);
    bet.reject(FailureCode.InsufficientFunds);
    expect(bet.status).toBe(WagerTransactionStatus.Rejected);
    expect(bet.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(bet.isTerminal()).toBe(true);
  });

  test("fail grava o failureCode e vira terminal", () => {
    const bet = build(WagerTransactionKind.Bet);
    bet.fail(FailureCode.InternalError);
    expect(bet.status).toBe(WagerTransactionStatus.Failed);
    expect(bet.isTerminal()).toBe(true);
  });

  test.each([
    ["markProcessed", (t: WagerTransaction) => t.markProcessed(undefined, at)],
    ["markPendingReference", (t: WagerTransaction) => t.markPendingReference()],
    ["reject", (t: WagerTransaction) => t.reject(FailureCode.InternalError)],
    ["fail", (t: WagerTransaction) => t.fail(FailureCode.InternalError)],
  ])("%s num estado terminal é erro de programação", (_name, action) => {
    const bet = processedBet();
    expect(() => action(bet)).toThrow(InvalidTransactionStateError);
  });

  test("REFUND não pode ser processado sem referência", () => {
    const refund = build(WagerTransactionKind.Refund, {
      referenceExternalTransactionId: "bet-ext",
    });
    expect(() => refund.markProcessed(undefined, at)).toThrow(
      InvalidTransactionStateError,
    );
  });
});

describe("direção do ledger", () => {
  test("BET debita; WIN e REFUND creditam", () => {
    const ref = { referenceExternalTransactionId: "bet-ext" };
    expect(build(WagerTransactionKind.Bet).ledgerDirectionFor()).toBe(
      LedgerDirection.Debit,
    );
    expect(build(WagerTransactionKind.Win).ledgerDirectionFor()).toBe(
      LedgerDirection.Credit,
    );
    expect(build(WagerTransactionKind.Refund, ref).ledgerDirectionFor()).toBe(
      LedgerDirection.Credit,
    );
  });

  test("ROLLBACK inverte a direção da referência", () => {
    const rollbackOfBet = build(WagerTransactionKind.Rollback, {
      referenceExternalTransactionId: "bet-ext",
    });
    expect(rollbackOfBet.ledgerDirectionFor(processedBet())).toBe(
      LedgerDirection.Credit,
    );

    const win = build(WagerTransactionKind.Win, { id: "win-1" });
    expect(rollbackOfBet.ledgerDirectionFor(win)).toBe(LedgerDirection.Debit);
  });

  test("ROLLBACK sem a referência não sabe a direção", () => {
    const rollback = build(WagerTransactionKind.Rollback, {
      referenceExternalTransactionId: "bet-ext",
    });
    expect(() => rollback.ledgerDirectionFor()).toThrow(
      InvalidTransactionStateError,
    );
  });

  test("LOSS não tem lançamento", () => {
    expect(() => build(WagerTransactionKind.Loss).ledgerDirectionFor()).toThrow(
      InvalidTransactionStateError,
    );
  });
});

describe("checkReference", () => {
  const refundOf = (overrides = {}) =>
    build(WagerTransactionKind.Refund, {
      id: "refund-1",
      externalTransactionId: "refund-ext",
      referenceExternalTransactionId: "bet-ext",
      ...overrides,
    });

  test("referência válida devolve undefined", () => {
    expect(refundOf().checkReference(processedBet())).toBeUndefined();
  });

  test("outro jogador, wallet, provider ou rodada → REFERENCE_MISMATCH", () => {
    for (const override of [
      { playerId: "outro" },
      { walletId: "outra" },
      { providerId: "provider-b" },
      { roundId: "round-2" },
    ]) {
      expect(refundOf(override).checkReference(processedBet())).toBe(
        FailureCode.ReferenceMismatch,
      );
    }
  });

  test("moeda diferente → CURRENCY_MISMATCH", () => {
    expect(
      refundOf({ money: money("25.00", "USD") }).checkReference(processedBet()),
    ).toBe(FailureCode.CurrencyMismatch);
  });

  test("REFUND só referencia BET", () => {
    const win = build(WagerTransactionKind.Win, { id: "win-1" });
    win.markProcessed(undefined, at);
    expect(refundOf().checkReference(win)).toBe(
      FailureCode.InvalidReferenceKind,
    );
  });

  test("ROLLBACK pode referenciar WIN, mas não LOSS", () => {
    const rollback = build(WagerTransactionKind.Rollback, {
      referenceExternalTransactionId: "x",
    });
    const win = build(WagerTransactionKind.Win, { id: "win-1" });
    win.markProcessed(undefined, at);
    const loss = build(WagerTransactionKind.Loss, { id: "loss-1" });
    loss.markProcessed(undefined, at);

    expect(rollback.checkReference(win)).toBeUndefined();
    expect(rollback.checkReference(loss)).toBe(
      FailureCode.InvalidReferenceKind,
    );
  });

  test("referência que não está PROCESSED → REFERENCE_NOT_PROCESSED", () => {
    const pendingBet = build(WagerTransactionKind.Bet, { id: "bet-1" });
    expect(refundOf().checkReference(pendingBet)).toBe(
      FailureCode.ReferenceNotProcessed,
    );
  });

  test("valor diferente da referência → AMOUNT_MISMATCH", () => {
    expect(
      refundOf({ money: money("10.00") }).checkReference(processedBet()),
    ).toBe(FailureCode.AmountMismatch);
  });
});

describe("rehydrate", () => {
  test("reconstrói estado terminal sem validar transição", () => {
    const tx = WagerTransaction.rehydrate({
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
      money: money("10.00"),
      createdAt: at,
      status: WagerTransactionStatus.Rejected,
      failureCode: FailureCode.InsufficientFunds,
    });
    expect(tx.isTerminal()).toBe(true);
    expect(tx.failureCode).toBe(FailureCode.InsufficientFunds);
  });
});

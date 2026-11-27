import { describe, expect, test } from "bun:test";
import { CurrencyMismatchError, Money } from "../../shared/domain/money";
import { LedgerDirection } from "../../wagering/domain/ledger-direction";
import { InsufficientFundsError, InvalidOperationAmountError } from "./errors";
import { Wallet } from "./wallet";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });
const at = new Date("2026-07-29T15:00:00.000Z");

const openWallet = (balance = "100.00") =>
  Wallet.open({
    id: "w1",
    playerId: "p1",
    initialBalance: brl(balance),
    at,
  });

const move = (amount: string, n = 1) => ({
  entryId: `e${n}`,
  transactionId: `t${n}`,
  money: brl(amount),
  at,
});

describe("abertura", () => {
  test("começa na version 1 com o saldo inicial", () => {
    const wallet = openWallet("1000.00");
    expect(wallet.version).toBe(1);
    expect(wallet.balance.toJSON().amount).toBe("1000.00");
    expect(wallet.currency).toBe("BRL");
  });
});

describe("debit", () => {
  test("diminui o saldo, sobe a version e gera lançamento DEBIT", () => {
    const wallet = openWallet();
    const entry = wallet.debit(move("80.00"));

    expect(wallet.balance.toJSON().amount).toBe("20.00");
    expect(wallet.version).toBe(2);
    expect(entry.direction).toBe(LedgerDirection.Debit);
    expect(entry.balanceBefore.toJSON().amount).toBe("100.00");
    expect(entry.balanceAfter.toJSON().amount).toBe("20.00");
    expect(entry.isBalanced()).toBe(true);
  });

  test("saldo insuficiente lança erro e não muda nada", () => {
    const wallet = openWallet("50.00");

    expect(() => wallet.debit(move("80.00"))).toThrow(InsufficientFundsError);
    expect(wallet.balance.toJSON().amount).toBe("50.00");
    expect(wallet.version).toBe(1);
  });

  test("pode zerar o saldo exatamente", () => {
    const wallet = openWallet("80.00");
    wallet.debit(move("80.00"));
    expect(wallet.balance.isZero()).toBe(true);
  });
});

describe("credit", () => {
  test("aumenta o saldo e gera lançamento CREDIT", () => {
    const wallet = openWallet();
    const entry = wallet.credit(move("25.50"));

    expect(wallet.balance.toJSON().amount).toBe("125.50");
    expect(wallet.version).toBe(2);
    expect(entry.direction).toBe(LedgerDirection.Credit);
    expect(entry.isBalanced()).toBe(true);
  });
});

describe("validações", () => {
  test("moeda diferente da wallet lança erro de domínio", () => {
    const wallet = openWallet();
    const usd = {
      ...move("10.00"),
      money: Money.from({ amount: "10.00", currency: "USD" }),
    };

    expect(() => wallet.debit(usd)).toThrow(CurrencyMismatchError);
    expect(() => wallet.credit(usd)).toThrow(CurrencyMismatchError);
  });

  test("valor zero é recusado e a version não muda", () => {
    const wallet = openWallet();

    expect(() => wallet.credit(move("0.00"))).toThrow(
      InvalidOperationAmountError,
    );
    expect(wallet.version).toBe(1);
  });
});

describe("sequência de operações", () => {
  test("o saldo final bate com a soma do ledger", () => {
    const wallet = openWallet("100.00");
    const entries = [
      wallet.debit(move("30.00", 1)),
      wallet.credit(move("10.00", 2)),
      wallet.debit(move("5.50", 3)),
    ];

    const fromLedger = entries.reduce(
      (acc, e) =>
        e.direction === LedgerDirection.Credit
          ? acc.add(e.money)
          : acc.subtract(e.money),
      brl("100.00"),
    );

    expect(wallet.balance.equals(fromLedger)).toBe(true);
    expect(wallet.balance.toJSON().amount).toBe("74.50");
    expect(wallet.version).toBe(4);
  });
});

describe("rehydrate", () => {
  test("reconstrói o estado sem alterar nada", () => {
    const wallet = Wallet.rehydrate({
      id: "w1",
      playerId: "p1",
      balance: brl("42.00"),
      version: 7,
      createdAt: at,
      updatedAt: at,
    });

    expect(wallet.version).toBe(7);
    expect(wallet.balance.toJSON().amount).toBe("42.00");
  });
});

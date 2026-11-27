import { describe, expect, test } from "bun:test";
import { CurrencyMismatchError, InvalidMoneyError, Money } from "./money";

const brl = (amount: string) => Money.from({ amount, currency: "BRL" });

test("soma 10.10 com 20.20 dá 30.30", () => {
  const a = Money.from({ amount: "10.10", currency: "BRL" });
  const b = Money.from({ amount: "20.20", currency: "BRL" });
  expect(a.add(b).toJSON()).toEqual({ amount: "30.30", currency: "BRL" });
});

describe("from: entradas válidas", () => {
  test.each([
    ["25", "25.00"],
    ["25.5", "25.50"],
    ["25.00", "25.00"],
    ["0", "0.00"],
    ["0.01", "0.01"],
  ])("%s vira %s", (input, expected) => {
    expect(brl(input).toJSON().amount).toBe(expected);
  });
});

describe("from: entradas inválidas", () => {
  test.each([
    [""],
    ["NaN"],
    ["Infinity"],
    ["1e3"],
    ["-5.00"],
    ["1.234"],
    ["abc"],
    [" 10.00"],
    ["10,00"],
  ])("rejeita amount %p", (input) => {
    expect(() => brl(input)).toThrow(InvalidMoneyError);
  });

  test.each([["brl"], ["BR"], ["BRLL"], [""], ["R$ "]])(
    "rejeita currency %p",
    (currency) => {
      expect(() => Money.from({ amount: "1.00", currency })).toThrow(
        InvalidMoneyError,
      );
    },
  );
});

describe("aritmética exata", () => {
  test("0.10 + 0.20 é exatamente 0.30", () => {
    expect(brl("0.10").add(brl("0.20")).toJSON().amount).toBe("0.30");
  });

  test("subtract pode dar negativo e isNegative reconhece", () => {
    const result = brl("10.00").subtract(brl("25.00"));
    expect(result.isNegative()).toBe(true);
    expect(result.toJSON().amount).toBe("-15.00");
  });

  test("negate inverte o sinal", () => {
    expect(brl("5.00").negate().toJSON().amount).toBe("-5.00");
  });

  test("zero", () => {
    const zero = Money.zero("BRL");
    expect(zero.isZero()).toBe(true);
    expect(zero.isPositive()).toBe(false);
    expect(zero.toJSON()).toEqual({ amount: "0.00", currency: "BRL" });
  });
});

describe("comparações", () => {
  test("isLessThan", () => {
    expect(brl("10.00").isLessThan(brl("10.01"))).toBe(true);
    expect(brl("10.00").isLessThan(brl("10.00"))).toBe(false);
  });

  test("equals ignora a escala de entrada", () => {
    expect(brl("25").equals(brl("25.00"))).toBe(true);
    expect(brl("25.00").equals(brl("25.01"))).toBe(false);
  });
});

describe("moedas diferentes", () => {
  const usd = Money.from({ amount: "1.00", currency: "USD" });

  test("add, subtract e isLessThan lançam erro de domínio", () => {
    expect(() => brl("1.00").add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl("1.00").subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl("1.00").isLessThan(usd)).toThrow(CurrencyMismatchError);
  });

  test("equals devolve false em vez de lançar", () => {
    expect(brl("1.00").equals(usd)).toBe(false);
  });
});

describe("imutabilidade", () => {
  test("add não altera os operandos", () => {
    const a = brl("10.00");
    const b = brl("5.00");
    a.add(b);
    expect(a.toJSON().amount).toBe("10.00");
    expect(b.toJSON().amount).toBe("5.00");
  });
});

test("toString", () => {
  expect(brl("25").toString()).toBe("25.00 BRL");
});

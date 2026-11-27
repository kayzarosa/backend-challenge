import { describe, expect, test } from "bun:test";
import {
  canonicalHash,
  computePayloadHash,
  type HashablePayload,
} from "./payload-hash";

const base: HashablePayload = {
  providerId: "provider-a",
  externalTransactionId: "transaction-123",
  playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1",
  walletId: "0192f291-27dd-7d3f-8071-5f8685deef37",
  roundId: "round-987",
  gameId: "fortune-chimp",
  kind: "BET",
  money: { amount: "25.00", currency: "BRL" },
};

describe("computePayloadHash", () => {
  test("é determinístico e tem 64 caracteres hexadecimais (SHA-256)", () => {
    expect(computePayloadHash(base)).toBe(computePayloadHash({ ...base }));
    expect(computePayloadHash(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("não depende da ordem das chaves no objeto de entrada", () => {
    const shuffled: HashablePayload = {
      money: { currency: "BRL", amount: "25.00" },
      kind: "BET",
      gameId: "fortune-chimp",
      roundId: "round-987",
      walletId: base.walletId,
      playerId: base.playerId,
      externalTransactionId: "transaction-123",
      providerId: "provider-a",
    };
    expect(computePayloadHash(shuffled)).toBe(computePayloadHash(base));
  });

  test.each([
    ["providerId", { providerId: "provider-b" }],
    ["externalTransactionId", { externalTransactionId: "outro" }],
    ["playerId", { playerId: "0192f28f-5dc0-7d58-bdb2-814ad6a0f4a2" }],
    ["walletId", { walletId: "0192f291-27dd-7d3f-8071-5f8685deef38" }],
    ["roundId", { roundId: "round-1" }],
    ["gameId", { gameId: "outro-jogo" }],
    ["kind", { kind: "WIN" }],
    ["valor", { money: { amount: "25.01", currency: "BRL" } }],
    ["moeda", { money: { amount: "25.00", currency: "USD" } }],
    ["referência", { referenceExternalTransactionId: "bet-1" }],
  ])(
    "mudar %s muda o hash (mesma key com payload diferente é conflito)",
    (_n, change) => {
      expect(computePayloadHash({ ...base, ...change })).not.toBe(
        computePayloadHash(base),
      );
    },
  );

  test("campos fora do conjunto de negócio não entram no hash", () => {
    const withTransportMetadata = {
      ...base,
      correlationId: "corr-1",
      idempotencyKey: "provider-a:transaction-123",
      headers: { "x-anything": "1" },
    } as HashablePayload;

    expect(computePayloadHash(withTransportMetadata)).toBe(
      computePayloadHash(base),
    );
  });

  test("referência ausente e undefined geram o mesmo hash", () => {
    expect(
      computePayloadHash({
        ...base,
        referenceExternalTransactionId: undefined,
      }),
    ).toBe(computePayloadHash(base));
  });
});

describe("canonicalHash (hash da mensagem na inbox)", () => {
  test("ignora a ordem das chaves, inclusive em objetos aninhados", () => {
    expect(canonicalHash({ b: 1, a: { y: 2, x: 1 } })).toBe(
      canonicalHash({ a: { x: 1, y: 2 }, b: 1 }),
    );
  });

  test("valores diferentes geram hashes diferentes", () => {
    expect(canonicalHash({ a: 1 })).not.toBe(canonicalHash({ a: 2 }));
  });
});

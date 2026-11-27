import { describe, expect, test } from "bun:test";
import { ConnectionException, DeadlockException } from "@mikro-orm/core";
import { mapError } from "./http-error";

describe("mapError: falhas transitórias viram 503 retryable", () => {
  test.each([
    [
      "ECONNREFUSED",
      Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    ],
    [
      "deadlock do Postgres",
      Object.assign(new Error("deadlock detected"), { code: "40P01" }),
    ],
    [
      "serialization failure",
      Object.assign(new Error("could not serialize"), { code: "40001" }),
    ],
    ["pool sem conexão", new Error("timeout exceeded when trying to connect")],
    ["escrita em conexão derrubada (só a mensagem)", new Error("write EPIPE")],
    [
      "EPIPE pelo código",
      Object.assign(new Error("write failed"), { code: "EPIPE" }),
    ],
    [
      "conexão abortada",
      Object.assign(new Error("aborted"), { code: "ECONNABORTED" }),
    ],
    [
      "classe 08 do Postgres (falha de conexão)",
      Object.assign(new Error("connection failure"), { code: "08006" }),
    ],
    [
      "servidor desligando (classe 57P)",
      Object.assign(new Error("terminating connection"), { code: "57P01" }),
    ],
    [
      "servidor sem conexões livres",
      new Error("sorry, too many clients already"),
    ],
    [
      "erro embrulhado em cause",
      new Error("wrapper", {
        cause: Object.assign(new Error("inner"), { code: "ECONNRESET" }),
      }),
    ],
  ])("%s", (_name, error) => {
    const mapped = mapError(error);
    expect(mapped.status).toBe(503);
    expect(mapped.body.code).toBe("TEMPORARILY_UNAVAILABLE");
    expect(mapped.body.retryable).toBe(true);
    expect(mapped.retryAfterSeconds).toBe(1);
  });

  test("exceções de conexão e deadlock do MikroORM", () => {
    const connection = Object.create(ConnectionException.prototype);
    const deadlock = Object.create(DeadlockException.prototype);
    expect(mapError(connection).status).toBe(503);
    expect(mapError(deadlock).status).toBe(503);
  });
});

describe("mapError: o resto", () => {
  test("erro desconhecido é 500, diferente do 503", () => {
    const mapped = mapError(new Error("bug"));
    expect(mapped.status).toBe(500);
    expect(mapped.body.code).toBe("INTERNAL_ERROR");
    expect(mapped.retryAfterSeconds).toBeUndefined();
  });
});

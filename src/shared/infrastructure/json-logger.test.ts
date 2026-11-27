import { describe, expect, test } from "bun:test";
import { JsonLogger } from "./json-logger";

const capture = () => {
  const lines: string[] = [];
  const logger = new JsonLogger({ write: (line) => lines.push(line) });
  return { logger, lines, last: () => JSON.parse(lines.at(-1) ?? "{}") };
};

describe("JsonLogger", () => {
  test("cada linha é um JSON com nível, timestamp e os ids de diagnóstico", () => {
    const { logger, last } = capture();

    logger.info("wager transaction handled", {
      correlationId: "corr-1",
      messageId: "msg-1",
      transactionId: "tx-1",
      walletId: "w-1",
      providerId: "provider-a",
    });

    expect(last()).toMatchObject({
      level: "info",
      msg: "wager transaction handled",
      correlationId: "corr-1",
      messageId: "msg-1",
      transactionId: "tx-1",
      walletId: "w-1",
      providerId: "provider-a",
    });
    expect(new Date(last().ts).toString()).not.toBe("Invalid Date");
  });

  test("descarta campos financeiros e de payload mesmo se alguém passar", () => {
    const { logger, last } = capture();

    logger.info("oops", {
      transactionId: "tx-1",
      amount: "25.00",
      money: { amount: "25.00", currency: "BRL" },
      balance: "975.00",
      initialBalance: { amount: "1000.00" },
      payload: { secret: true },
      body: "{}",
    });

    const logged = last();
    expect(logged.transactionId).toBe("tx-1");
    for (const key of [
      "amount",
      "money",
      "balance",
      "initialBalance",
      "payload",
      "body",
    ]) {
      expect(key in logged).toBe(false);
    }
  });

  test("campos undefined não aparecem", () => {
    const { logger, last } = capture();
    logger.warn("x", { correlationId: undefined, transactionId: "t" });
    expect("correlationId" in last()).toBe(false);
    expect(last().level).toBe("warn");
  });

  test("funciona como logger do Nest (log e fatal)", () => {
    const { logger, last } = capture();
    logger.log("starting", "NestApplication");
    expect(last()).toMatchObject({ level: "info", context: "NestApplication" });
    logger.fatal("boom", "Bootstrap");
    expect(last().level).toBe("error");
  });
});

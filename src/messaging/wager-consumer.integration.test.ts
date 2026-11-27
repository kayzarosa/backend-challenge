import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import {
  DeleteMessageBatchCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { MikroORM } from "@mikro-orm/postgresql";
import {
  balanceOf,
  countRows,
  ledgerBalanceOf,
  type SeededWallet,
  seedWallet,
  until,
} from "../test/seed";
import { setupTestOrm, truncateAll } from "../test/test-database";
import { SubmitWagerTransactionUseCase } from "../wagering/application/submit-wager-transaction";
import { TransactionProcessor } from "../wagering/application/transaction-processor";
import { MikroWageringUnitOfWork } from "../wagering/infrastructure/mikro-wagering-store";
import { WagerMessageHandler } from "./application/wager-message-handler";
import {
  createSqsClient,
  ensureQueues,
  type QueueUrls,
} from "./infrastructure/sqs";
import {
  type ConsumerMetrics,
  SqsConsumer,
} from "./infrastructure/sqs-consumer";

setDefaultTimeout(60_000);

const MAX_ATTEMPTS = 3;
const runId = Bun.randomUUIDv7().slice(-8);
let queueCounter = 0;

let orm: MikroORM;
let sqs: SQSClient;
let urls: QueueUrls;
let realUseCase: SubmitWagerTransactionUseCase;
const running: SqsConsumer[] = [];

const ids = { next: () => Bun.randomUUIDv7() };

beforeAll(async () => {
  orm = await setupTestOrm();
  sqs = createSqsClient();
  realUseCase = new SubmitWagerTransactionUseCase(
    new MikroWageringUnitOfWork(orm.em),
    new TransactionProcessor(ids),
    { now: () => new Date() },
    ids,
  );
});

beforeEach(async () => {
  await truncateAll(orm);
  queueCounter += 1;
  const prefix = `c-${runId}-${queueCounter}`;
  urls = await ensureQueues(
    sqs,
    {
      requests: `${prefix}-req.fifo`,
      requestsDlq: `${prefix}-dlq.fifo`,
      events: `${prefix}-events.fifo`,
    },
    { visibilityTimeoutSeconds: 2, maxReceiveCount: 10 },
  );
});

afterEach(async () => {
  await Promise.all(running.splice(0).map((consumer) => consumer.stop()));
});

afterAll(async () => {
  await orm.close();
});

interface TestMetrics extends ConsumerMetrics {
  counts: Record<string, number>;
}

const makeMetrics = (): TestMetrics => {
  const counts: Record<string, number> = {};
  const bump = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  return {
    counts,
    processed: (status) => bump(`processed:${status}`),
    duplicate: () => bump("duplicate"),
    retried: (reason) => bump(`retried:${reason}`),
    deadLettered: (reason) => bump(`dlq:${reason}`),
  };
};

const silent = { info: () => undefined, error: () => undefined };

const startConsumer = (
  options: {
    useCase?: Pick<SubmitWagerTransactionUseCase, "execute">;
    client?: Pick<SQSClient, "send">;
    metrics?: ConsumerMetrics;
  } = {},
) => {
  const consumer = new SqsConsumer(
    options.client ?? sqs,
    new WagerMessageHandler(
      (options.useCase ?? realUseCase) as SubmitWagerTransactionUseCase,
      MAX_ATTEMPTS,
    ),
    {
      requestsUrl: urls.requests,
      dlqUrl: urls.requestsDlq,
      waitTimeSeconds: 1,
      retryBackoffBaseSeconds: 1,
      metrics: options.metrics,
      logger: silent,
    },
  );
  running.push(consumer);
  consumer.start();
  return consumer;
};

let counter = 0;
const messageFor = (
  wallet: SeededWallet,
  overrides: {
    messageId?: string;
    data?: Record<string, unknown>;
    type?: string;
  } = {},
) => {
  counter += 1;
  const externalTransactionId = `ext-${counter}-${Bun.randomUUIDv7()}`;
  return {
    messageId: overrides.messageId ?? `msg-${Bun.randomUUIDv7()}`,
    type: overrides.type ?? "WagerTransactionRequested",
    occurredAt: new Date().toISOString(),
    data: {
      providerId: "provider-a",
      externalTransactionId,
      idempotencyKey: `provider-a:${externalTransactionId}`,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: "round-987",
      gameId: "fortune-chimp",
      kind: "BET",
      money: { amount: "25.00", currency: "BRL" },
      ...overrides.data,
    },
  };
};

const send = (message: unknown, groupId: string, rawBody?: string) =>
  sqs.send(
    new SendMessageCommand({
      QueueUrl: urls.requests,
      MessageBody: rawBody ?? JSON.stringify(message),
      MessageGroupId: groupId,
      MessageDeduplicationId: Bun.randomUUIDv7(),
    }),
  );

const queueDepth = async (url: string) => {
  const result = await sqs.send(
    new GetQueueAttributesCommand({
      QueueUrl: url,
      AttributeNames: [
        "ApproximateNumberOfMessages",
        "ApproximateNumberOfMessagesNotVisible",
        "ApproximateNumberOfMessagesDelayed",
      ],
    }),
  );
  const a = result.Attributes ?? {};
  return (
    Number(a.ApproximateNumberOfMessages ?? 0) +
    Number(a.ApproximateNumberOfMessagesNotVisible ?? 0) +
    Number(a.ApproximateNumberOfMessagesDelayed ?? 0)
  );
};

const readDlq = async () => {
  const collected: { body: string; reason: string }[] = [];
  for (let i = 0; i < 4; i += 1) {
    const result = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: urls.requestsDlq,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: i === 0 ? 2 : 1,
        MessageAttributeNames: ["All"],
        VisibilityTimeout: 60,
      }),
    );
    const messages = result.Messages ?? [];
    if (messages.length === 0 && i > 0) break;
    for (const message of messages) {
      collected.push({
        body: message.Body ?? "",
        reason: message.MessageAttributes?.failureReason?.StringValue ?? "",
      });
    }
    if (messages.length > 0) {
      await sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: urls.requestsDlq,
          Entries: messages.map((m, index) => ({
            Id: String(index),
            ReceiptHandle: m.ReceiptHandle ?? "",
          })),
        }),
      );
    }
  }
  return collected;
};

const debitCount = (walletId: string) =>
  countRows(
    orm,
    `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`,
    [walletId],
  );

describe("consumo básico", () => {
  test("processa, grava a inbox e só então faz o ack", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    const message = messageFor(wallet);
    startConsumer({ metrics });

    await send(message, wallet.walletId);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(
      await countRows(
        orm,
        `select count(*) as n from inbox_messages where message_id = ? and processed_at is not null`,
        [message.messageId],
      ),
    ).toBe(1);
    expect(metrics.counts["processed:PROCESSED"]).toBe(1);
    expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("75.00");
  });

  test("rejeição de negócio é terminal: ack, sem DLQ", async () => {
    const wallet = await seedWallet(orm, "10.00");
    const metrics = makeMetrics();
    startConsumer({ metrics });

    await send(messageFor(wallet), wallet.walletId);
    await until(async () => (metrics.counts["processed:REJECTED"] ?? 0) === 1);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(await balanceOf(orm, wallet.walletId)).toBe("10.00");
    expect(await queueDepth(urls.requestsDlq)).toBe(0);
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where status = 'REJECTED' and failure_code = 'INSUFFICIENT_FUNDS'`,
      ),
    ).toBe(1);
  });

  test("referência ausente fica PENDING_REFERENCE e a mensagem é confirmada", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    startConsumer({ metrics });

    await send(
      messageFor(wallet, {
        data: {
          kind: "REFUND",
          referenceExternalTransactionId: "ainda-nao-chegou",
        },
      }),
      wallet.walletId,
    );
    await until(
      async () => (metrics.counts["processed:PENDING_REFERENCE"] ?? 0) === 1,
    );
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
  });
});

describe("deduplicação via inbox", () => {
  test("a mesma mensagem entregue duas vezes debita uma vez", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    const message = messageFor(wallet);
    startConsumer({ metrics });

    await send(message, wallet.walletId);
    await send(message, wallet.walletId);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(await debitCount(wallet.walletId)).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(metrics.counts.duplicate).toBe(1);
    expect(
      await countRows(orm, `select count(*) as n from inbox_messages`),
    ).toBe(1);
  });

  test("messageId novo com a mesma idempotencyKey também não duplica", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const first = messageFor(wallet);
    const resend = { ...first, messageId: `msg-${Bun.randomUUIDv7()}` };
    startConsumer();

    await send(first, wallet.walletId);
    await send(resend, wallet.walletId);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(await debitCount(wallet.walletId)).toBe(1);
    expect(
      await countRows(orm, `select count(*) as n from inbox_messages`),
    ).toBe(2);
  });

  test("morreu depois do commit e antes do ack: redelivery não duplica", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    let failedDeletes = 1;
    const flakyClient = {
      send: (command: unknown, options?: unknown) => {
        if (command instanceof DeleteMessageCommand && failedDeletes > 0) {
          failedDeletes -= 1;
          return Promise.reject(new Error("morreu antes do ack"));
        }
        return (sqs.send as (c: unknown, o?: unknown) => Promise<unknown>)(
          command,
          options,
        );
      },
    } as unknown as Pick<SQSClient, "send">;
    startConsumer({ client: flakyClient, metrics });

    await send(messageFor(wallet), wallet.walletId);
    await until(async () => (metrics.counts.duplicate ?? 0) === 1, 20_000);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(await debitCount(wallet.walletId)).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
  });

  test("mesmo messageId com payload diferente vai para a DLQ", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const first = messageFor(wallet, { messageId: "msg-fixo" });
    const tampered = messageFor(wallet, {
      messageId: "msg-fixo",
      data: { money: { amount: "50.00", currency: "BRL" } },
    });
    startConsumer();

    await send(first, wallet.walletId);
    await until(async () => (await queueDepth(urls.requests)) === 0);
    await send(tampered, wallet.walletId);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    const dlq = await readDlq();
    expect(dlq).toHaveLength(1);
    expect(dlq[0]?.reason).toBe("INBOX_PAYLOAD_MISMATCH");
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
  });
});

describe("erros permanentes vão para a DLQ", () => {
  test.each([
    ["JSON quebrado", "MALFORMED_JSON"],
    ["campo obrigatório faltando", "INVALID_MESSAGE"],
    ["tipo desconhecido", "UNKNOWN_MESSAGE_TYPE"],
    ["OPENING não pode vir da fila", "INVALID_WAGER_TRANSACTION"],
    ["valor com 3 casas", "INVALID_MONEY"],
    ["wallet inexistente", "WALLET_NOT_FOUND"],
  ])("%s", async (name, expectedReason) => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    startConsumer({ metrics });

    const variants: Record<string, () => Promise<unknown>> = {
      "JSON quebrado": () => send(null, wallet.walletId, "{nao-e-json"),
      "campo obrigatório faltando": () =>
        send(
          { messageId: "x", type: "WagerTransactionRequested" },
          wallet.walletId,
        ),
      "tipo desconhecido": () =>
        send(messageFor(wallet, { type: "OutraCoisa" }), wallet.walletId),
      "OPENING não pode vir da fila": () =>
        send(
          messageFor(wallet, { data: { kind: "OPENING" } }),
          wallet.walletId,
        ),
      "valor com 3 casas": () =>
        send(
          messageFor(wallet, {
            data: { money: { amount: "1.234", currency: "BRL" } },
          }),
          wallet.walletId,
        ),
      "wallet inexistente": () =>
        send(
          messageFor(wallet, { data: { walletId: Bun.randomUUIDv7() } }),
          wallet.walletId,
        ),
    };
    await variants[name]?.();

    await until(async () => (await queueDepth(urls.requests)) === 0);
    const dlq = await readDlq();

    expect(dlq).toHaveLength(1);
    expect(dlq[0]?.reason).toBe(expectedReason);
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(Object.keys(metrics.counts).some((k) => k.startsWith("dlq:"))).toBe(
      true,
    );
  });
});

describe("erros transitórios", () => {
  const transientError = () =>
    Object.assign(new Error("connection reset"), { code: "ECONNRESET" });

  test("retry com backoff até dar certo, sem ir para a DLQ", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    let calls = 0;
    const flaky = {
      execute: (
        ...args: Parameters<SubmitWagerTransactionUseCase["execute"]>
      ) => {
        calls += 1;
        if (calls <= 2) return Promise.reject(transientError());
        return realUseCase.execute(...args);
      },
    };
    startConsumer({ useCase: flaky, metrics });

    await send(messageFor(wallet), wallet.walletId);
    await until(async () => (await debitCount(wallet.walletId)) === 1, 25_000);
    await until(async () => (await queueDepth(urls.requests)) === 0);

    expect(calls).toBe(3);
    expect(metrics.counts["retried:TRANSIENT_INFRA_ERROR"]).toBe(2);
    expect(await queueDepth(urls.requestsDlq)).toBe(0);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
  });

  test("esgotadas as tentativas, a mensagem vai para a DLQ", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    let calls = 0;
    const alwaysDown = {
      execute: () => {
        calls += 1;
        return Promise.reject(transientError());
      },
    };
    startConsumer({ useCase: alwaysDown, metrics });

    await send(messageFor(wallet), wallet.walletId);
    await until(
      async () => Object.keys(metrics.counts).some((k) => k.startsWith("dlq:")),
      30_000,
    );

    const dlq = await readDlq();
    expect(calls).toBe(MAX_ATTEMPTS);
    expect(dlq).toHaveLength(1);
    expect(dlq[0]?.reason).toBe("MAX_ATTEMPTS_EXCEEDED:TRANSIENT_INFRA_ERROR");
    await until(async () => (await queueDepth(urls.requests)) === 0);
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
  });
});

describe("várias instâncias", () => {
  test("3 consumers, 3 wallets, mensagens duplicadas: cada débito uma vez", async () => {
    const wallets = await Promise.all(
      Array.from({ length: 3 }, () => seedWallet(orm, "1000.00")),
    );
    const metrics = makeMetrics();
    for (let i = 0; i < 3; i += 1) startConsumer({ metrics });

    for (const wallet of wallets) {
      for (let i = 0; i < 10; i += 1) {
        const message = messageFor(wallet, {
          data: { money: { amount: "10.00", currency: "BRL" } },
        });
        await send(message, wallet.walletId);
        await send(message, wallet.walletId);
      }
    }
    await until(
      async () =>
        (await countRows(
          orm,
          `select count(*) as n from wager_transactions where kind = 'BET'`,
        )) === 30,
      30_000,
    );
    await until(async () => (await queueDepth(urls.requests)) === 0, 30_000);

    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("900.00");
      expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("900.00");
      expect(await debitCount(wallet.walletId)).toBe(10);
    }
    expect(metrics.counts.duplicate).toBe(30);
    expect(await queueDepth(urls.requestsDlq)).toBe(0);
  });

  test("duas apostas de 80 com saldo 100 vindas da fila: uma processa e uma rejeita", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const metrics = makeMetrics();
    for (let i = 0; i < 3; i += 1) startConsumer({ metrics });

    const money = { amount: "80.00", currency: "BRL" };
    await send(messageFor(wallet, { data: { money } }), wallet.walletId);
    await send(messageFor(wallet, { data: { money } }), wallet.walletId);
    await until(
      async () =>
        (metrics.counts["processed:PROCESSED"] ?? 0) +
          (metrics.counts["processed:REJECTED"] ?? 0) ===
        2,
    );

    expect(metrics.counts["processed:PROCESSED"]).toBe(1);
    expect(metrics.counts["processed:REJECTED"]).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("20.00");
    expect(await debitCount(wallet.walletId)).toBe(1);
  });
});

describe("shutdown (SIGTERM)", () => {
  test("stop() espera a mensagem em andamento terminar e confirmá-la", async () => {
    const wallet = await seedWallet(orm, "100.00");
    let started = false;
    const slow = {
      execute: async (
        ...args: Parameters<SubmitWagerTransactionUseCase["execute"]>
      ) => {
        started = true;
        await Bun.sleep(700);
        return realUseCase.execute(...args);
      },
    };
    const consumer = startConsumer({ useCase: slow });

    await send(messageFor(wallet), wallet.walletId);
    await until(async () => started);
    await consumer.stop();

    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(await queueDepth(urls.requests)).toBe(0);
  });

  test("o que ainda não começou é devolvido e outra instância processa sem duplicar", async () => {
    const wallets = await Promise.all(
      Array.from({ length: 6 }, () => seedWallet(orm, "100.00")),
    );
    let started = 0;
    const slow = {
      execute: async (
        ...args: Parameters<SubmitWagerTransactionUseCase["execute"]>
      ) => {
        started += 1;
        await Bun.sleep(400);
        return realUseCase.execute(...args);
      },
    };
    const dying = startConsumer({ useCase: slow });

    for (const wallet of wallets) {
      await send(messageFor(wallet), wallet.walletId);
    }
    await until(async () => started >= 1);
    await dying.stop();

    startConsumer();
    await until(
      async () =>
        (await countRows(
          orm,
          `select count(*) as n from wager_transactions where kind = 'BET' and status = 'PROCESSED'`,
        )) === 6,
      30_000,
    );
    await until(async () => (await queueDepth(urls.requests)) === 0);

    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
      expect(await debitCount(wallet.walletId)).toBe(1);
    }
  });
});

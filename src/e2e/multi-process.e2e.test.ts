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
import { SendMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { MikroORM } from "@mikro-orm/postgresql";
import {
  type AppProcess,
  createQueueSet,
  createSqsClient,
  drainBodies,
  type QueueSet,
  queueDepth,
  spawnApp,
} from "../test/cluster";
import {
  balanceOf,
  countRows,
  ledgerBalanceOf,
  type SeededWallet,
  seedWallet,
  until,
} from "../test/seed";
import { setupTestOrm, truncateAll } from "../test/test-database";

setDefaultTimeout(180_000);

const runId = Bun.randomUUIDv7().slice(-8);
let queueCounter = 0;

let orm: MikroORM;
let sqs: SQSClient;
let queues: QueueSet;
const started: AppProcess[] = [];

beforeAll(async () => {
  orm = await setupTestOrm();
  sqs = createSqsClient();
});

beforeEach(async () => {
  await truncateAll(orm);
  queueCounter += 1;
  queues = await createQueueSet(sqs, `mp-${runId}-${queueCounter}`);
});

afterEach(async () => {
  await Promise.all(started.splice(0).map((app) => app.stop()));
});

afterAll(async () => {
  await orm.close();
});

const start = async (env: Record<string, string> = {}) => {
  const app = await spawnApp(queues, env);
  started.push(app);
  return app;
};

const startMany = (count: number, env: Record<string, string> = {}) =>
  Promise.all(Array.from({ length: count }, () => start(env)));

let counter = 0;
const betBody = (
  wallet: SeededWallet,
  overrides: Record<string, unknown> = {},
) => {
  counter += 1;
  const externalTransactionId = `mp-${counter}-${Bun.randomUUIDv7()}`;
  return {
    providerId: "provider-a",
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET",
    money: { amount: "25.00", currency: "BRL" },
    ...overrides,
  };
};

const post = (
  app: AppProcess,
  body: ReturnType<typeof betBody>,
  key = `provider-a:${body.externalTransactionId}`,
) =>
  fetch(`${app.url}/wagering/transactions`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify(body),
  }).then(async (res) => ({
    status: res.status,
    json: (await res.json()) as any,
  }));

const message = (body: ReturnType<typeof betBody>, messageId?: string) => ({
  messageId: messageId ?? `msg-${Bun.randomUUIDv7()}`,
  type: "WagerTransactionRequested",
  occurredAt: new Date().toISOString(),
  data: {
    ...body,
    idempotencyKey: `provider-a:${body.externalTransactionId}`,
  },
});

const sendMessage = (payload: unknown, groupId: string) =>
  sqs.send(
    new SendMessageCommand({
      QueueUrl: queues.urls.requests,
      MessageBody: JSON.stringify(payload),
      MessageGroupId: groupId,
      MessageDeduplicationId: Bun.randomUUIDv7(),
    }),
  );

const debits = (walletId: string) =>
  countRows(
    orm,
    `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`,
    [walletId],
  );

const betsProcessed = () =>
  countRows(
    orm,
    `select count(*) as n from wager_transactions where kind = 'BET' and status = 'PROCESSED'`,
  );

const expectLedgerMatches = async (wallets: SeededWallet[]) => {
  for (const wallet of wallets) {
    expect(await balanceOf(orm, wallet.walletId)).toBe(
      await ledgerBalanceOf(orm, wallet.walletId),
    );
  }
};

const reconcileAll = async (app: AppProcess, wallets: SeededWallet[]) => {
  for (const wallet of wallets) {
    const response = await fetch(
      `${app.url}/wallets/${wallet.walletId}/reconciliation`,
      { method: "POST" },
    );
    const json = (await response.json()) as { consistent: boolean };
    expect(json.consistent).toBe(true);
  }
};

describe("3 processos simultâneos via HTTP", () => {
  test("a mesma aposta 50 vezes espalhada entre os processos: um único débito", async () => {
    const apps = await startMany(3);
    const wallet = await seedWallet(orm, "1000.00");
    const body = betBody(wallet);

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        post(apps[i % 3] as AppProcess, body),
      ),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    expect(new Set(responses.map((r) => r.json.transactionId)).size).toBe(1);
    expect(await debits(wallet.walletId)).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("975.00");
    await expectLedgerMatches([wallet]);
  });

  test("12 apostas de 80 disputando saldo 100 em 3 processos: só uma passa", async () => {
    const apps = await startMany(3);
    const wallet = await seedWallet(orm, "100.00");

    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        post(
          apps[i % 3] as AppProcess,
          betBody(wallet, { money: { amount: "80.00", currency: "BRL" } }),
        ),
      ),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 422)).toHaveLength(11);
    expect(await balanceOf(orm, wallet.walletId)).toBe("20.00");
    expect(await debits(wallet.walletId)).toBe(1);
    await expectLedgerMatches([wallet]);
  });

  test("wallets distintas em paralelo entre processos não interferem", async () => {
    const apps = await startMany(3);
    const wallets = await Promise.all(
      Array.from({ length: 12 }, () => seedWallet(orm, "100.00")),
    );

    const responses = await Promise.all(
      wallets.map((wallet, i) =>
        post(apps[i % 3] as AppProcess, betBody(wallet)),
      ),
    );

    expect(responses.every((r) => r.status === 201)).toBe(true);
    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    }
    await expectLedgerMatches(wallets);
  });
});

describe("3 processos consumindo o SQS", () => {
  test("mensagens duplicadas entre consumidores: cada débito acontece uma vez", async () => {
    const apps = await startMany(3);
    const wallets = await Promise.all(
      Array.from({ length: 3 }, () => seedWallet(orm, "1000.00")),
    );

    for (const wallet of wallets) {
      for (let i = 0; i < 10; i += 1) {
        const payload = message(
          betBody(wallet, { money: { amount: "10.00", currency: "BRL" } }),
        );
        await sendMessage(payload, wallet.walletId);
        await sendMessage(payload, wallet.walletId);
      }
    }

    await until(async () => (await betsProcessed()) === 30, 60_000);
    await until(
      async () => (await queueDepth(sqs, queues.urls.requests)) === 0,
      60_000,
    );

    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("900.00");
      expect(await debits(wallet.walletId)).toBe(10);
    }
    expect(await queueDepth(sqs, queues.urls.requestsDlq)).toBe(0);
    await expectLedgerMatches(wallets);
    await reconcileAll(apps[0] as AppProcess, wallets);
  });
});

describe("processo morto (kill -9)", () => {
  test("depois do commit e antes do ack: a mensagem volta e não duplica", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const crashing = await start({
      FAULT_CRASH_BEFORE_ACK: "1",
      OUTBOX_WORKER_ENABLED: "0",
    });

    await sendMessage(message(betBody(wallet)), wallet.walletId);
    await Promise.race([
      crashing.exited,
      Bun.sleep(60_000).then(() => {
        throw new Error("o processo não morreu");
      }),
    ]);

    expect(crashing.hasExited()).toBe(true);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(await debits(wallet.walletId)).toBe(1);
    expect(await queueDepth(sqs, queues.urls.requests)).toBeGreaterThan(0);

    const survivor = await start();
    await until(
      async () => (await queueDepth(sqs, queues.urls.requests)) === 0,
      60_000,
    );

    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(await debits(wallet.walletId)).toBe(1);
    expect(
      await countRows(
        orm,
        `select count(*) as n from inbox_messages where processed_at is not null`,
      ),
    ).toBe(1);
    expect(await queueDepth(sqs, queues.urls.requestsDlq)).toBe(0);
    await reconcileAll(survivor, [wallet]);
  });

  test("matar um dos 3 consumidores no meio da carga não perde nem duplica nada", async () => {
    const apps = await startMany(3);
    const wallets = await Promise.all(
      Array.from({ length: 6 }, () => seedWallet(orm, "1000.00")),
    );

    for (const wallet of wallets) {
      for (let i = 0; i < 10; i += 1) {
        await sendMessage(
          message(
            betBody(wallet, { money: { amount: "10.00", currency: "BRL" } }),
          ),
          wallet.walletId,
        );
      }
    }

    await until(async () => (await betsProcessed()) >= 8, 60_000);
    (apps[0] as AppProcess).signal("SIGKILL");

    await until(async () => (await betsProcessed()) === 60, 90_000);
    await until(
      async () => (await queueDepth(sqs, queues.urls.requests)) === 0,
      90_000,
    );

    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("900.00");
      expect(await debits(wallet.walletId)).toBe(10);
    }
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where kind = 'BET'`,
      ),
    ).toBe(60);
    expect(await queueDepth(sqs, queues.urls.requestsDlq)).toBe(0);
    await expectLedgerMatches(wallets);
    await reconcileAll(apps[1] as AppProcess, wallets);
  });

  test("commit feito, processo morreu antes de publicar: outra instância publica", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const dying = await start({
      CONSUMER_ENABLED: "0",
      OUTBOX_WORKER_ENABLED: "0",
      PENDING_REFERENCE_WORKER_ENABLED: "0",
    });

    const response = await post(dying, betBody(wallet));
    expect(response.status).toBe(201);
    dying.signal("SIGKILL");
    await dying.exited;

    expect(
      await countRows(
        orm,
        `select count(*) as n from outbox_messages where published_at is null`,
      ),
    ).toBe(2);
    expect(await queueDepth(sqs, queues.urls.events)).toBe(0);

    await startMany(2, { CONSUMER_ENABLED: "0" });
    await until(
      async () =>
        (await countRows(
          orm,
          `select count(*) as n from outbox_messages where published_at is null`,
        )) === 0,
      30_000,
    );

    const bodies = await drainBodies(sqs, queues.urls.events);
    const types = bodies
      .map((b) => (JSON.parse(b) as { eventType: string }).eventType)
      .sort();
    expect(types).toEqual([
      "WagerTransactionProcessed",
      "WalletBalanceChanged",
    ]);
  });

  test("reinício: a referência pendente sobrevive e é aplicada depois", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = betBody(wallet);
    const dying = await start({
      PENDING_REFERENCE_WORKER_ENABLED: "0",
      CONSUMER_ENABLED: "0",
    });

    const refund = await post(
      dying,
      betBody(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );
    expect(refund.status).toBe(202);
    dying.signal("SIGKILL");
    await dying.exited;

    const revived = await start();
    expect((await post(revived, bet)).status).toBe(201);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");

    await until(
      async () =>
        (await countRows(
          orm,
          `select count(*) as n from wager_transactions where kind = 'REFUND' and status = 'PROCESSED'`,
        )) === 1,
      30_000,
    );

    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    await expectLedgerMatches([wallet]);
    await reconcileAll(revived, [wallet]);
  });
});

describe("encerramento gracioso (SIGTERM)", () => {
  test("o processo termina sozinho e nada se perde nem duplica", async () => {
    const [terminating, other] = await startMany(2);
    const wallets = await Promise.all(
      Array.from({ length: 4 }, () => seedWallet(orm, "1000.00")),
    );

    for (const wallet of wallets) {
      for (let i = 0; i < 5; i += 1) {
        await sendMessage(
          message(
            betBody(wallet, { money: { amount: "10.00", currency: "BRL" } }),
          ),
          wallet.walletId,
        );
      }
    }

    await until(async () => (await betsProcessed()) >= 3, 60_000);
    (terminating as AppProcess).signal("SIGTERM");
    await Promise.race([
      (terminating as AppProcess).exited,
      Bun.sleep(30_000).then(() => {
        throw new Error("o processo não encerrou após o SIGTERM");
      }),
    ]);
    expect((terminating as AppProcess).hasExited()).toBe(true);

    await until(async () => (await betsProcessed()) === 20, 90_000);
    await until(
      async () => (await queueDepth(sqs, queues.urls.requests)) === 0,
      90_000,
    );

    for (const wallet of wallets) {
      expect(await balanceOf(orm, wallet.walletId)).toBe("950.00");
      expect(await debits(wallet.walletId)).toBe(5);
    }
    expect(await queueDepth(sqs, queues.urls.requestsDlq)).toBe(0);
    await expectLedgerMatches(wallets);
    await reconcileAll(other as AppProcess, wallets);
  });
});

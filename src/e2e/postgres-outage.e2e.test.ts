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
import { ControllableProxy } from "../test/tcp-proxy";
import {
  setupTestOrm,
  testDatabaseUrl,
  truncateAll,
} from "../test/test-database";

setDefaultTimeout(180_000);

const runId = Bun.randomUUIDv7().slice(-8);
let queueCounter = 0;

let orm: MikroORM;
let sqs: SQSClient;
let queues: QueueSet;
let proxy: ControllableProxy;
const started: AppProcess[] = [];

beforeAll(async () => {
  orm = await setupTestOrm();
  sqs = createSqsClient();
});

beforeEach(async () => {
  await truncateAll(orm);
  queueCounter += 1;
  queues = await createQueueSet(sqs, `out-${runId}-${queueCounter}`);
  const target = new URL(testDatabaseUrl());
  proxy = ControllableProxy.start(target.hostname, Number(target.port));
});

afterEach(async () => {
  proxy.stop();
  await Promise.all(started.splice(0).map((app) => app.stop()));
});

afterAll(async () => {
  await orm.close();
});

const startBehindProxy = async (env: Record<string, string> = {}) => {
  const url = new URL(testDatabaseUrl());
  url.hostname = "127.0.0.1";
  url.port = String(proxy.port);
  const app = await spawnApp(queues, { DATABASE_URL: url.toString(), ...env });
  started.push(app);
  return app;
};

let counter = 0;
const betBody = (wallet: SeededWallet, amount = "10.00") => {
  counter += 1;
  const externalTransactionId = `out-${counter}-${Bun.randomUUIDv7()}`;
  return {
    providerId: "provider-a",
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET",
    money: { amount, currency: "BRL" },
  };
};

const post = async (app: AppProcess, body: ReturnType<typeof betBody>) => {
  const response = await fetch(`${app.url}/wagering/transactions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `provider-a:${body.externalTransactionId}`,
    },
    body: JSON.stringify(body),
  });
  return {
    status: response.status,
    retryAfter: response.headers.get("retry-after"),
    json: (await response.json()) as any,
  };
};

const postUntilAccepted = async (
  app: AppProcess,
  body: ReturnType<typeof betBody>,
  timeoutMs = 30_000,
) => {
  const deadline = Date.now() + timeoutMs;
  let last = await post(app, body);
  while ([503, 500].includes(last.status) && Date.now() < deadline) {
    await Bun.sleep(200);
    last = await post(app, body);
  }
  return last;
};

const ready = async (app: AppProcess) => {
  const response = await fetch(`${app.url}/health/ready`);
  return { status: response.status, json: (await response.json()) as unknown };
};

const debits = (walletId: string) =>
  countRows(
    orm,
    `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`,
    [walletId],
  );

describe("PostgreSQL indisponível por alguns segundos", () => {
  test("HTTP responde 503 retryable, o processo sobrevive e a mesma key funciona depois", async () => {
    const app = await startBehindProxy();
    const wallet = await seedWallet(orm, "1000.00");

    expect((await post(app, betBody(wallet))).status).toBe(201);

    proxy.cut();
    const failing = betBody(wallet);
    const during = await post(app, failing);

    expect(during.status).toBe(503);
    expect(during.json.code).toBe("TEMPORARILY_UNAVAILABLE");
    expect(during.json.retryable).toBe(true);
    expect(during.retryAfter).toBe("1");

    const live = await fetch(`${app.url}/health/live`);
    expect(live.status).toBe(200);
    expect((await ready(app)).status).toBe(503);
    expect(await debits(wallet.walletId)).toBe(1);

    proxy.restore();
    const after = await postUntilAccepted(app, failing);

    expect(after.status).toBe(201);
    expect(app.hasExited()).toBe(false);
    expect((await ready(app)).status).toBe(200);
    expect(await debits(wallet.walletId)).toBe(2);
    expect(await balanceOf(orm, wallet.walletId)).toBe("980.00");
  });

  test("queda no meio de 40 requisições: cada aposta é debitada exatamente uma vez", async () => {
    const app = await startBehindProxy();
    const wallets = await Promise.all(
      Array.from({ length: 4 }, () => seedWallet(orm, "1000.00")),
    );
    const bodies = wallets.flatMap((wallet) =>
      Array.from({ length: 10 }, () => betBody(wallet)),
    );

    const inFlight = bodies.map((body) => post(app, body));
    await Bun.sleep(15);
    proxy.cut();
    await Bun.sleep(1500);
    proxy.restore();

    const first = await Promise.all(inFlight);
    expect(first.some((r) => r.status === 503)).toBe(true);

    const finals = await Promise.all(
      bodies.map((body, i) =>
        (first[i] as { status: number }).status === 201
          ? Promise.resolve(first[i] as Awaited<ReturnType<typeof post>>)
          : postUntilAccepted(app, body),
      ),
    );

    expect(finals.every((r) => [200, 201].includes(r.status))).toBe(true);
    expect(app.hasExited()).toBe(false);
    for (const wallet of wallets) {
      expect(await debits(wallet.walletId)).toBe(10);
      expect(await balanceOf(orm, wallet.walletId)).toBe("900.00");
      expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("900.00");
    }
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where kind = 'BET'`,
      ),
    ).toBe(40);
  });

  test("o consumidor SQS tenta de novo e processa uma única vez, sem DLQ", async () => {
    const app = await startBehindProxy();
    const wallet = await seedWallet(orm, "100.00");
    const body = betBody(wallet, "25.00");

    proxy.cut();
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queues.urls.requests,
        MessageBody: JSON.stringify({
          messageId: `msg-${Bun.randomUUIDv7()}`,
          type: "WagerTransactionRequested",
          occurredAt: new Date().toISOString(),
          data: {
            ...body,
            idempotencyKey: `provider-a:${body.externalTransactionId}`,
          },
        }),
        MessageGroupId: wallet.walletId,
        MessageDeduplicationId: Bun.randomUUIDv7(),
      }),
    );
    await Bun.sleep(5000);
    expect(await debits(wallet.walletId)).toBe(0);
    proxy.restore();

    await until(async () => (await debits(wallet.walletId)) === 1, 60_000);
    await until(
      async () => (await queueDepth(sqs, queues.urls.requests)) === 0,
      60_000,
    );

    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
    expect(await queueDepth(sqs, queues.urls.requestsDlq)).toBe(0);
    expect(app.hasExited()).toBe(false);
  });

  test("o publisher da outbox sobrevive à queda e publica tudo depois", async () => {
    const app = await startBehindProxy({ CONSUMER_ENABLED: "0" });
    const wallet = await seedWallet(orm, "100.00");
    await post(app, betBody(wallet));

    proxy.cut();
    await Bun.sleep(1500);
    proxy.restore();

    await until(
      async () =>
        (await countRows(
          orm,
          `select count(*) as n from outbox_messages where published_at is null`,
        )) === 0,
      30_000,
    );
    expect(app.hasExited()).toBe(false);
  });
});

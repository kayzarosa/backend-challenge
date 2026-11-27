import "reflect-metadata";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { GetQueueAttributesCommand } from "@aws-sdk/client-sqs";
import type { MikroORM } from "@mikro-orm/postgresql";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { HealthService } from "./health/health";
import { createSqsClient, ensureQueues } from "./messaging/infrastructure/sqs";
import type { AppLogger, LogFields } from "./shared/application/logger";
import { type Metrics, noopMetrics } from "./shared/application/metrics";
import { JsonLogger } from "./shared/infrastructure/json-logger";
import {
  balanceOf,
  countRows,
  type SeededWallet,
  seedWallet,
} from "./test/seed";
import {
  setupTestOrm,
  testDatabaseUrl,
  truncateAll,
} from "./test/test-database";
import { SubmitWagerTransactionUseCase } from "./wagering/application/submit-wager-transaction";
import { TransactionProcessor } from "./wagering/application/transaction-processor";
import { MikroWageringUnitOfWork } from "./wagering/infrastructure/mikro-wagering-store";

setDefaultTimeout(30_000);

let orm: MikroORM;
let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  orm = await setupTestOrm();
  app = await NestFactory.create(
    AppModule.forRoot({ databaseUrl: testDatabaseUrl(), messaging: false }),
    { logger: false },
  );
  await app.listen(0);
  baseUrl = await app.getUrl();
});

beforeEach(async () => {
  await truncateAll(orm);
});

afterAll(async () => {
  await app.close();
  await orm.close();
});

const call = async (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined && { "content-type": "application/json" }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const isJson = response.headers.get("content-type")?.includes("json");
  return {
    status: response.status,
    json: (isJson && text ? JSON.parse(text) : undefined) as any,
    text,
  };
};

let counter = 0;
const bet = (
  wallet: SeededWallet,
  amount = "25.00",
  overrides: Record<string, unknown> = {},
) => {
  counter += 1;
  const externalTransactionId = `obs-${counter}-${Bun.randomUUIDv7()}`;
  const body = {
    providerId: "provider-a",
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET",
    money: { amount, currency: "BRL" },
    ...overrides,
  };
  return {
    body,
    send: () =>
      call("POST", "/wagering/transactions", body, {
        "idempotency-key": `provider-a:${externalTransactionId}`,
      }),
  };
};

const sumMetric = (text: string, name: string): number =>
  text
    .split("\n")
    .filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `))
    .reduce((total, l) => total + Number(l.split(" ").at(-1)), 0);

const metricValue = (text: string, series: string): number => {
  const line = text
    .split("\n")
    .find((l) => l.startsWith(`${series} `) || l === series);
  return line ? Number(line.slice(series.length).trim()) : 0;
};

describe("GET /metrics", () => {
  test("expõe as métricas exigidas depois de operar o sistema", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const first = bet(wallet, "40.00");
    await first.send();
    await first.send();
    await bet(wallet, "90.00").send();

    const metrics = await call("GET", "/metrics");

    expect(metrics.status).toBe(200);
    expect(metrics.text).toContain("# TYPE wager_transactions_total counter");
    expect(
      metricValue(
        metrics.text,
        'wager_transactions_total{kind="BET",status="PROCESSED"}',
      ),
    ).toBe(1);
    expect(
      metricValue(
        metrics.text,
        'wager_transactions_total{kind="BET",status="REJECTED"}',
      ),
    ).toBe(1);
    expect(
      metricValue(
        metrics.text,
        'wager_duplicates_detected_total{source="idempotency"}',
      ),
    ).toBe(1);
    expect(
      sumMetric(metrics.text, "wager_processing_duration_seconds_count"),
    ).toBeGreaterThanOrEqual(3);
    expect(
      metricValue(metrics.text, "wager_wallet_lock_wait_seconds_count"),
    ).toBeGreaterThanOrEqual(2);
    expect(metrics.text).toContain("wager_outbox_lag_seconds");
    expect(metrics.text).toContain("wager_pending_reference_transactions");
    expect(metrics.text).toContain("process_cpu_user_seconds_total");
  });

  test("outbox pendente aparece no gauge de pendentes e no lag", async () => {
    const wallet = await seedWallet(orm, "100.00");
    await bet(wallet).send();
    await Bun.sleep(1100);

    const metrics = await call("GET", "/metrics");

    expect(metricValue(metrics.text, "wager_outbox_pending")).toBe(2);
    expect(
      metricValue(metrics.text, "wager_outbox_lag_seconds"),
    ).toBeGreaterThan(0.5);
  });

  test("referência pendente é contada no gauge", async () => {
    const wallet = await seedWallet(orm, "100.00");
    await bet(wallet, "10.00", {
      kind: "REFUND",
      referenceExternalTransactionId: "nunca-chega",
    }).send();

    const metrics = await call("GET", "/metrics");

    expect(
      metricValue(metrics.text, "wager_pending_reference_transactions"),
    ).toBe(1);
  });
});

describe("conflitos de lock", () => {
  test("deadlock real entre duas transações é contado e vira erro transitório", async () => {
    const [a, b] = await Promise.all([
      seedWallet(orm, "100.00"),
      seedWallet(orm, "100.00"),
    ]);
    const conflicts: string[] = [];
    const uow = new MikroWageringUnitOfWork(orm.em, {
      ...noopMetrics,
      lockConflict: (type: string) => conflicts.push(type),
    } as Metrics);

    const lockBoth = (first: string, second: string) =>
      uow.run(async (store) => {
        await store.lockWallet(first);
        await Bun.sleep(300);
        await store.lockWallet(second);
      });

    const results = await Promise.allSettled([
      lockBoth(a.walletId, b.walletId),
      lockBoth(b.walletId, a.walletId),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(conflicts).toEqual(["deadlock"]);
  });

  test("corrida de idempotência entre wallets distintas conta como conflito", async () => {
    const [a, b] = await Promise.all([
      seedWallet(orm, "100.00"),
      seedWallet(orm, "100.00"),
    ]);
    const conflicts: string[] = [];
    const ids = { next: () => Bun.randomUUIDv7() };
    const useCase = new SubmitWagerTransactionUseCase(
      new MikroWageringUnitOfWork(orm.em),
      new TransactionProcessor(ids),
      { now: () => new Date() },
      ids,
      {
        ...noopMetrics,
        lockConflict: (type: string) => conflicts.push(type),
      } as Metrics,
    );
    const base = {
      idempotencyKey: "provider-a:mesma-chave",
      providerId: "provider-a",
      externalTransactionId: "mesma-chave",
      roundId: "r",
      gameId: "g",
      kind: "BET",
      money: { amount: "10.00", currency: "BRL" },
      correlationId: "c",
    };

    const results = await Promise.allSettled([
      useCase.execute({ ...base, walletId: a.walletId, playerId: a.playerId }),
      useCase.execute({ ...base, walletId: b.walletId, playerId: b.playerId }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(conflicts).toContain("idempotency_race");
  });
});

describe("logs estruturados", () => {
  test("o caso de uso loga os ids de diagnóstico e nunca valores financeiros", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const logged: { msg: string; fields?: LogFields }[] = [];
    const logger: AppLogger = {
      info: (msg, fields) => logged.push({ msg, fields }),
      warn: (msg, fields) => logged.push({ msg, fields }),
      error: (msg, fields) => logged.push({ msg, fields }),
    };
    const lines: string[] = [];
    const jsonLogger = new JsonLogger({ write: (line) => lines.push(line) });
    const ids = { next: () => Bun.randomUUIDv7() };
    const useCase = new SubmitWagerTransactionUseCase(
      new MikroWageringUnitOfWork(orm.em),
      new TransactionProcessor(ids),
      { now: () => new Date() },
      ids,
      undefined,
      {
        info: (msg, fields) => {
          logger.info(msg, fields);
          jsonLogger.info(msg, fields);
        },
        warn: logger.warn,
        error: logger.error,
      },
    );

    const result = await useCase.execute({
      idempotencyKey: "provider-a:log-1",
      providerId: "provider-a",
      externalTransactionId: "log-1",
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: "r",
      gameId: "g",
      kind: "BET",
      money: { amount: "33.33", currency: "BRL" },
      correlationId: "corr-123",
    });

    expect(logged).toHaveLength(1);
    expect(logged[0]?.fields).toMatchObject({
      correlationId: "corr-123",
      transactionId: result.transactionId,
      walletId: wallet.walletId,
      providerId: "provider-a",
      status: "PROCESSED",
    });

    const line = lines.join("\n");
    expect(() => JSON.parse(line)).not.toThrow();
    expect(line).not.toContain("33.33");
    expect(line).not.toContain("amount");
  });
});

describe("health", () => {
  test("GET /health/live responde 200 sem depender de nada", async () => {
    const response = await call("GET", "/health/live");
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ status: "ok" });
  });

  test("GET /health/ready checa o Postgres", async () => {
    const response = await call("GET", "/health/ready");
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ status: "ok", checks: { postgres: "up" } });
  });

  test("não exige autenticação nem header nenhum", async () => {
    expect((await call("GET", "/health/live")).status).toBe(200);
    expect((await call("GET", "/health/ready")).status).toBe(200);
  });
});

describe("HealthService", () => {
  const postgres = {
    name: "postgres",
    check: async () => {
      await orm.em.execute("select 1");
    },
  };

  test("SQS real acessível: ready", async () => {
    const client = createSqsClient();
    const urls = await ensureQueues(client, {
      requests: `health-${Bun.randomUUIDv7().slice(-8)}-req.fifo`,
      requestsDlq: `health-${Bun.randomUUIDv7().slice(-8)}-dlq.fifo`,
      events: `health-${Bun.randomUUIDv7().slice(-8)}-ev.fifo`,
    });
    const health = new HealthService([
      postgres,
      {
        name: "sqs",
        check: async () => {
          await client.send(
            new GetQueueAttributesCommand({
              QueueUrl: urls.requests,
              AttributeNames: ["QueueArn"],
            }),
          );
        },
      },
    ]);

    expect(await health.readiness()).toEqual({
      status: "ok",
      checks: { postgres: "up", sqs: "up" },
    });
  });

  test("SQS inalcançável: not ready, com o culpado identificado", async () => {
    const unreachable = createSqsClient("http://127.0.0.1:1");
    const health = new HealthService(
      [
        postgres,
        {
          name: "sqs",
          check: async () => {
            await unreachable.send(
              new GetQueueAttributesCommand({
                QueueUrl: "http://127.0.0.1:1/000000000000/q.fifo",
                AttributeNames: ["QueueArn"],
              }),
            );
          },
        },
      ],
      1500,
    );

    expect(await health.readiness()).toEqual({
      status: "unavailable",
      checks: { postgres: "up", sqs: "down" },
    });
  });

  test("check lento estoura o timeout e conta como down", async () => {
    const health = new HealthService(
      [{ name: "slow", check: () => Bun.sleep(500) }],
      50,
    );
    expect((await health.readiness()).checks).toEqual({ slow: "down" });
  });

  test("durante o shutdown fica not ready para o balanceador drenar", async () => {
    const health = new HealthService([postgres]);
    health.markShuttingDown();
    expect(await health.readiness()).toEqual({
      status: "unavailable",
      checks: { app: "shutting_down" },
    });
  });
});

describe("POST /wallets/:id/reconciliation", () => {
  const createWallet = async (amount = "1000.00") => {
    const playerId = Bun.randomUUIDv7();
    const response = await call("POST", "/wallets", {
      playerId,
      initialBalance: { amount, currency: "BRL" },
    });
    return { playerId, walletId: response.json.id as string };
  };

  test("wallet consistente depois de várias operações", async () => {
    const wallet = await createWallet("1000.00");
    await bet(wallet, "25.00").send();
    await bet(wallet, "10.50").send();
    await bet(wallet, "100.00", { kind: "WIN" }).send();

    const response = await call(
      "POST",
      `/wallets/${wallet.walletId}/reconciliation`,
    );

    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      walletId: wallet.walletId,
      storedBalance: { amount: "1064.50", currency: "BRL" },
      calculatedBalance: { amount: "1064.50", currency: "BRL" },
      difference: { amount: "0.00", currency: "BRL" },
      consistent: true,
      checkedEntries: 4,
    });
  });

  test("wallet sem lançamentos e saldo zero é consistente", async () => {
    const wallet = await createWallet("0.00");
    const response = await call(
      "POST",
      `/wallets/${wallet.walletId}/reconciliation`,
    );
    expect(response.json.consistent).toBe(true);
    expect(response.json.checkedEntries).toBe(0);
  });

  test("divergência é sinalizada, contada, e NÃO é corrigida em silêncio", async () => {
    const wallet = await createWallet("1000.00");
    await orm.em
      .getConnection()
      .execute(`update wallets set balance = 999.00 where id = ?`, [
        wallet.walletId,
      ]);
    const before = metricValue(
      (await call("GET", "/metrics")).text,
      "wager_reconciliation_divergences_total",
    );

    const response = await call(
      "POST",
      `/wallets/${wallet.walletId}/reconciliation`,
    );

    expect(response.status).toBe(200);
    expect(response.json.consistent).toBe(false);
    expect(response.json.storedBalance.amount).toBe("999.00");
    expect(response.json.calculatedBalance.amount).toBe("1000.00");
    expect(response.json.difference.amount).toBe("-1.00");
    expect(await balanceOf(orm, wallet.walletId)).toBe("999.00");

    const after = metricValue(
      (await call("GET", "/metrics")).text,
      "wager_reconciliation_divergences_total",
    );
    expect(after).toBe(before + 1);
  });

  test("a divergência é logada com o walletId e sem valores", async () => {
    const wallet = await createWallet("500.00");
    await orm.em
      .getConnection()
      .execute(`update wallets set balance = 700.00 where id = ?`, [
        wallet.walletId,
      ]);
    const lines: string[] = [];
    const { ReconcileWalletUseCase } = await import(
      "./wallets/application/reconcile-wallet"
    );
    const { PostgresReconciliationReader } = await import(
      "./wallets/infrastructure/postgres-reconciliation-reader"
    );
    const useCase = new ReconcileWalletUseCase(
      new PostgresReconciliationReader(orm.em),
      undefined,
      new JsonLogger({ write: (line) => lines.push(line) }),
    );

    await useCase.execute(wallet.walletId, "corr-recon");

    const logged = JSON.parse(lines[0] ?? "{}");
    expect(logged).toMatchObject({
      level: "error",
      walletId: wallet.walletId,
      correlationId: "corr-recon",
    });
    expect(lines[0]).not.toContain("700");
  });

  test("404 para wallet inexistente e 400 para id inválido", async () => {
    expect(
      (await call("POST", `/wallets/${Bun.randomUUIDv7()}/reconciliation`))
        .status,
    ).toBe(404);
    expect((await call("POST", "/wallets/abc/reconciliation")).status).toBe(
      400,
    );
  });

  test("com escritas concorrentes, nunca há falso positivo (um snapshot só)", async () => {
    const wallet = await createWallet("10000.00");
    const bets = Array.from({ length: 60 }, () => bet(wallet, "10.00").send());
    const reconciliations = Array.from({ length: 40 }, () =>
      call("POST", `/wallets/${wallet.walletId}/reconciliation`),
    );

    const results = await Promise.all(reconciliations);
    await Promise.all(bets);

    expect(results.every((r) => r.json.consistent === true)).toBe(true);
    expect(
      await countRows(
        orm,
        `select count(*) as n from wallet_ledger_entries where wallet_id = ?`,
        [wallet.walletId],
      ),
    ).toBe(61);
    expect(await balanceOf(orm, wallet.walletId)).toBe("9400.00");
  });
});

import os from "node:os";
import { SendMessageBatchCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { MikroORM } from "@mikro-orm/postgresql";
import {
  type AppProcess,
  createQueueSet,
  createSqsClient,
  deleteQueueSet,
  type QueueSet,
  queueDepth,
  spawnApp,
} from "../test/cluster";
import { setupOrmFor, truncateAll } from "../test/test-database";

const DATABASE = "wagering_load";
const DURATION_SECONDS = Number(process.env.LOAD_DURATION_SECONDS ?? 10);
const PROCESSES = Number(process.env.LOAD_PROCESSES ?? 3);
const DISTRIBUTED_WALLETS = Number(process.env.LOAD_WALLETS ?? 500);
const SQS_MESSAGES = Number(process.env.LOAD_SQS_MESSAGES ?? 1500);
const SQS_WALLETS = 150;
const INITIAL_BALANCE = "1000000.00";
const BET_AMOUNT = "1.00";
const DUPLICATE_EVERY = 10;
const RESULTS_FILE =
  process.env.LOAD_RESULTS_FILE ??
  new URL("../../docs/load-test-results.json", import.meta.url).pathname;

interface Wallet {
  id: string;
  player_id: string;
}

interface Invariants {
  ok: boolean;
  walletsWhereBalanceDiffersFromLedger: number;
  debitEntries: number;
  expectedDebitEntries: number;
  betTransactions: number;
  expectedBetTransactions: number;
  balanceDifference: string;
}

interface ScenarioResult {
  scenario: string;
  concurrency: number | null;
  wallets: number;
  processes: number;
  seconds: number;
  accepted: number;
  rejected: number;
  replays: number;
  errors: number;
  retriedAfterError: number;
  serverErrors: Record<string, number>;
  statusCounts: Record<string, number>;
  throughputPerSecond: number;
  clientLatencyMs: Record<"p50" | "p95" | "p99" | "max", number>;
  serverLatencyMs: Record<"p50" | "p95" | "p99", number | null>;
  walletLockWaitAvgMs: number;
  lockConflicts: number;
  retries: number;
  outboxMaxLagSeconds: number;
  outboxMaxPending: number;
  outboxDrainSeconds: number;
  outboxCycle: {
    cycles: number;
    eventsPerCycle: number;
    claimAvgMs: number;
    publishAvgMs: number;
    saveAvgMs: number;
  };
  invariants: Invariants;
}

const round = (value: number, digits = 1) =>
  Math.round(value * 10 ** digits) / 10 ** digits;

const percentile = (sorted: number[], q: number): number => {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, index)] ?? 0;
};

const sumMetric = (text: string, name: string): number =>
  text
    .split("\n")
    .filter((l) => l.startsWith(`${name}{`) || l.startsWith(`${name} `))
    .reduce((total, l) => total + Number(l.split(" ").at(-1)), 0);

const histogramPercentiles = (
  texts: string[],
  name: string,
): Record<"p50" | "p95" | "p99", number | null> => {
  const buckets = new Map<number, number>();
  for (const text of texts) {
    for (const line of text.split("\n")) {
      if (!line.startsWith(`${name}_bucket{`)) continue;
      const le = /le="([^"]+)"/.exec(line)?.[1];
      if (!le) continue;
      const bound = le === "+Inf" ? Number.POSITIVE_INFINITY : Number(le);
      buckets.set(
        bound,
        (buckets.get(bound) ?? 0) + Number(line.split(" ").at(-1)),
      );
    }
  }
  const ordered = [...buckets.entries()].sort(([a], [b]) => a - b);
  const total = ordered.at(-1)?.[1] ?? 0;
  const at = (q: number): number | null => {
    if (total === 0) return null;
    const hit = ordered.find(([, count]) => count >= q * total);
    if (!hit || !Number.isFinite(hit[0])) return null;
    return round(hit[0] * 1000, 0);
  };
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
};

const outboxCycle = (texts: string[]): ScenarioResult["outboxCycle"] => {
  const phase = (name: string, suffix: "sum" | "count") =>
    texts.reduce(
      (total, text) =>
        total +
        text
          .split("\n")
          .filter((line) =>
            line.startsWith(
              `wager_outbox_phase_seconds_${suffix}{phase="${name}"}`,
            ),
          )
          .reduce((t, line) => t + Number(line.split(" ").at(-1)), 0),
      0,
    );
  const published = texts.reduce(
    (total, text) => total + sumMetric(text, "wager_outbox_published_total"),
    0,
  );
  const cycles = phase("publish", "count");
  const avg = (name: string) =>
    cycles === 0 ? 0 : round((phase(name, "sum") / cycles) * 1000, 1);
  return {
    cycles,
    eventsPerCycle: cycles === 0 ? 0 : round(published / cycles, 1),
    claimAvgMs: avg("claim"),
    publishAvgMs: avg("publish"),
    saveAvgMs: avg("save"),
  };
};

const collectServerErrors = (apps: AppProcess[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const app of apps) {
    for (const line of app.stderr.join("").split("\n")) {
      const message = /"error":"([^"]+)"/.exec(line)?.[1];
      if (message) counts[message] = (counts[message] ?? 0) + 1;
    }
  }
  return counts;
};

const scrape = async (app: AppProcess): Promise<string> =>
  (await fetch(`${app.url}/metrics`)).text();

const withCluster = async <T>(
  queues: QueueSet,
  processes: number,
  env: Record<string, string>,
  work: (apps: AppProcess[]) => Promise<T>,
): Promise<T> => {
  const apps = await Promise.all(
    Array.from({ length: processes }, () =>
      spawnApp(queues, {
        DATABASE_URL: process.env.LOAD_DATABASE_URL ?? databaseUrl(),
        LOG_SILENT: "0",
        ...env,
      }),
    ),
  );
  try {
    return await work(apps);
  } finally {
    await Promise.all(apps.map((app) => app.stop()));
    await deleteQueueSet(createSqsClient(), queues);
  }
};

const databaseUrl = (): string => {
  const base = new URL(
    process.env.TEST_ADMIN_DATABASE_URL ??
      "postgres://wagering:wagering@localhost:5434/wagering",
  );
  base.pathname = `/${DATABASE}`;
  return base.toString();
};

const seedWallets = async (orm: MikroORM, count: number): Promise<Wallet[]> =>
  (await orm.em.execute(
    `insert into wallets (id, player_id, currency, balance, version, created_at, updated_at)
     select gen_random_uuid(), gen_random_uuid(), 'BRL', ${INITIAL_BALANCE}, 1, now(), now()
     from generate_series(1, ?)
     returning id, player_id`,
    [count],
  )) as unknown as Wallet[];

const scalar = async (orm: MikroORM, sql: string): Promise<string> => {
  const rows = (await orm.em.execute(sql)) as unknown as { v: string }[];
  return String(rows[0]?.v ?? "0");
};

const waitForOutboxDrain = async (
  orm: MikroORM,
  timeoutMs = 180_000,
): Promise<number> => {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    const pending = Number(
      await scalar(
        orm,
        "select count(*) as v from outbox_messages where published_at is null",
      ),
    );
    if (pending === 0) return round((performance.now() - startedAt) / 1000, 2);
    await Bun.sleep(100);
  }
  return Number.POSITIVE_INFINITY;
};

const verify = async (
  orm: MikroORM,
  walletCount: number,
  accepted: number,
  rejected: number,
): Promise<Invariants> => {
  const mismatched = Number(
    await scalar(
      orm,
      `select count(*) as v from wallets w
       left join lateral (
         select coalesce(sum(case when l.direction = 'CREDIT' then l.amount else -l.amount end), 0) as delta
         from wallet_ledger_entries l where l.wallet_id = w.id
       ) d on true
       where w.balance <> ${INITIAL_BALANCE}::numeric + d.delta`,
    ),
  );
  const debitEntries = Number(
    await scalar(
      orm,
      "select count(*) as v from wallet_ledger_entries where direction = 'DEBIT'",
    ),
  );
  const betTransactions = Number(
    await scalar(
      orm,
      "select count(*) as v from wager_transactions where kind = 'BET'",
    ),
  );
  const totalBalance = await scalar(
    orm,
    "select coalesce(sum(balance), 0) as v from wallets",
  );
  const expectedTotal = (
    walletCount * Number(INITIAL_BALANCE) -
    accepted * Number(BET_AMOUNT)
  ).toFixed(2);
  const balanceDifference = (
    Number(totalBalance) - Number(expectedTotal)
  ).toFixed(2);

  const expectedBets = accepted + rejected;
  return {
    ok:
      mismatched === 0 &&
      debitEntries === accepted &&
      betTransactions === expectedBets &&
      Number(balanceDifference) === 0,
    walletsWhereBalanceDiffersFromLedger: mismatched,
    debitEntries,
    expectedDebitEntries: accepted,
    betTransactions,
    expectedBetTransactions: expectedBets,
    balanceDifference,
  };
};

const sampleOutbox = (app: AppProcess) => {
  let maxLag = 0;
  let maxPending = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      const text = await scrape(app).catch(() => undefined);
      if (text) {
        maxLag = Math.max(maxLag, sumMetric(text, "wager_outbox_lag_seconds"));
        maxPending = Math.max(
          maxPending,
          sumMetric(text, "wager_outbox_pending"),
        );
      }
      await Bun.sleep(500);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
      return { maxLag, maxPending };
    },
  };
};

const runHttpScenario = async (
  orm: MikroORM,
  scenario: string,
  walletCount: number,
  concurrency: number,
): Promise<ScenarioResult> => {
  await truncateAll(orm);
  const wallets = await seedWallets(orm, walletCount);
  const queues = await createQueueSet(
    createSqsClient(),
    `load-${Bun.randomUUIDv7().slice(-8)}`,
  );

  return withCluster(
    queues,
    PROCESSES,
    { CONSUMER_ENABLED: "0" },
    async (apps) => {
      const sampler = sampleOutbox(apps[0] as AppProcess);
      const latencies: number[] = [];
      const statusCounts: Record<string, number> = {};
      let accepted = 0;
      let rejected = 0;
      let replays = 0;
      let errors = 0;
      let retriedAfterError = 0;
      let sequence = 0;
      let next = 0;

      const count = (status: number | string) => {
        statusCounts[String(status)] = (statusCounts[String(status)] ?? 0) + 1;
      };

      const build = () => {
        sequence += 1;
        const wallet = wallets[
          Math.floor(Math.random() * wallets.length)
        ] as Wallet;
        const externalTransactionId = `load-${sequence}-${Bun.randomUUIDv7()}`;
        return {
          key: `provider-a:${externalTransactionId}`,
          body: JSON.stringify({
            providerId: "provider-a",
            externalTransactionId,
            playerId: wallet.player_id,
            walletId: wallet.id,
            roundId: "round-load",
            gameId: "load-game",
            kind: "BET",
            money: { amount: BET_AMOUNT, currency: "BRL" },
          }),
        };
      };

      const startedAt = performance.now();
      const deadline = startedAt + DURATION_SECONDS * 1000;

      const worker = async () => {
        let iteration = 0;
        let previous: ReturnType<typeof build> | undefined;
        while (performance.now() < deadline) {
          iteration += 1;
          const isDuplicate =
            previous !== undefined && iteration % DUPLICATE_EVERY === 0;
          const request = isDuplicate && previous ? previous : build();
          const app = apps[next++ % apps.length] as AppProcess;
          const requestStartedAt = performance.now();
          try {
            const response = await fetch(`${app.url}/wagering/transactions`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "idempotency-key": request.key,
              },
              body: request.body,
            });
            await response.text();
            const elapsed = performance.now() - requestStartedAt;
            count(response.status);
            if (isDuplicate && response.status === 200) {
              replays += 1;
              latencies.push(elapsed);
            } else if (response.status === 201) {
              accepted += 1;
              if (isDuplicate) retriedAfterError += 1;
              latencies.push(elapsed);
            } else if (response.status === 422) {
              rejected += 1;
              latencies.push(elapsed);
            } else errors += 1;
          } catch {
            count("network_error");
            errors += 1;
          }
          if (!isDuplicate) previous = request;
        }
      };

      await Promise.all(Array.from({ length: concurrency }, worker));
      const seconds = (performance.now() - startedAt) / 1000;

      const outboxDrainSeconds = await waitForOutboxDrain(orm);
      const { maxLag, maxPending } = await sampler.stop();
      const texts = await Promise.all(apps.map(scrape));
      const lockWaitCount = texts.reduce(
        (t, x) => t + sumMetric(x, "wager_wallet_lock_wait_seconds_count"),
        0,
      );
      const lockWaitSum = texts.reduce(
        (t, x) => t + sumMetric(x, "wager_wallet_lock_wait_seconds_sum"),
        0,
      );
      const sorted = [...latencies].sort((a, b) => a - b);

      return {
        scenario,
        concurrency,
        wallets: walletCount,
        processes: PROCESSES,
        seconds: round(seconds, 1),
        accepted,
        rejected,
        replays,
        errors,
        retriedAfterError,
        serverErrors: collectServerErrors(apps),
        statusCounts,
        throughputPerSecond: round((accepted + rejected + replays) / seconds),
        clientLatencyMs: {
          p50: round(percentile(sorted, 0.5)),
          p95: round(percentile(sorted, 0.95)),
          p99: round(percentile(sorted, 0.99)),
          max: round(sorted.at(-1) ?? 0),
        },
        serverLatencyMs: histogramPercentiles(
          texts,
          "wager_processing_duration_seconds",
        ),
        walletLockWaitAvgMs:
          lockWaitCount === 0
            ? 0
            : round((lockWaitSum / lockWaitCount) * 1000, 2),
        lockConflicts: texts.reduce(
          (t, x) => t + sumMetric(x, "wager_lock_conflicts_total"),
          0,
        ),
        retries: texts.reduce(
          (t, x) => t + sumMetric(x, "wager_retries_total"),
          0,
        ),
        outboxMaxLagSeconds: round(maxLag, 2),
        outboxMaxPending: maxPending,
        outboxDrainSeconds,
        outboxCycle: outboxCycle(texts),
        invariants: await verify(orm, walletCount, accepted, rejected),
      };
    },
  );
};

const runSqsScenario = async (orm: MikroORM): Promise<ScenarioResult> => {
  await truncateAll(orm);
  const wallets = await seedWallets(orm, SQS_WALLETS);
  const sqs: SQSClient = createSqsClient();
  const queues = await createQueueSet(
    sqs,
    `load-sqs-${Bun.randomUUIDv7().slice(-8)}`,
    30,
  );

  return withCluster(
    queues,
    PROCESSES,
    { QUEUE_VISIBILITY_TIMEOUT_SECONDS: "30" },
    async (apps) => {
      const sampler = sampleOutbox(apps[0] as AppProcess);
      const entries: { body: string; group: string }[] = [];
      for (let i = 0; i < SQS_MESSAGES; i += 1) {
        const wallet = wallets[
          Math.floor(Math.random() * wallets.length)
        ] as Wallet;
        const externalTransactionId = `sqs-${i}-${Bun.randomUUIDv7()}`;
        const body = JSON.stringify({
          messageId: `msg-${Bun.randomUUIDv7()}`,
          type: "WagerTransactionRequested",
          occurredAt: new Date().toISOString(),
          data: {
            providerId: "provider-a",
            externalTransactionId,
            idempotencyKey: `provider-a:${externalTransactionId}`,
            playerId: wallet.player_id,
            walletId: wallet.id,
            roundId: "round-load",
            gameId: "load-game",
            kind: "BET",
            money: { amount: BET_AMOUNT, currency: "BRL" },
          },
        });
        entries.push({ body, group: wallet.id });
        if (i % DUPLICATE_EVERY === 0) {
          entries.push({ body, group: wallet.id });
        }
      }

      const startedAt = performance.now();
      const batches: (typeof entries)[] = [];
      for (let i = 0; i < entries.length; i += 10) {
        batches.push(entries.slice(i, i + 10));
      }
      let cursor = 0;
      const sender = async () => {
        while (cursor < batches.length) {
          const batch = batches[cursor++] as typeof entries;
          await sqs.send(
            new SendMessageBatchCommand({
              QueueUrl: queues.urls.requests,
              Entries: batch.map((entry, index) => ({
                Id: String(index),
                MessageBody: entry.body,
                MessageGroupId: entry.group,
                MessageDeduplicationId: Bun.randomUUIDv7(),
              })),
            }),
          );
        }
      };
      await Promise.all(Array.from({ length: 8 }, sender));
      const sendSeconds = (performance.now() - startedAt) / 1000;

      const deadline = performance.now() + 240_000;
      let processed = 0;
      while (performance.now() < deadline) {
        processed = Number(
          await scalar(
            orm,
            "select count(*) as v from wager_transactions where kind = 'BET'",
          ),
        );
        if (
          processed >= SQS_MESSAGES &&
          (await queueDepth(sqs, queues.urls.requests)) === 0
        ) {
          break;
        }
        await Bun.sleep(200);
      }
      const seconds = (performance.now() - startedAt) / 1000;
      const dlq = await queueDepth(sqs, queues.urls.requestsDlq);

      const outboxDrainSeconds = await waitForOutboxDrain(orm);
      const { maxLag, maxPending } = await sampler.stop();
      const texts = await Promise.all(apps.map(scrape));
      const lockWaitCount = texts.reduce(
        (t, x) => t + sumMetric(x, "wager_wallet_lock_wait_seconds_count"),
        0,
      );
      const lockWaitSum = texts.reduce(
        (t, x) => t + sumMetric(x, "wager_wallet_lock_wait_seconds_sum"),
        0,
      );

      return {
        scenario: `sqs (${entries.length} mensagens enviadas, enviadas em ${round(sendSeconds, 1)}s)`,
        concurrency: null,
        wallets: SQS_WALLETS,
        processes: PROCESSES,
        seconds: round(seconds, 1),
        accepted: processed,
        rejected: 0,
        replays: entries.length - SQS_MESSAGES,
        errors: dlq,
        retriedAfterError: 0,
        serverErrors: collectServerErrors(apps),
        statusCounts: { dlq },
        throughputPerSecond: round(processed / seconds),
        clientLatencyMs: { p50: 0, p95: 0, p99: 0, max: 0 },
        serverLatencyMs: histogramPercentiles(
          texts,
          "wager_processing_duration_seconds",
        ),
        walletLockWaitAvgMs:
          lockWaitCount === 0
            ? 0
            : round((lockWaitSum / lockWaitCount) * 1000, 2),
        lockConflicts: texts.reduce(
          (t, x) => t + sumMetric(x, "wager_lock_conflicts_total"),
          0,
        ),
        retries: texts.reduce(
          (t, x) => t + sumMetric(x, "wager_retries_total"),
          0,
        ),
        outboxMaxLagSeconds: round(maxLag, 2),
        outboxMaxPending: maxPending,
        outboxDrainSeconds,
        outboxCycle: outboxCycle(texts),
        invariants: await verify(orm, SQS_WALLETS, processed, 0),
      };
    },
  );
};

const collectEnvironment = async (orm: MikroORM) => {
  const text = async (command: () => Promise<string>): Promise<string> => {
    try {
      return (await command()).trim();
    } catch {
      return "indisponível";
    }
  };
  const cpus = os.cpus();
  return {
    generatedAt: new Date().toISOString(),
    host: `${os.type()} ${os.release()} ${os.arch()}`,
    cpu: `${cpus[0]?.model ?? "?"} x${cpus.length}`,
    memoryGB: round(os.totalmem() / 1024 ** 3, 1),
    bun: Bun.version,
    applicationProcesses: PROCESSES,
    dbPoolMaxPerProcess: Number(process.env.DB_POOL_MAX ?? 10),
    postgres: await scalar(orm, "select version() as v").then(
      (v) => v.split(",")[0],
    ),
    postgresMaxConnections: await scalar(
      orm,
      "select current_setting('max_connections') as v",
    ),
    container: await text(
      async () =>
        await Bun.$`docker info --format "{{.OperatingSystem}}, {{.NCPU}} CPUs, {{.MemTotal}} bytes"`.text(),
    ),
    loadGenerator: "mesma máquina dos servidores, processo Bun único com fetch",
    durationSecondsPerLevel: DURATION_SECONDS,
    duplicateEveryNthRequest: DUPLICATE_EVERY,
  };
};

const printResult = (r: ScenarioResult) => {
  console.log(
    `\n▶ ${r.scenario}${r.concurrency ? ` | concorrência ${r.concurrency}` : ""}`,
  );
  console.log(
    `  ${r.seconds}s | aceitas ${r.accepted} (${r.retriedAfterError} só no reenvio) | rejeitadas ${r.rejected} | replays ${r.replays} | erros ${r.errors} | ${r.throughputPerSecond} resp/s`,
  );
  console.log(
    `  cliente p50/p95/p99/max: ${r.clientLatencyMs.p50}/${r.clientLatencyMs.p95}/${r.clientLatencyMs.p99}/${r.clientLatencyMs.max} ms | servidor (limite do bucket) p50/p95/p99: ${r.serverLatencyMs.p50}/${r.serverLatencyMs.p95}/${r.serverLatencyMs.p99} ms`,
  );
  console.log(
    `  espera pelo lock (média) ${r.walletLockWaitAvgMs} ms | conflitos ${r.lockConflicts} | retries ${r.retries} | outbox lag máx ${r.outboxMaxLagSeconds}s, pendentes máx ${r.outboxMaxPending}, drenou em ${r.outboxDrainSeconds}s`,
  );
  if (Object.keys(r.serverErrors).length > 0) {
    console.log(`  erros no servidor: ${JSON.stringify(r.serverErrors)}`);
  }
  console.log(
    `  ciclo da outbox: ${r.outboxCycle.cycles} ciclos, ${r.outboxCycle.eventsPerCycle} eventos/ciclo | claim ${r.outboxCycle.claimAvgMs} ms, publicação ${r.outboxCycle.publishAvgMs} ms, gravação ${r.outboxCycle.saveAvgMs} ms (médias por ciclo)`,
  );
  console.log(
    `  invariantes: ${r.invariants.ok ? "OK" : "VIOLADAS"} ${JSON.stringify(r.invariants)}`,
  );
};

const POOL_PER_PROCESS = Number(process.env.DB_POOL_MAX ?? 10);

const preflight = async (orm: MikroORM) => {
  const maxConnections = Number(
    await scalar(orm, "select current_setting('max_connections') as v"),
  );
  const others = Number(
    await scalar(
      orm,
      `select count(*) as v from pg_stat_activity
       where datname is not null and datname not in ('postgres', '${DATABASE}')`,
    ),
  );
  const needed = PROCESSES * POOL_PER_PROCESS + 8;
  const available = maxConnections - 3 - others;
  console.log(
    `Pré-verificação: max_connections=${maxConnections}, conexões de outros bancos=${others}, livres=${available}, necessárias≈${needed}`,
  );
  if (available < needed) {
    console.error(
      `\nRecusando rodar: só há ${available} conexões livres no PostgreSQL e o experimento precisa de ~${needed}.\nOutro cliente está ocupando conexões (por exemplo um servidor de desenvolvimento aberto). Encerre-o e rode de novo.`,
    );
    await orm.close();
    process.exit(2);
  }
  return { maxConnections, otherConnectionsAtStart: others };
};

const main = async () => {
  const orm = await setupOrmFor(DATABASE);
  const connectionInfo = await preflight(orm);
  const environment = {
    ...(await collectEnvironment(orm)),
    otherConnectionsAtStart: connectionInfo.otherConnectionsAtStart,
  };
  console.log("Ambiente:", JSON.stringify(environment, null, 2));

  const results: ScenarioResult[] = [];
  const run = async (task: () => Promise<ScenarioResult>) => {
    const result = await task();
    results.push(result);
    printResult(result);
  };

  const only = process.env.LOAD_ONLY;
  const selected = (id: string) => !only || only.split(",").includes(id);

  for (const concurrency of [8, 32, 96]) {
    if (!selected(`distributed-${concurrency}`)) continue;
    await run(() =>
      runHttpScenario(
        orm,
        `wallets distribuídas (${DISTRIBUTED_WALLETS} wallets)`,
        DISTRIBUTED_WALLETS,
        concurrency,
      ),
    );
  }
  for (const concurrency of [8, 32]) {
    if (!selected(`hot-${concurrency}`)) continue;
    await run(() =>
      runHttpScenario(orm, "wallet quente (1 wallet)", 1, concurrency),
    );
  }
  if (selected("sqs")) await run(() => runSqsScenario(orm));

  await Bun.write(
    RESULTS_FILE,
    `${JSON.stringify({ environment, results }, null, 2)}\n`,
  );
  console.log(`\nResultados gravados em ${RESULTS_FILE}`);

  await orm.close();
  const violated = results.filter((r) => !r.invariants.ok);
  if (violated.length > 0) {
    console.error(`\n${violated.length} cenário(s) violaram invariantes.`);
    process.exit(1);
  }
  console.log("\nTodas as invariantes se mantiveram em todos os cenários.");
  process.exit(0);
};

await main();

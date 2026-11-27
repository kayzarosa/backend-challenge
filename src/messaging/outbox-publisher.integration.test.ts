import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import {
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { MikroORM } from "@mikro-orm/postgresql";
import { type Metrics, noopMetrics } from "../shared/application/metrics";
import { PollingWorker } from "../shared/application/polling-worker";
import { setupTestOrm, truncateAll } from "../test/test-database";
import {
  type EventPublisher,
  OutboxPublisher,
  type OutboxUnitOfWork,
  publishEach,
} from "./application/outbox-publisher";
import { PostgresOutboxUnitOfWork } from "./infrastructure/postgres-outbox-store";
import {
  createSqsClient,
  ensureQueues,
  type QueueUrls,
} from "./infrastructure/sqs";
import { SqsEventPublisher } from "./infrastructure/sqs-event-publisher";

let orm: MikroORM;
let sqs: SQSClient;
let urls: QueueUrls;
let uow: OutboxUnitOfWork;

const run = Bun.randomUUIDv7().slice(-8);
let now = new Date();
const clock = { now: () => now };

let queueCounter = 0;

beforeAll(async () => {
  orm = await setupTestOrm();
  sqs = createSqsClient();
  uow = new PostgresOutboxUnitOfWork(orm.em);
});

beforeEach(async () => {
  await truncateAll(orm);
  now = new Date();
  queueCounter += 1;
  const prefix = `t-${run}-${queueCounter}`;
  urls = await ensureQueues(sqs, {
    requests: `${prefix}-req.fifo`,
    requestsDlq: `${prefix}-dlq.fifo`,
    events: `${prefix}-events.fifo`,
  });
});

afterAll(async () => {
  await orm.close();
});

const seedEvents = async (count: number, sharedWalletId?: string) => {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const id = Bun.randomUUIDv7();
    const walletId = sharedWalletId ?? Bun.randomUUIDv7();
    ids.push(id);
    await orm.em
      .getConnection()
      .execute(
        `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts) values (?, ?, 'WalletBalanceChanged', ?::jsonb, ?, 0)`,
        [
          id,
          walletId,
          JSON.stringify({ eventId: id, data: { walletId } }),
          new Date(Date.now() + i),
        ],
      );
  }
  return ids;
};

const countingPublisher = (inner: EventPublisher) => {
  const published: string[] = [];
  const publisher: EventPublisher = {
    publishBatch: async (messages) => {
      const delivered = await inner.publishBatch(messages);
      for (const message of delivered) published.push(message.id);
      return delivered;
    },
  };
  return { publisher, published };
};

const drainQueue = async (): Promise<string[]> => {
  const bodies: string[] = [];
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: urls.events,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: attempt === 0 ? 2 : 1,
        VisibilityTimeout: 60,
      }),
    );
    const messages = result.Messages ?? [];
    if (messages.length === 0 && attempt > 0) break;
    for (const message of messages) bodies.push(message.Body ?? "");
    if (messages.length > 0) {
      await sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: urls.events,
          Entries: messages.map((m, index) => ({
            Id: String(index),
            ReceiptHandle: m.ReceiptHandle ?? "",
          })),
        }),
      );
    }
  }
  return bodies;
};

const pendingCount = async () => {
  const rows = await orm.em
    .getConnection()
    .execute(
      `select count(*) as n from outbox_messages where published_at is null`,
    );
  return Number((rows[0] as { n: string }).n);
};

const sqsPublisher = () => new SqsEventPublisher(sqs, urls.events);

describe("OutboxPublisher", () => {
  test("publica os pendentes no SQS e marca como publicados", async () => {
    const ids = await seedEvents(5);
    const publisher = new OutboxPublisher(uow, sqsPublisher(), clock, 20);

    const report = await publisher.publishOnce();
    const again = await publisher.publishOnce();

    expect(report).toEqual({ claimed: 5, published: 5, failed: 0 });
    expect(again.claimed).toBe(0);
    expect(await pendingCount()).toBe(0);

    const bodies = await drainQueue();
    const eventIds = bodies.map((b) => JSON.parse(b).eventId as string);
    expect(eventIds.sort()).toEqual([...ids].sort());
  });

  test("dois publishers sobre a mesma outbox nunca publicam o mesmo evento", async () => {
    const ids = await seedEvents(60);
    const a = countingPublisher(sqsPublisher());
    const b = countingPublisher(sqsPublisher());
    const publisherA = new OutboxPublisher(uow, a.publisher, clock, 10);
    const publisherB = new OutboxPublisher(uow, b.publisher, clock, 10);

    const loop = async (publisher: OutboxPublisher) => {
      for (let i = 0; i < 6; i += 1) await publisher.publishOnce();
    };
    await Promise.all([loop(publisherA), loop(publisherB)]);

    const all = [...a.published, ...b.published];
    expect(all).toHaveLength(60);
    expect(new Set(all).size).toBe(60);
    expect([...all].sort()).toEqual([...ids].sort());
    expect(a.published.length).toBeGreaterThan(0);
    expect(b.published.length).toBeGreaterThan(0);
    expect(await pendingCount()).toBe(0);
  });

  test("falha agenda retry com backoff e preserva a ordem da wallet", async () => {
    const walletA = Bun.randomUUIDv7();
    const walletB = Bun.randomUUIDv7();
    const [a1, a2] = (await seedEvents(2, walletA)) as [string, string];
    const [b1] = (await seedEvents(1, walletB)) as [string];

    const failing = new Set([a1]);
    const published: string[] = [];
    const flaky = publishEach(async (message) => {
      if (failing.has(message.id)) throw new Error("SQS indisponível");
      published.push(message.id);
    });
    const publisher = new OutboxPublisher(uow, flaky, clock, 20);

    const first = await publisher.publishOnce();
    expect(first.claimed).toBe(2);
    expect(first.failed).toBe(1);
    expect(published).toEqual([b1]);

    const rows = (await orm.em
      .getConnection()
      .execute(
        `select id, attempts, next_attempt_at is not null as scheduled from outbox_messages where published_at is null order by id`,
      )) as { id: string; attempts: number; scheduled: boolean }[];
    const failed = rows.find((r) => r.id === a1);
    const skipped = rows.find((r) => r.id === a2);
    expect(failed?.attempts).toBe(1);
    expect(failed?.scheduled).toBe(true);
    expect(skipped?.attempts).toBe(0);

    const tooEarly = await publisher.publishOnce();
    expect(tooEarly.claimed).toBe(0);
    expect(published).toEqual([b1]);

    failing.clear();
    now = new Date(now.getTime() + 60_000);
    await publisher.publishOnce();
    expect(published).toEqual([b1, a1]);
    await publisher.publishOnce();
    expect(published).toEqual([b1, a1, a2]);
    expect(await pendingCount()).toBe(0);
  });

  test("dois publishers concorrentes preservam a ordem dentro da wallet", async () => {
    const walletId = Bun.randomUUIDv7();
    const ids = await seedEvents(25, walletId);
    const order: string[] = [];
    const logging = (inner: EventPublisher): EventPublisher => ({
      publishBatch: async (messages) => {
        const delivered = await inner.publishBatch(messages);
        for (const message of delivered) order.push(message.id);
        return delivered;
      },
    });
    const a = new OutboxPublisher(uow, logging(sqsPublisher()), clock, 10);
    const b = new OutboxPublisher(uow, logging(sqsPublisher()), clock, 10);

    const loop = async (publisher: OutboxPublisher) => {
      for (let i = 0; i < 40; i += 1) {
        await publisher.publishOnce();
        if (order.length === ids.length) return;
      }
    };
    await Promise.all([loop(a), loop(b)]);

    expect(order).toEqual(ids);
  });

  test("backoff cresce a cada tentativa seguida", async () => {
    const [id] = await seedEvents(1);
    const alwaysFails = publishEach(async () => {
      throw new Error("down");
    });
    const publisher = new OutboxPublisher(uow, alwaysFails, clock, 20);

    const delays: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      await publisher.publishOnce();
      const rows = (await orm.em
        .getConnection()
        .execute(
          `select extract(epoch from next_attempt_at) * 1000 as at from outbox_messages where id = ?`,
          [id],
        )) as { at: string }[];
      const next = Number(rows[0]?.at);
      delays.push(Math.round((next - now.getTime()) / 100) * 100);
      now = new Date(next + 1);
    }

    expect(delays[1] ?? 0).toBeGreaterThan(delays[0] ?? 0);
    expect(delays[2] ?? 0).toBeGreaterThan(delays[1] ?? 0);
  });
});

describe("recuperação após falhas", () => {
  test("commit feito, processo morreu antes de publicar: outra instância assume", async () => {
    const ids = await seedEvents(3);
    expect(await pendingCount()).toBe(3);

    const newInstance = new OutboxPublisher(uow, sqsPublisher(), clock, 20);
    await newInstance.publishOnce();

    expect(await pendingCount()).toBe(0);
    const bodies = await drainQueue();
    expect(bodies.map((b) => JSON.parse(b).eventId as string).sort()).toEqual(
      [...ids].sort(),
    );
  });

  test("morreu depois de enviar e antes do commit: reenvia e o duplicado é inofensivo", async () => {
    const [id] = await seedEvents(1);
    const counter = countingPublisher(sqsPublisher());

    const crashingUow: OutboxUnitOfWork = {
      run: (work) =>
        uow.run(async (store) => {
          await work(store);
          throw new Error("processo morreu antes do commit");
        }),
    };
    const dying = new OutboxPublisher(
      crashingUow,
      counter.publisher,
      clock,
      20,
    );
    await expect(dying.publishOnce()).rejects.toThrow("processo morreu");

    expect(await pendingCount()).toBe(1);
    expect(counter.published).toEqual([id as string]);

    const survivor = new OutboxPublisher(uow, counter.publisher, clock, 20);
    await survivor.publishOnce();

    expect(counter.published).toEqual([id as string, id as string]);
    expect(await pendingCount()).toBe(0);

    const bodies = await drainQueue();
    expect(bodies).toHaveLength(1);
  });
});

describe("OutboxWorker", () => {
  const logger = { error: () => undefined };

  test("processa em loop e o stop() espera o ciclo atual terminar", async () => {
    const publisher = new OutboxPublisher(uow, sqsPublisher(), clock, 20);
    const worker = new PollingWorker(
      async () => (await publisher.publishOnce()).claimed > 0,
      30,
      logger,
    );
    worker.start();

    await seedEvents(4);
    const deadline = Date.now() + 5000;
    while ((await pendingCount()) > 0 && Date.now() < deadline) {
      await Bun.sleep(50);
    }
    await worker.stop();

    expect(await pendingCount()).toBe(0);

    await seedEvents(1);
    await Bun.sleep(150);
    expect(await pendingCount()).toBe(1);
  });

  test("um ciclo que falha não derruba o worker", async () => {
    let calls = 0;
    const errors: unknown[] = [];
    const flakyPublisher = {
      publishOnce: async () => {
        calls += 1;
        if (calls === 1) throw new Error("banco caiu");
        return { claimed: 0, published: 0, failed: 0 };
      },
    } as unknown as OutboxPublisher;
    const worker = new PollingWorker(
      async () => (await flakyPublisher.publishOnce()).claimed > 0,
      10,
      { error: (_m, e) => errors.push(e) },
    );

    worker.start();
    await Bun.sleep(150);
    await worker.stop();

    expect(errors).toHaveLength(1);
    expect(calls).toBeGreaterThan(1);
  });
});

describe("publicação em lote (SendMessageBatch)", () => {
  const spyClient = () => {
    const calls: { type: string; size: number }[] = [];
    const client = {
      send: (command: { constructor: { name: string }; input?: unknown }) => {
        const entries = (command.input as { Entries?: unknown[] } | undefined)
          ?.Entries;
        calls.push({
          type: command.constructor.name,
          size: entries?.length ?? 0,
        });
        return (sqs.send as (c: unknown) => Promise<unknown>)(command);
      },
    } as unknown as Pick<SQSClient, "send">;
    return { client, calls };
  };

  test("25 eventos viram 3 chamadas em lote (10, 10 e 5), e nenhuma chamada individual", async () => {
    const ids = await seedEvents(25);
    const { client, calls } = spyClient();
    const publisher = new OutboxPublisher(
      uow,
      new SqsEventPublisher(client, urls.events, 1),
      clock,
      100,
    );

    const report = await publisher.publishOnce();

    expect(report).toEqual({ claimed: 25, published: 25, failed: 0 });
    expect(calls.map((c) => c.type)).toEqual([
      "SendMessageBatchCommand",
      "SendMessageBatchCommand",
      "SendMessageBatchCommand",
    ]);
    expect(calls.map((c) => c.size)).toEqual([10, 10, 5]);
    expect(await pendingCount()).toBe(0);

    const bodies = await drainQueue();
    expect(bodies.map((b) => JSON.parse(b).eventId as string).sort()).toEqual(
      [...ids].sort(),
    );
  });

  test("falha parcial: só os eventos rejeitados pelo SQS voltam para retry", async () => {
    const ids = await seedEvents(10);
    const partial = {
      send: async () => ({ Failed: [{ Id: "3" }, { Id: "7" }] }),
    } as unknown as Pick<SQSClient, "send">;
    const publisher = new OutboxPublisher(
      uow,
      new SqsEventPublisher(partial, urls.events),
      clock,
      100,
    );

    const report = await publisher.publishOnce();

    expect(report).toEqual({ claimed: 10, published: 8, failed: 2 });
    const rows = (await orm.em
      .getConnection()
      .execute(
        `select id, attempts, published_at is not null as done, next_attempt_at is not null as scheduled from outbox_messages`,
      )) as {
      id: string;
      attempts: number;
      done: boolean;
      scheduled: boolean;
    }[];
    const pending = rows.filter((r) => !r.done);
    expect(pending).toHaveLength(2);
    expect(pending.every((r) => r.attempts === 1 && r.scheduled)).toBe(true);
    expect(rows.filter((r) => r.done).every((r) => r.attempts === 0)).toBe(
      true,
    );
    expect(ids).toHaveLength(10);
  });

  test("chamada inteira falha: só aquele lote é reagendado, os outros seguem", async () => {
    await seedEvents(30);
    let calls = 0;
    const flaky = {
      send: (command: unknown) => {
        calls += 1;
        if (calls === 1) return Promise.reject(new Error("SQS fora do ar"));
        return (sqs.send as (c: unknown) => Promise<unknown>)(command);
      },
    } as unknown as Pick<SQSClient, "send">;
    const publisher = new OutboxPublisher(
      uow,
      new SqsEventPublisher(flaky, urls.events, 1),
      clock,
      100,
    );

    const report = await publisher.publishOnce();

    expect(report).toEqual({ claimed: 30, published: 20, failed: 10 });
    expect(await pendingCount()).toBe(10);

    now = new Date(now.getTime() + 60_000);
    const retry = await publisher.publishOnce();
    expect(retry).toEqual({ claimed: 10, published: 10, failed: 0 });
    expect(await pendingCount()).toBe(0);
  });

  test("duas instâncias com lote de 100 publicam 300 eventos, cada um uma vez", async () => {
    const ids = await seedEvents(300);
    const a = countingPublisher(sqsPublisher());
    const b = countingPublisher(sqsPublisher());
    const publisherA = new OutboxPublisher(uow, a.publisher, clock, 100);
    const publisherB = new OutboxPublisher(uow, b.publisher, clock, 100);

    let cycles = 0;
    const loop = async (publisher: OutboxPublisher) => {
      for (let i = 0; i < 6; i += 1) {
        const report = await publisher.publishOnce();
        cycles += 1;
        if (report.claimed === 0) return;
      }
    };
    await Promise.all([loop(publisherA), loop(publisherB)]);

    const all = [...a.published, ...b.published];
    expect(all).toHaveLength(300);
    expect(new Set(all).size).toBe(300);
    expect([...all].sort()).toEqual([...ids].sort());
    expect(await pendingCount()).toBe(0);
    expect(cycles).toBeLessThan(12);
  });

  test("conta os eventos publicados na métrica", async () => {
    await seedEvents(25);
    let published = 0;
    const publisher = new OutboxPublisher(uow, sqsPublisher(), clock, 100, {
      ...noopMetrics,
      outboxPublished: (count: number) => {
        published += count;
      },
    } as Metrics);

    await publisher.publishOnce();

    expect(published).toBe(25);
  });
});

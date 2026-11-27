import "reflect-metadata";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { MikroORM } from "@mikro-orm/postgresql";
import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import {
  setupTestOrm,
  testDatabaseUrl,
  truncateAll,
} from "./test/test-database";

let orm: MikroORM;
let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  orm = await setupTestOrm();
  app = await NestFactory.create(
    AppModule.forRoot({ databaseUrl: testDatabaseUrl(), messaging: false }),
    {
      logger: false,
    },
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
  options: { body?: unknown; headers?: Record<string, string> } = {},
) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body !== undefined && { "content-type": "application/json" }),
      ...options.headers,
    },
    ...(options.body !== undefined && { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    json: (text ? JSON.parse(text) : undefined) as any,
  };
};

const createWallet = async (amount = "1000.00") => {
  const playerId = Bun.randomUUIDv7();
  const response = await call("POST", "/wallets", {
    body: { playerId, initialBalance: { amount, currency: "BRL" } },
  });
  return { playerId, walletId: response.json.id as string, response };
};

let counter = 0;
const submit = (
  wallet: { playerId: string; walletId: string },
  overrides: Record<string, unknown> = {},
  key?: string,
) => {
  counter += 1;
  const externalTransactionId = `tx-${counter}-${Bun.randomUUIDv7()}`;
  const body = {
    providerId: "provider-a",
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-987",
    gameId: "fortune-chimp",
    kind: "BET",
    money: { amount: "25.00", currency: "BRL" },
    ...overrides,
  };
  return {
    body,
    key: key ?? `provider-a:${body.externalTransactionId}`,
    send: () =>
      call("POST", "/wagering/transactions", {
        body,
        headers: {
          "idempotency-key": key ?? `provider-a:${body.externalTransactionId}`,
        },
      }),
  };
};

describe("POST /wallets", () => {
  test("201 com saldo e version 1, e o OPENING vai pro ledger", async () => {
    const { walletId, response } = await createWallet("1000.00");

    expect(response.status).toBe(201);
    expect(response.json.balance).toEqual({
      amount: "1000.00",
      currency: "BRL",
    });
    expect(response.json.version).toBe(1);

    const ledger = await call("GET", `/wallets/${walletId}/ledger`);
    expect(ledger.json.items).toHaveLength(1);
    expect(ledger.json.items[0].direction).toBe("CREDIT");
    expect(ledger.json.items[0].balanceAfter.amount).toBe("1000.00");
  });

  test("saldo inicial zero não gera lançamento", async () => {
    const { walletId } = await createWallet("0.00");
    const ledger = await call("GET", `/wallets/${walletId}/ledger`);
    expect(ledger.json.items).toHaveLength(0);
  });

  test("409 para o mesmo jogador e moeda", async () => {
    const playerId = Bun.randomUUIDv7();
    const body = {
      playerId,
      initialBalance: { amount: "10.00", currency: "BRL" },
    };
    await call("POST", "/wallets", { body });

    const duplicate = await call("POST", "/wallets", { body });

    expect(duplicate.status).toBe(409);
    expect(duplicate.json.code).toBe("WALLET_ALREADY_EXISTS");
    expect(duplicate.json.retryable).toBe(false);
  });

  test("moedas diferentes do mesmo jogador são wallets diferentes", async () => {
    const playerId = Bun.randomUUIDv7();
    const brl = await call("POST", "/wallets", {
      body: { playerId, initialBalance: { amount: "10.00", currency: "BRL" } },
    });
    const usd = await call("POST", "/wallets", {
      body: { playerId, initialBalance: { amount: "10.00", currency: "USD" } },
    });
    expect(brl.status).toBe(201);
    expect(usd.status).toBe(201);
  });

  test.each([
    ["valor com 3 casas", { amount: "1.234", currency: "BRL" }],
    ["valor negativo", { amount: "-1.00", currency: "BRL" }],
    ["notação científica", { amount: "1e3", currency: "BRL" }],
    ["moeda inválida", { amount: "1.00", currency: "real" }],
  ])("400 INVALID_PAYLOAD: %s", async (_name, initialBalance) => {
    const response = await call("POST", "/wallets", {
      body: { playerId: Bun.randomUUIDv7(), initialBalance },
    });
    expect(response.status).toBe(400);
    expect(response.json.code).toBe("INVALID_PAYLOAD");
    expect(response.json.retryable).toBe(false);
  });

  test("400 quando playerId não é UUID", async () => {
    const response = await call("POST", "/wallets", {
      body: {
        playerId: "abc",
        initialBalance: { amount: "1.00", currency: "BRL" },
      },
    });
    expect(response.status).toBe(400);
  });
});

describe("consultas", () => {
  test("GET /wallets/:id", async () => {
    const { walletId } = await createWallet("50.00");
    const response = await call("GET", `/wallets/${walletId}`);
    expect(response.status).toBe(200);
    expect(response.json.balance.amount).toBe("50.00");
  });

  test("404 para wallet inexistente e 400 para id inválido", async () => {
    expect((await call("GET", `/wallets/${Bun.randomUUIDv7()}`)).status).toBe(
      404,
    );
    expect((await call("GET", "/wallets/nao-e-uuid")).status).toBe(400);
  });

  test("404 para rota inexistente", async () => {
    const response = await call("GET", "/nada");
    expect(response.status).toBe(404);
    expect(response.json.code).toBe("NOT_FOUND");
  });

  test("ledger paginado com cursor estável, sem repetir nem pular", async () => {
    const wallet = await createWallet("1000.00");
    for (let i = 0; i < 4; i += 1) {
      await submit(wallet, {
        money: { amount: "10.00", currency: "BRL" },
      }).send();
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `limit=2${cursor ? `&cursor=${cursor}` : ""}`;
      const page = await call(
        "GET",
        `/wallets/${wallet.walletId}/ledger?${query}`,
      );
      expect(page.status).toBe(200);
      for (const item of page.json.items) seen.push(item.id);
      cursor = page.json.nextCursor;
      pages += 1;
    } while (cursor);

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    expect(pages).toBe(3);
    expect([...seen].sort().reverse()).toEqual(seen);
  });

  test("cursor inválido é 400", async () => {
    const { walletId } = await createWallet();
    const response = await call(
      "GET",
      `/wallets/${walletId}/ledger?cursor=lixo`,
    );
    expect(response.status).toBe(400);
  });

  test("busca a transação por id e por provider + externalId", async () => {
    const wallet = await createWallet();
    const request = submit(wallet);
    const created = await request.send();

    const byId = await call(
      "GET",
      `/wagering/transactions/${created.json.transactionId}`,
    );
    const byExternal = await call(
      "GET",
      `/providers/provider-a/wagering/transactions/${request.body.externalTransactionId}`,
    );

    expect(byId.status).toBe(200);
    expect(byId.json.status).toBe("PROCESSED");
    expect(byExternal.json.transactionId).toBe(created.json.transactionId);
    expect(
      (await call("GET", `/wagering/transactions/${Bun.randomUUIDv7()}`))
        .status,
    ).toBe(404);
  });
});

describe("POST /wagering/transactions: mapa de status HTTP", () => {
  test("201 processada, depois 200 no replay com idempotentReplay true", async () => {
    const wallet = await createWallet("1000.00");
    const request = submit(wallet);

    const first = await request.send();
    const replay = await request.send();

    expect(first.status).toBe(201);
    expect(first.json.status).toBe("PROCESSED");
    expect(first.json.balance).toEqual({ amount: "975.00", currency: "BRL" });
    expect(first.json.idempotentReplay).toBe(false);
    expect(replay.status).toBe(200);
    expect(replay.json.idempotentReplay).toBe(true);
    expect(replay.json.transactionId).toBe(first.json.transactionId);
  });

  test("422 para rejeição de negócio, com failureCode, e replay também 422", async () => {
    const wallet = await createWallet("10.00");
    const request = submit(wallet, {
      money: { amount: "80.00", currency: "BRL" },
    });

    const first = await request.send();
    const replay = await request.send();

    expect(first.status).toBe(422);
    expect(first.json.status).toBe("REJECTED");
    expect(first.json.failureCode).toBe("INSUFFICIENT_FUNDS");
    expect(replay.status).toBe(422);
    expect(replay.json.idempotentReplay).toBe(true);
  });

  test("202 quando a referência ainda não chegou", async () => {
    const wallet = await createWallet();
    const response = await submit(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: "bet-que-nao-chegou",
    }).send();

    expect(response.status).toBe(202);
    expect(response.json.status).toBe("PENDING_REFERENCE");
  });

  test("409 para a mesma key com payload diferente", async () => {
    const wallet = await createWallet();
    const request = submit(wallet);
    await request.send();

    const conflict = await call("POST", "/wagering/transactions", {
      body: { ...request.body, money: { amount: "26.00", currency: "BRL" } },
      headers: { "idempotency-key": request.key },
    });

    expect(conflict.status).toBe(409);
    expect(conflict.json.code).toBe("IDEMPOTENCY_CONFLICT");
    expect(conflict.json.retryable).toBe(false);
  });

  test("404 para wallet inexistente", async () => {
    const response = await submit({
      playerId: Bun.randomUUIDv7(),
      walletId: Bun.randomUUIDv7(),
    }).send();
    expect(response.status).toBe(404);
    expect(response.json.code).toBe("WALLET_NOT_FOUND");
  });

  test("400 sem o header Idempotency-Key", async () => {
    const wallet = await createWallet();
    const request = submit(wallet);
    const response = await call("POST", "/wagering/transactions", {
      body: request.body,
    });
    expect(response.status).toBe(400);
    expect(response.json.code).toBe("INVALID_PAYLOAD");
  });

  test.each([
    ["OPENING não pode ser submetido", { kind: "OPENING" }],
    ["kind desconhecido", { kind: "BTE" }],
    ["valor com 3 casas", { money: { amount: "1.234", currency: "BRL" } }],
    ["valor negativo", { money: { amount: "-5.00", currency: "BRL" } }],
    ["REFUND sem referência", { kind: "REFUND" }],
    ["BET com valor zero", { money: { amount: "0.00", currency: "BRL" } }],
    ["campo obrigatório ausente", { roundId: undefined }],
  ])("400 INVALID_PAYLOAD: %s", async (_name, overrides) => {
    const wallet = await createWallet();
    const response = await submit(wallet, overrides).send();
    expect(response.status).toBe(400);
    expect(response.json.code).toBe("INVALID_PAYLOAD");
    expect(response.json.retryable).toBe(false);
  });

  test("inválidas não gravam nada", async () => {
    const wallet = await createWallet();
    await submit(wallet, { kind: "OPENING" }).send();
    await submit(wallet, {
      money: { amount: "-5.00", currency: "BRL" },
    }).send();

    const rows = await orm.em
      .getConnection()
      .execute(
        `select count(*) as n from wager_transactions where kind <> 'OPENING'`,
      );
    expect(Number((rows[0] as { n: string }).n)).toBe(0);
  });

  test("a mesma aposta 50 vezes via HTTP gera um único débito", async () => {
    const wallet = await createWallet("1000.00");
    const request = submit(wallet);

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => request.send()),
    );

    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(49);
    const final = await call("GET", `/wallets/${wallet.walletId}`);
    expect(final.json.balance.amount).toBe("975.00");
  });

  test("duas apostas de 80 com saldo 100 via HTTP: 201 e 422", async () => {
    const wallet = await createWallet("100.00");
    const money = { amount: "80.00", currency: "BRL" };

    const responses = await Promise.all([
      submit(wallet, { money }).send(),
      submit(wallet, { money }).send(),
    ]);

    expect(responses.map((r) => r.status).sort()).toEqual([201, 422]);
    const final = await call("GET", `/wallets/${wallet.walletId}`);
    expect(final.json.balance.amount).toBe("20.00");
  });
});

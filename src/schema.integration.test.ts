import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { MikroORM } from "@mikro-orm/postgresql";
import { SQL } from "bun";
import config, { DEFAULT_DATABASE_URL } from "./mikro-orm.config";
import { balanceOf, countRows, seedWallet } from "./test/seed";
import { setupTestOrm, truncateAll } from "./test/test-database";
import { SubmitWagerTransactionUseCase } from "./wagering/application/submit-wager-transaction";
import { TransactionProcessor } from "./wagering/application/transaction-processor";
import type {
  WageringStore,
  WageringUnitOfWork,
} from "./wagering/application/wagering-store";
import { MikroWageringUnitOfWork } from "./wagering/infrastructure/mikro-wagering-store";
import { CreateWalletUseCase } from "./wallets/application/create-wallet";

setDefaultTimeout(60_000);

let orm: MikroORM;

beforeAll(async () => {
  orm = await setupTestOrm();
});

beforeEach(async () => {
  await truncateAll(orm);
});

afterAll(async () => {
  await orm.close();
});

const sql = (query: string, params: unknown[] = []) =>
  orm.em.getConnection().execute(query, params);

const NOW = new Date();

const newWallet = async (balance = "100.00", currency = "BRL") => {
  const id = Bun.randomUUIDv7();
  const playerId = Bun.randomUUIDv7();
  await sql(`insert into wallets values (?, ?, ?, ?, 1, ?, ?)`, [
    id,
    playerId,
    currency,
    balance,
    NOW,
    NOW,
  ]);
  return { id, playerId };
};

interface TxOverrides {
  idempotencyKey?: string;
  externalId?: string;
  kind?: string;
  status?: string;
  amount?: string;
  failureCode?: string | null;
  referenceTransactionId?: string | null;
  walletId?: string;
  playerId?: string;
}

const newTx = async (
  wallet: { id: string; playerId: string },
  overrides: TxOverrides = {},
) => {
  const id = Bun.randomUUIDv7();
  const externalId = overrides.externalId ?? `ext-${id}`;
  await sql(
    `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, status, observed_balance, reference_transaction_id, failure_code, created_at) values (?, 'p', ?, ?, 'h', ?, ?, 'r', 'g', ?, ?, 'BRL', ?, 100, ?, ?, ?)`,
    [
      id,
      externalId,
      overrides.idempotencyKey ?? `key-${id}`,
      overrides.walletId ?? wallet.id,
      overrides.playerId ?? wallet.playerId,
      overrides.kind ?? "BET",
      overrides.amount ?? "10.00",
      overrides.status ?? "PROCESSED",
      overrides.referenceTransactionId ?? null,
      overrides.failureCode ?? null,
      NOW,
    ],
  );
  return id;
};

const newEntry = (
  walletId: string,
  transactionId: string,
  overrides: {
    direction?: string;
    amount?: string;
    before?: string;
    after?: string;
  } = {},
) =>
  sql(
    `insert into wallet_ledger_entries values (?, ?, ?, ?, ?, 'BRL', ?, ?, ?)`,
    [
      Bun.randomUUIDv7(),
      walletId,
      transactionId,
      overrides.direction ?? "DEBIT",
      overrides.amount ?? "10.00",
      overrides.before ?? "100.00",
      overrides.after ?? "90.00",
      NOW,
    ],
  );

describe("schema: wallets", () => {
  test("saldo negativo é recusado pelo banco", async () => {
    await expect(newWallet("-0.01")).rejects.toThrow(
      /wallets_balance_non_negative/,
    );
  });

  test("uma wallet por jogador e moeda", async () => {
    const wallet = await newWallet("10.00", "BRL");
    await expect(
      sql(`insert into wallets values (?, ?, 'BRL', 5, 1, ?, ?)`, [
        Bun.randomUUIDv7(),
        wallet.playerId,
        NOW,
        NOW,
      ]),
    ).rejects.toThrow(/wallets_player_id_currency_unique/);
    await expect(
      sql(`insert into wallets values (?, ?, 'USD', 5, 1, ?, ?)`, [
        Bun.randomUUIDv7(),
        wallet.playerId,
        NOW,
        NOW,
      ]),
    ).resolves.toBeDefined();
  });

  test("a coluna de saldo guarda 2 casas exatas (numeric, não float)", async () => {
    const wallet = await newWallet("0.10");
    await sql(`update wallets set balance = balance + 0.20 where id = ?`, [
      wallet.id,
    ]);
    expect(await balanceOf(orm, wallet.id)).toBe("0.30");
  });
});

describe("schema: wager_transactions", () => {
  test("idempotency_key única", async () => {
    const wallet = await newWallet();
    await newTx(wallet, { idempotencyKey: "k1" });
    await expect(newTx(wallet, { idempotencyKey: "k1" })).rejects.toThrow(
      /wager_transactions_idempotency_key_unique/,
    );
  });

  test("(provider, external_transaction_id) único", async () => {
    const wallet = await newWallet();
    await newTx(wallet, { externalId: "e1" });
    await expect(newTx(wallet, { externalId: "e1" })).rejects.toThrow(
      /provider_id_external_transaction_id_unique/,
    );
  });

  test.each([
    ["kind inválido", { kind: "BTE" }, /kind_valid/],
    ["status inválido", { status: "DONE" }, /status_valid/],
    ["valor negativo", { amount: "-1.00" }, /amount_non_negative/],
    [
      "REJECTED sem failure_code",
      { status: "REJECTED", failureCode: null },
      /failure_code_required/,
    ],
    [
      "PROCESSED com failure_code",
      { status: "PROCESSED", failureCode: "INSUFFICIENT_FUNDS" },
      /failure_code_required/,
    ],
  ])("%s é recusado", async (_name, overrides, pattern) => {
    const wallet = await newWallet();
    await expect(newTx(wallet, overrides)).rejects.toThrow(pattern);
  });

  test("chave estrangeira da wallet", async () => {
    const wallet = await newWallet();
    await expect(
      newTx(wallet, { walletId: Bun.randomUUIDv7() }),
    ).rejects.toThrow(/wager_transactions_wallet_fk/);
  });

  test("uma referência só é revertida uma vez, por qualquer reversão", async () => {
    const wallet = await newWallet();
    const bet = await newTx(wallet);
    await newTx(wallet, {
      kind: "REFUND",
      referenceTransactionId: bet,
      amount: "10.00",
    });

    await expect(
      newTx(wallet, { kind: "ROLLBACK", referenceTransactionId: bet }),
    ).rejects.toThrow(/one_reversal_per_reference/);
    await expect(
      newTx(wallet, { kind: "REFUND", referenceTransactionId: bet }),
    ).rejects.toThrow(/one_reversal_per_reference/);
  });

  test("reversões rejeitadas da mesma referência não colidem", async () => {
    const wallet = await newWallet();
    const bet = await newTx(wallet);
    for (let i = 0; i < 3; i += 1) {
      await newTx(wallet, {
        kind: "REFUND",
        referenceTransactionId: bet,
        status: "REJECTED",
        failureCode: "ALREADY_REVERSED",
      });
    }
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where status = 'REJECTED'`,
      ),
    ).toBe(3);
  });
});

describe("schema: ledger imutável e coerente", () => {
  const setup = async () => {
    const wallet = await newWallet();
    const tx = await newTx(wallet);
    await newEntry(wallet.id, tx);
    return { wallet, tx };
  };

  test("UPDATE e DELETE são bloqueados pelo trigger", async () => {
    await setup();
    await expect(
      sql(`update wallet_ledger_entries set amount = 1`),
    ).rejects.toThrow(/append-only/);
    await expect(sql(`delete from wallet_ledger_entries`)).rejects.toThrow(
      /append-only/,
    );
    expect(
      await countRows(orm, `select count(*) as n from wallet_ledger_entries`),
    ).toBe(1);
  });

  test("aritmética incoerente é recusada", async () => {
    const { wallet } = await setup();
    const other = await newTx(wallet);
    await expect(
      newEntry(wallet.id, other, { after: "95.00" }),
    ).rejects.toThrow(/balanced/);
    await expect(
      newEntry(wallet.id, other, {
        direction: "CREDIT",
        before: "100.00",
        after: "90.00",
      }),
    ).rejects.toThrow(/balanced/);
  });

  test("valor zero, saldo final negativo e direção inválida são recusados", async () => {
    const { wallet } = await setup();
    const other = await newTx(wallet);
    await expect(
      newEntry(wallet.id, other, { amount: "0.00", after: "100.00" }),
    ).rejects.toThrow(/amount_positive/);
    await expect(
      newEntry(wallet.id, other, { before: "5.00", after: "-5.00" }),
    ).rejects.toThrow(/balance_after_non_negative/);
    await expect(
      newEntry(wallet.id, other, { direction: "SIDEWAYS" }),
    ).rejects.toThrow(/direction_valid|balanced/);
  });

  test("no máximo um lançamento por transação e wallet", async () => {
    const { wallet, tx } = await setup();
    await expect(newEntry(wallet.id, tx)).rejects.toThrow(
      /wallet_id_transaction_id_unique/,
    );
  });

  test("lançamento sem transação existente é recusado (chave estrangeira)", async () => {
    const wallet = await newWallet();
    await expect(newEntry(wallet.id, Bun.randomUUIDv7())).rejects.toThrow(
      /ledger_entries_transaction_fk/,
    );
  });
});

describe("schema: inbox e outbox", () => {
  test("inbox deduplica por (consumer_name, message_id)", async () => {
    const insert = () =>
      sql(
        `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at) values ('c', 'm1', 'h', ?)`,
        [NOW],
      );
    await insert();
    await expect(insert()).rejects.toThrow(/inbox_messages_pkey/);
    await expect(
      sql(
        `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at) values ('outro', 'm1', 'h', ?)`,
        [NOW],
      ),
    ).resolves.toBeDefined();
  });

  test("outbox não aceita tentativas negativas", async () => {
    await expect(
      sql(
        `insert into outbox_messages (id, aggregate_id, event_type, payload, occurred_at, attempts) values (?, ?, 'X', '{}'::jsonb, ?, -1)`,
        [Bun.randomUUIDv7(), Bun.randomUUIDv7(), NOW],
      ),
    ).rejects.toThrow(/attempts_non_negative/);
  });
});

describe("migrations versionadas e reversíveis", () => {
  const SCRATCH = "wagering_migration_check";
  const adminUrl = () => {
    const url = new URL(
      process.env.TEST_ADMIN_DATABASE_URL ?? DEFAULT_DATABASE_URL,
    );
    url.pathname = "/postgres";
    return url;
  };

  test("up, down de tudo, up de novo", async () => {
    const admin = new SQL(adminUrl().toString());
    await admin.unsafe(`drop database if exists ${SCRATCH} with (force)`);
    await admin.unsafe(`create database ${SCRATCH}`);

    const url = adminUrl();
    url.pathname = `/${SCRATCH}`;
    const scratch = await MikroORM.init({
      ...config,
      clientUrl: url.toString(),
      debug: false,
    });

    const appTables = async () => {
      const rows = (await scratch.em.execute(
        `select table_name from information_schema.tables where table_schema = 'public' and table_name not like 'mikro_orm%' order by table_name`,
      )) as unknown as { table_name: string }[];
      return rows.map((r) => r.table_name);
    };

    try {
      await scratch.migrator.up();
      expect(await appTables()).toEqual([
        "inbox_messages",
        "outbox_messages",
        "wager_transactions",
        "wallet_ledger_entries",
        "wallets",
      ]);

      const applied = await scratch.migrator.getExecuted();
      expect(applied.length).toBeGreaterThanOrEqual(4);

      await scratch.migrator.down({ to: 0 });
      expect(await appTables()).toEqual([]);
      const triggers = (await scratch.em.execute(
        `select proname from pg_proc where proname = 'forbid_ledger_mutation'`,
      )) as unknown as unknown[];
      expect(triggers).toHaveLength(0);

      await scratch.migrator.up();
      expect(await appTables()).toHaveLength(5);
      expect(await scratch.migrator.getPending()).toHaveLength(0);
    } finally {
      await scratch.close();
      await admin.unsafe(`drop database if exists ${SCRATCH} with (force)`);
      await admin.close();
    }
  });
});

describe("atomicidade: wallet, ledger, inbox e outbox na mesma transação", () => {
  const failingAt = (method: keyof WageringStore): WageringUnitOfWork => {
    const real = new MikroWageringUnitOfWork(orm.em);
    return {
      run: (work) =>
        real.run((store) =>
          work(
            Object.assign(Object.create(store), {
              [method]: async () => {
                throw new Error(`falha simulada em ${String(method)}`);
              },
            }),
          ),
        ),
    };
  };

  const ids = { next: () => Bun.randomUUIDv7() };

  const submitWith = (uow: WageringUnitOfWork) =>
    new SubmitWagerTransactionUseCase(
      uow,
      new TransactionProcessor(ids),
      { now: () => new Date() },
      ids,
    );

  test.each([
    "insertTransaction",
    "insertLedgerEntry",
    "updateWallet",
    "enqueueOutbox",
    "markInboxProcessed",
  ] as const)("falha em %s desfaz tudo", async (method) => {
    const wallet = await seedWallet(orm, "100.00");
    const useCase = submitWith(failingAt(method));

    await expect(
      useCase.execute(
        {
          idempotencyKey: "provider-a:atomic",
          providerId: "provider-a",
          externalTransactionId: "atomic",
          playerId: wallet.playerId,
          walletId: wallet.walletId,
          roundId: "r",
          gameId: "g",
          kind: "BET",
          money: { amount: "40.00", currency: "BRL" },
          correlationId: "c",
        },
        {
          consumerName: "consumer",
          messageId: "msg-atomic",
          payloadHash: "hash",
        },
      ),
    ).rejects.toThrow(`falha simulada em ${method}`);

    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where kind = 'BET'`,
      ),
    ).toBe(0);
    expect(
      await countRows(
        orm,
        `select count(*) as n from wallet_ledger_entries where direction = 'DEBIT'`,
      ),
    ).toBe(0);
    expect(
      await countRows(orm, `select count(*) as n from inbox_messages`),
    ).toBe(0);
    expect(
      await countRows(orm, `select count(*) as n from outbox_messages`),
    ).toBe(0);
  });

  test("sem falha, tudo é confirmado junto", async () => {
    const wallet = await seedWallet(orm, "100.00");
    await submitWith(new MikroWageringUnitOfWork(orm.em)).execute(
      {
        idempotencyKey: "provider-a:ok",
        providerId: "provider-a",
        externalTransactionId: "ok",
        playerId: wallet.playerId,
        walletId: wallet.walletId,
        roundId: "r",
        gameId: "g",
        kind: "BET",
        money: { amount: "40.00", currency: "BRL" },
        correlationId: "c",
      },
      { consumerName: "consumer", messageId: "msg-ok", payloadHash: "hash" },
    );

    expect(await balanceOf(orm, wallet.walletId)).toBe("60.00");
    expect(
      await countRows(
        orm,
        `select count(*) as n from inbox_messages where processed_at is not null`,
      ),
    ).toBe(1);
    expect(
      await countRows(orm, `select count(*) as n from outbox_messages`),
    ).toBe(2);
  });

  test("criar wallet também é atômico: sem outbox, nada é gravado", async () => {
    const useCase = new CreateWalletUseCase(
      failingAt("enqueueOutbox"),
      { now: () => new Date() },
      ids,
    );

    await expect(
      useCase.execute({
        playerId: Bun.randomUUIDv7(),
        initialBalance: { amount: "500.00", currency: "BRL" },
        correlationId: "c",
      }),
    ).rejects.toThrow("falha simulada");

    expect(await countRows(orm, `select count(*) as n from wallets`)).toBe(0);
    expect(
      await countRows(orm, `select count(*) as n from wager_transactions`),
    ).toBe(0);
    expect(
      await countRows(orm, `select count(*) as n from wallet_ledger_entries`),
    ).toBe(0);
  });
});

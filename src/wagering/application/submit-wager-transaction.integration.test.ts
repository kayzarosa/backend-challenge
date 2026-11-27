import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { MikroORM } from "@mikro-orm/postgresql";
import { setupTestOrm, truncateAll } from "../../test/test-database";
import { FailureCode } from "../domain/failure-code";
import { WagerTransactionStatus } from "../domain/wager-transaction-status";
import { MikroWageringUnitOfWork } from "../infrastructure/mikro-wagering-store";
import { IdempotencyConflictError } from "./errors";
import {
  type SubmitWagerTransactionInput,
  SubmitWagerTransactionUseCase,
} from "./submit-wager-transaction";
import { TransactionProcessor } from "./transaction-processor";

let orm: MikroORM;
let useCase: SubmitWagerTransactionUseCase;

const ids = { next: () => Bun.randomUUIDv7() };
const clock = { now: () => new Date() };

beforeAll(async () => {
  orm = await setupTestOrm();
  useCase = new SubmitWagerTransactionUseCase(
    new MikroWageringUnitOfWork(orm.em),
    new TransactionProcessor(ids),
    clock,
    ids,
  );
});

beforeEach(async () => {
  await truncateAll(orm);
});

afterAll(async () => {
  await orm.close();
});

const seedWallet = async (balance = "100.00") => {
  const walletId = Bun.randomUUIDv7();
  const playerId = Bun.randomUUIDv7();
  const txId = Bun.randomUUIDv7();
  const now = new Date();
  const db = orm.em.getConnection();
  await db.execute(`insert into wallets values (?, ?, 'BRL', ?, 1, ?, ?)`, [
    walletId,
    playerId,
    balance,
    now,
    now,
  ]);
  if (balance === "0.00") return { walletId, playerId };
  await db.execute(
    `insert into wager_transactions (id, provider_id, external_transaction_id, idempotency_key, payload_hash, wallet_id, player_id, round_id, game_id, kind, amount, currency, status, observed_balance, created_at, processed_at) values (?, 'internal', ?, ?, 'h', ?, ?, 'opening', 'opening', 'OPENING', ?, 'BRL', 'PROCESSED', ?, ?, ?)`,
    [
      txId,
      `opening:${walletId}`,
      `opening:${walletId}`,
      walletId,
      playerId,
      balance,
      balance,
      now,
      now,
    ],
  );
  await db.execute(
    `insert into wallet_ledger_entries values (?, ?, ?, 'CREDIT', ?, 'BRL', 0, ?, ?)`,
    [Bun.randomUUIDv7(), walletId, txId, balance, balance, now],
  );
  return { walletId, playerId };
};

let counter = 0;
const input = (
  wallet: { walletId: string; playerId: string },
  overrides: Partial<SubmitWagerTransactionInput> = {},
): SubmitWagerTransactionInput => {
  counter += 1;
  const externalTransactionId = `ext-${counter}-${Bun.randomUUIDv7()}`;
  return {
    idempotencyKey: `provider-a:${externalTransactionId}`,
    providerId: "provider-a",
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.walletId,
    roundId: "round-1",
    gameId: "game-1",
    kind: "BET",
    money: { amount: "80.00", currency: "BRL" },
    correlationId: "corr-1",
    ...overrides,
  };
};

const withKey = (
  base: SubmitWagerTransactionInput,
  overrides: Partial<SubmitWagerTransactionInput>,
) => {
  const merged = { ...base, ...overrides };
  const externalTransactionId =
    overrides.externalTransactionId ?? base.externalTransactionId;
  return {
    ...merged,
    idempotencyKey:
      overrides.idempotencyKey ?? `provider-a:${externalTransactionId}`,
  };
};

const balanceOf = async (walletId: string) => {
  const rows = await orm.em
    .getConnection()
    .execute(`select balance from wallets where id = ?`, [walletId]);
  return (rows[0] as { balance: string }).balance;
};

const ledgerBalanceOf = async (walletId: string) => {
  const rows = await orm.em
    .getConnection()
    .execute(
      `select coalesce(sum(case when direction = 'CREDIT' then amount else -amount end), 0) as total from wallet_ledger_entries where wallet_id = ?`,
      [walletId],
    );
  return Number((rows[0] as { total: string }).total).toFixed(2);
};

const expectLedgerMatchesBalance = async (walletId: string) => {
  expect(await balanceOf(walletId)).toBe(await ledgerBalanceOf(walletId));
};

const count = async (sql: string, params: unknown[] = []) => {
  const rows = await orm.em.getConnection().execute(sql, params);
  return Number((rows[0] as { n: string }).n);
};

describe("cenário obrigatório: duas apostas de 80 com saldo 100", () => {
  test("uma processa, outra é rejeitada, saldo 20, um débito", async () => {
    const wallet = await seedWallet("100.00");

    const results = await Promise.all([
      useCase.execute(input(wallet)),
      useCase.execute(input(wallet)),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([
      WagerTransactionStatus.Processed,
      WagerTransactionStatus.Rejected,
    ]);
    const rejected = results.find(
      (r) => r.status === WagerTransactionStatus.Rejected,
    );
    expect(rejected?.failureCode).toBe(FailureCode.InsufficientFunds);

    expect(await balanceOf(wallet.walletId)).toBe("20.00");
    expect(
      await count(
        `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`,
        [wallet.walletId],
      ),
    ).toBe(1);
    await expectLedgerMatchesBalance(wallet.walletId);
  });

  test("20 apostas de 80 disputando 100: exatamente uma passa", async () => {
    const wallet = await seedWallet("100.00");

    const results = await Promise.all(
      Array.from({ length: 20 }, () => useCase.execute(input(wallet))),
    );

    expect(
      results.filter((r) => r.status === WagerTransactionStatus.Processed),
    ).toHaveLength(1);
    expect(await balanceOf(wallet.walletId)).toBe("20.00");
    await expectLedgerMatchesBalance(wallet.walletId);
  });
});

describe("idempotência", () => {
  test("a mesma aposta 50 vezes em paralelo gera um único débito", async () => {
    const wallet = await seedWallet("1000.00");
    const request = input(wallet, {
      money: { amount: "25.00", currency: "BRL" },
    });

    const results = await Promise.all(
      Array.from({ length: 50 }, () => useCase.execute({ ...request })),
    );

    expect(new Set(results.map((r) => r.transactionId)).size).toBe(1);
    expect(results.filter((r) => !r.idempotentReplay)).toHaveLength(1);
    expect(results.filter((r) => r.idempotentReplay)).toHaveLength(49);
    expect(
      results.every((r) => r.status === WagerTransactionStatus.Processed),
    ).toBe(true);
    expect(await balanceOf(wallet.walletId)).toBe("975.00");
    expect(
      await count(
        `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'DEBIT'`,
        [wallet.walletId],
      ),
    ).toBe(1);
    await expectLedgerMatchesBalance(wallet.walletId);
  });

  test("replay devolve o saldo observado na época, não o atual", async () => {
    const wallet = await seedWallet("100.00");
    const first = input(wallet, {
      money: { amount: "10.00", currency: "BRL" },
    });

    const original = await useCase.execute(first);
    await useCase.execute(
      input(wallet, { money: { amount: "50.00", currency: "BRL" } }),
    );
    const replay = await useCase.execute(first);

    expect(original.balance.amount).toBe("90.00");
    expect(replay.balance.amount).toBe("90.00");
    expect(replay.idempotentReplay).toBe(true);
    expect(await balanceOf(wallet.walletId)).toBe("40.00");
  });

  test("replay de rejeitada devolve a mesma rejeição", async () => {
    const wallet = await seedWallet("10.00");
    const request = input(wallet);

    const first = await useCase.execute(request);
    const replay = await useCase.execute(request);

    expect(first.status).toBe(WagerTransactionStatus.Rejected);
    expect(replay.status).toBe(WagerTransactionStatus.Rejected);
    expect(replay.failureCode).toBe(FailureCode.InsufficientFunds);
    expect(replay.idempotentReplay).toBe(true);
  });

  test("mesma key com payload diferente é conflito", async () => {
    const wallet = await seedWallet("1000.00");
    const request = input(wallet, {
      money: { amount: "10.00", currency: "BRL" },
    });
    await useCase.execute(request);

    await expect(
      useCase.execute({
        ...request,
        money: { amount: "11.00", currency: "BRL" },
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(await balanceOf(wallet.walletId)).toBe("990.00");
  });

  test("conflito também em paralelo (payloads diferentes, mesma key)", async () => {
    const wallet = await seedWallet("1000.00");
    const base = input(wallet, { money: { amount: "10.00", currency: "BRL" } });

    const results = await Promise.allSettled([
      useCase.execute(base),
      useCase.execute({ ...base, money: { amount: "20.00", currency: "BRL" } }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(
      await count(
        `select count(*) as n from wager_transactions where provider_id = 'provider-a'`,
      ),
    ).toBe(1);
  });
});

describe("wallets distintas em paralelo", () => {
  test("30 wallets processam sem interferência", async () => {
    const wallets = await Promise.all(
      Array.from({ length: 30 }, () => seedWallet("100.00")),
    );

    const results = await Promise.all(
      wallets.map((w) => useCase.execute(input(w))),
    );

    expect(
      results.every((r) => r.status === WagerTransactionStatus.Processed),
    ).toBe(true);
    for (const w of wallets) {
      expect(await balanceOf(w.walletId)).toBe("20.00");
      await expectLedgerMatchesBalance(w.walletId);
    }
  });
});

describe("regras de negócio", () => {
  test("WIN credita e LOSS não mexe no saldo nem gera lançamento", async () => {
    const wallet = await seedWallet("100.00");
    const win = await useCase.execute(
      input(wallet, {
        kind: "WIN",
        money: { amount: "50.00", currency: "BRL" },
      }),
    );
    const loss = await useCase.execute(
      input(wallet, {
        kind: "LOSS",
        money: { amount: "30.00", currency: "BRL" },
      }),
    );

    expect(win.balance.amount).toBe("150.00");
    expect(loss.status).toBe(WagerTransactionStatus.Processed);
    expect(loss.balance.amount).toBe("150.00");
    expect(
      await count(
        `select count(*) as n from wallet_ledger_entries where wallet_id = ?`,
        [wallet.walletId],
      ),
    ).toBe(2);
    await expectLedgerMatchesBalance(wallet.walletId);
  });

  test("REFUND de BET processada credita uma única vez", async () => {
    const wallet = await seedWallet("100.00");
    const bet = input(wallet);
    await useCase.execute(bet);

    const refund = withKey(input(wallet), {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const first = await useCase.execute(refund);
    const second = await useCase.execute(
      withKey(input(wallet), {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(first.status).toBe(WagerTransactionStatus.Processed);
    expect(first.balance.amount).toBe("100.00");
    expect(second.status).toBe(WagerTransactionStatus.Rejected);
    expect(second.failureCode).toBe(FailureCode.AlreadyReversed);
    expect(await balanceOf(wallet.walletId)).toBe("100.00");
    await expectLedgerMatchesBalance(wallet.walletId);
  });

  test("ROLLBACK depois de REFUND da mesma BET também é recusado", async () => {
    const wallet = await seedWallet("100.00");
    const bet = input(wallet);
    await useCase.execute(bet);
    await useCase.execute(
      withKey(input(wallet), {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    const rollback = await useCase.execute(
      withKey(input(wallet), {
        kind: "ROLLBACK",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(rollback.status).toBe(WagerTransactionStatus.Rejected);
    expect(rollback.failureCode).toBe(FailureCode.AlreadyReversed);
    expect(await balanceOf(wallet.walletId)).toBe("100.00");
  });

  test("REFUND com valor diferente da BET é rejeitado", async () => {
    const wallet = await seedWallet("100.00");
    const bet = input(wallet);
    await useCase.execute(bet);

    const refund = await useCase.execute(
      withKey(input(wallet), {
        kind: "REFUND",
        money: { amount: "10.00", currency: "BRL" },
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );

    expect(refund.failureCode).toBe(FailureCode.AmountMismatch);
    expect(await balanceOf(wallet.walletId)).toBe("20.00");
  });

  test("REFUND concorrente da mesma BET: só um credita", async () => {
    const wallet = await seedWallet("100.00");
    const bet = input(wallet);
    await useCase.execute(bet);

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        useCase.execute(
          withKey(input(wallet), {
            kind: "REFUND",
            referenceExternalTransactionId: bet.externalTransactionId,
          }),
        ),
      ),
    );

    expect(
      results.filter((r) => r.status === WagerTransactionStatus.Processed),
    ).toHaveLength(1);
    expect(await balanceOf(wallet.walletId)).toBe("100.00");
    await expectLedgerMatchesBalance(wallet.walletId);
  });

  test("ROLLBACK de WIN que deixaria saldo negativo tem código próprio", async () => {
    const wallet = await seedWallet("0.00");
    const win = input(wallet, {
      kind: "WIN",
      money: { amount: "100.00", currency: "BRL" },
    });
    await useCase.execute(win);
    await useCase.execute(
      input(wallet, { money: { amount: "90.00", currency: "BRL" } }),
    );

    const rollback = await useCase.execute(
      withKey(input(wallet), {
        kind: "ROLLBACK",
        money: { amount: "100.00", currency: "BRL" },
        referenceExternalTransactionId: win.externalTransactionId,
      }),
    );

    expect(rollback.status).toBe(WagerTransactionStatus.Rejected);
    expect(rollback.failureCode).toBe(FailureCode.ReversalWouldGoNegative);
    expect(await balanceOf(wallet.walletId)).toBe("10.00");
  });

  test("REFUND antes da BET fica PENDING_REFERENCE sem mexer no saldo", async () => {
    const wallet = await seedWallet("100.00");

    const refund = await useCase.execute(
      input(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: "bet-que-ainda-nao-chegou",
      }),
    );

    expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
    expect(await balanceOf(wallet.walletId)).toBe("100.00");
    expect(
      await count(
        `select count(*) as n from outbox_messages where event_type = 'WagerTransactionPendingReference'`,
      ),
    ).toBe(1);
  });

  test("jogador diferente do dono da wallet é rejeitado", async () => {
    const wallet = await seedWallet("100.00");
    const result = await useCase.execute(
      input(wallet, { playerId: Bun.randomUUIDv7() }),
    );
    expect(result.failureCode).toBe(FailureCode.PlayerWalletMismatch);
    expect(await balanceOf(wallet.walletId)).toBe("100.00");
  });

  test("moeda diferente da wallet é rejeitada", async () => {
    const wallet = await seedWallet("100.00");
    const result = await useCase.execute(
      input(wallet, { money: { amount: "10.00", currency: "USD" } }),
    );
    expect(result.failureCode).toBe(FailureCode.CurrencyMismatch);
  });
});

describe("outbox transacional", () => {
  test("processada grava Processed + BalanceChanged na mesma transação", async () => {
    const wallet = await seedWallet("100.00");
    await useCase.execute(input(wallet));

    const types = (
      (await orm.em
        .getConnection()
        .execute(
          `select event_type from outbox_messages order by event_type`,
        )) as {
        event_type: string;
      }[]
    ).map((r) => r.event_type);

    expect(types).toEqual([
      "WagerTransactionProcessed",
      "WalletBalanceChanged",
    ]);
  });

  test("rejeitada grava só Rejected, sem BalanceChanged", async () => {
    const wallet = await seedWallet("10.00");
    await useCase.execute(input(wallet));

    const types = (
      (await orm.em
        .getConnection()
        .execute(`select event_type from outbox_messages`)) as {
        event_type: string;
      }[]
    ).map((r) => r.event_type);

    expect(types).toEqual(["WagerTransactionRejected"]);
  });

  test("replay não duplica eventos", async () => {
    const wallet = await seedWallet("100.00");
    const request = input(wallet);
    await useCase.execute(request);
    await useCase.execute(request);

    expect(await count(`select count(*) as n from outbox_messages`)).toBe(2);
  });
});

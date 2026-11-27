import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import type { MikroORM } from "@mikro-orm/postgresql";
import { PollingWorker } from "../../shared/application/polling-worker";
import {
  balanceOf,
  countRows,
  ledgerBalanceOf,
  type SeededWallet,
  seedWallet,
  until,
} from "../../test/seed";
import { setupTestOrm, truncateAll } from "../../test/test-database";
import { FailureCode } from "../domain/failure-code";
import { WagerTransactionStatus } from "../domain/wager-transaction-status";
import { MikroWageringUnitOfWork } from "../infrastructure/mikro-wagering-store";
import { ReferenceRetryPolicy } from "./reference-retry-policy";
import { ReprocessPendingReferencesUseCase } from "./reprocess-pending-references";
import {
  type SubmitWagerTransactionInput,
  SubmitWagerTransactionUseCase,
} from "./submit-wager-transaction";
import { TransactionProcessor } from "./transaction-processor";

setDefaultTimeout(30_000);

let orm: MikroORM;
let submit: SubmitWagerTransactionUseCase;
let reprocess: ReprocessPendingReferencesUseCase;
let offsetMs = 0;

const ids = { next: () => Bun.randomUUIDv7() };
const clock = { now: () => new Date(Date.now() + offsetMs) };
const advance = (ms: number) => {
  offsetMs += ms;
};

beforeAll(async () => {
  orm = await setupTestOrm();
  const uow = new MikroWageringUnitOfWork(orm.em);
  const processor = new TransactionProcessor(ids);
  submit = new SubmitWagerTransactionUseCase(uow, processor, clock, ids);
  reprocess = new ReprocessPendingReferencesUseCase(
    uow,
    processor,
    new ReferenceRetryPolicy(3, 1, 4),
    clock,
    ids,
  );
});

beforeEach(async () => {
  await truncateAll(orm);
  offsetMs = 0;
});

afterAll(async () => {
  await orm.close();
});

let counter = 0;
const input = (
  wallet: SeededWallet,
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
    money: { amount: "25.00", currency: "BRL" },
    correlationId: "corr",
    ...overrides,
  };
};

const outboxCount = (eventType: string) =>
  countRows(
    orm,
    `select count(*) as n from outbox_messages where event_type = ?`,
    [eventType],
  );

const txRow = async (transactionId: string) => {
  const rows = (await orm.em
    .getConnection()
    .execute(
      `select status, failure_code, reference_attempts, next_reference_attempt_at is not null as scheduled from wager_transactions where id = ?`,
      [transactionId],
    )) as {
    status: string;
    failure_code: string | null;
    reference_attempts: number;
    scheduled: boolean;
  }[];
  return rows[0];
};

describe("referência chega depois", () => {
  test("REFUND antes da BET: fica pendente, e é aplicado quando a BET chega", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });

    const pending = await submit.execute(refund);
    expect(pending.status).toBe(WagerTransactionStatus.PendingReference);

    const first = await reprocess.runOnce();
    expect(first.stillPending).toBe(1);
    expect((await txRow(pending.transactionId))?.reference_attempts).toBe(1);

    await submit.execute(bet);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");

    advance(5_000);
    const second = await reprocess.runOnce();
    expect(second.processed).toBe(1);

    expect((await txRow(pending.transactionId))?.status).toBe("PROCESSED");
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("100.00");

    const replay = await submit.execute(refund);
    expect(replay.status).toBe(WagerTransactionStatus.Processed);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.balance.amount).toBe("100.00");
  });

  test("ROLLBACK antes do WIN inverte a direção da referência quando o WIN chega", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const win = input(wallet, {
      kind: "WIN",
      money: { amount: "50.00", currency: "BRL" },
    });
    const rollback = input(wallet, {
      kind: "ROLLBACK",
      money: { amount: "50.00", currency: "BRL" },
      referenceExternalTransactionId: win.externalTransactionId,
    });

    const pending = await submit.execute(rollback);
    expect(pending.status).toBe(WagerTransactionStatus.PendingReference);
    await submit.execute(win);
    expect(await balanceOf(orm, wallet.walletId)).toBe("150.00");

    await reprocess.runOnce();

    expect((await txRow(pending.transactionId))?.status).toBe("PROCESSED");
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("100.00");
  });

  test("o evento PendingReference sai uma vez só, mesmo com vários retries", async () => {
    const wallet = await seedWallet(orm, "100.00");
    await submit.execute(
      input(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: "nunca-chega",
      }),
    );

    await reprocess.runOnce();
    advance(5_000);
    await reprocess.runOnce();

    expect(await outboxCount("WagerTransactionPendingReference")).toBe(1);
  });

  test("aplicada na reprocessagem, gera Processed + BalanceChanged", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    await submit.execute(refund);
    await submit.execute(bet);
    const before = await outboxCount("WalletBalanceChanged");

    await reprocess.runOnce();

    expect(await outboxCount("WalletBalanceChanged")).toBe(before + 1);
    expect(await outboxCount("WagerTransactionProcessed")).toBe(2);
  });
});

describe("backoff e limite de tentativas", () => {
  test("antes da hora o worker não mexe na transação", async () => {
    const wallet = await seedWallet(orm, "100.00");
    await submit.execute(
      input(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: "nunca-chega",
      }),
    );

    await reprocess.runOnce();
    const early = await reprocess.runOnce();

    expect(early.checked).toBe(0);
  });

  test("referência que nunca chega: REJECTED REFERENCE_NOT_FOUND com evento", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: "nunca-chega",
    });
    const pending = await submit.execute(refund);

    const reports = [];
    for (let i = 0; i < 4; i += 1) {
      reports.push(await reprocess.runOnce());
      advance(10_000);
    }

    expect(reports.map((r) => r.stillPending)).toEqual([1, 1, 0, 0]);
    expect(reports[2]?.expired).toBe(1);

    const row = await txRow(pending.transactionId);
    expect(row?.status).toBe("REJECTED");
    expect(row?.failure_code).toBe(FailureCode.ReferenceNotFound);
    expect(await outboxCount("WagerTransactionRejected")).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");

    const replay = await submit.execute(refund);
    expect(replay.transactionId).toBe(pending.transactionId);
    expect(replay.status).toBe(WagerTransactionStatus.Rejected);
    expect(replay.failureCode).toBe(FailureCode.ReferenceNotFound);
    expect(replay.idempotentReplay).toBe(true);
  });

  test("o backoff cresce a cada tentativa", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const pending = await submit.execute(
      input(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: "nunca-chega",
      }),
    );

    const delays: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      await reprocess.runOnce();
      const rows = (await orm.em
        .getConnection()
        .execute(
          `select extract(epoch from next_reference_attempt_at) * 1000 as at from wager_transactions where id = ?`,
          [pending.transactionId],
        )) as { at: string }[];
      const next = Number(rows[0]?.at);
      delays.push(Math.round((next - clock.now().getTime()) / 100) * 100);
      advance(next - clock.now().getTime() + 1);
    }

    expect(delays[1] ?? 0).toBeGreaterThan(delays[0] ?? 0);
  });
});

describe("referência existe mas não serve", () => {
  test("valor diferente da BET vira REJECTED AMOUNT_MISMATCH", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      money: { amount: "10.00", currency: "BRL" },
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const pending = await submit.execute(refund);
    await submit.execute(bet);

    await reprocess.runOnce();

    const row = await txRow(pending.transactionId);
    expect(row?.status).toBe("REJECTED");
    expect(row?.failure_code).toBe(FailureCode.AmountMismatch);
    expect(await balanceOf(orm, wallet.walletId)).toBe("75.00");
  });

  test("BET que foi rejeitada não pode ser estornada: REFERENCE_NOT_PROCESSED", async () => {
    const wallet = await seedWallet(orm, "10.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const pending = await submit.execute(refund);
    const rejectedBet = await submit.execute(bet);
    expect(rejectedBet.status).toBe(WagerTransactionStatus.Rejected);

    await reprocess.runOnce();

    const row = await txRow(pending.transactionId);
    expect(row?.status).toBe("REJECTED");
    expect(row?.failure_code).toBe(FailureCode.ReferenceNotProcessed);
    expect(await balanceOf(orm, wallet.walletId)).toBe("10.00");
  });
});

describe("concorrência", () => {
  test("dois workers sobre a mesma pendência aplicam o estorno uma vez", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    await submit.execute(refund);
    await submit.execute(bet);

    const [a, b] = await Promise.all([
      reprocess.runOnce(),
      reprocess.runOnce(),
    ]);

    expect(a.processed + b.processed).toBe(1);
    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(await ledgerBalanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(
      await countRows(
        orm,
        `select count(*) as n from wallet_ledger_entries where wallet_id = ? and direction = 'CREDIT'`,
        [wallet.walletId],
      ),
    ).toBe(2);
  });

  test("REFUND e ROLLBACK pendentes da mesma BET: só um é aplicado", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    await submit.execute(
      input(wallet, {
        kind: "REFUND",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );
    await submit.execute(
      input(wallet, {
        kind: "ROLLBACK",
        referenceExternalTransactionId: bet.externalTransactionId,
      }),
    );
    await submit.execute(bet);

    await Promise.all([reprocess.runOnce(), reprocess.runOnce()]);

    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where status = 'PROCESSED' and kind in ('REFUND','ROLLBACK')`,
      ),
    ).toBe(1);
    expect(
      await countRows(
        orm,
        `select count(*) as n from wager_transactions where status = 'REJECTED' and failure_code = 'ALREADY_REVERSED'`,
      ),
    ).toBe(1);
  });
});

describe("worker em loop", () => {
  test("aplica sozinho quando a referência aparece", async () => {
    const wallet = await seedWallet(orm, "100.00");
    const bet = input(wallet);
    const refund = input(wallet, {
      kind: "REFUND",
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const pending = await submit.execute(refund);

    const worker = new PollingWorker(
      async () => (await reprocess.runOnce()).checked > 0,
      50,
      { error: () => undefined },
    );
    worker.start();
    await submit.execute(bet);
    advance(2_000);

    await until(
      async () => (await txRow(pending.transactionId))?.status === "PROCESSED",
    );
    await worker.stop();

    expect(await balanceOf(orm, wallet.walletId)).toBe("100.00");
  });
});

import type { MikroORM } from "@mikro-orm/postgresql";

export interface SeededWallet {
  walletId: string;
  playerId: string;
}

export const seedWallet = async (
  orm: MikroORM,
  balance = "100.00",
): Promise<SeededWallet> => {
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

export const balanceOf = async (
  orm: MikroORM,
  walletId: string,
): Promise<string> => {
  const rows = await orm.em
    .getConnection()
    .execute(`select balance from wallets where id = ?`, [walletId]);
  return (rows[0] as { balance: string }).balance;
};

export const ledgerBalanceOf = async (
  orm: MikroORM,
  walletId: string,
): Promise<string> => {
  const rows = await orm.em
    .getConnection()
    .execute(
      `select coalesce(sum(case when direction = 'CREDIT' then amount else -amount end), 0) as total from wallet_ledger_entries where wallet_id = ?`,
      [walletId],
    );
  return Number((rows[0] as { total: string }).total).toFixed(2);
};

export const countRows = async (
  orm: MikroORM,
  sql: string,
  params: unknown[] = [],
): Promise<number> => {
  const rows = await orm.em.getConnection().execute(sql, params);
  return Number((rows[0] as { n: string }).n);
};

export const until = async (
  condition: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
};

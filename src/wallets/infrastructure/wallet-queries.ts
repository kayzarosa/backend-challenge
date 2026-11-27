import type { EntityManager } from "@mikro-orm/postgresql";
import type { MoneyProps } from "../../shared/domain/money";

export interface WalletView {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export interface LedgerEntryView {
  id: string;
  transactionId: string;
  direction: string;
  money: MoneyProps;
  balanceBefore: MoneyProps;
  balanceAfter: MoneyProps;
  createdAt: string;
}

export interface LedgerPage {
  items: LedgerEntryView[];
  nextCursor: string | null;
}

interface WalletDbRow {
  id: string;
  player_id: string;
  currency: string;
  balance: string;
  version: number;
}

interface LedgerDbRow {
  id: string;
  transaction_id: string;
  direction: string;
  amount: string;
  currency: string;
  balance_before: string;
  balance_after: string;
  created_at: string;
}

export class InvalidCursorError extends Error {}

const encodeCursor = (id: string) => Buffer.from(id).toString("base64url");

const decodeCursor = (cursor: string): string => {
  const id = Buffer.from(cursor, "base64url").toString();
  if (!/^[0-9a-f-]{36}$/.test(id))
    throw new InvalidCursorError("Invalid cursor");
  return id;
};

export class WalletQueries {
  constructor(private readonly em: EntityManager) {}

  async findWallet(walletId: string): Promise<WalletView | undefined> {
    const rows = await this.em
      .getConnection()
      .execute<WalletDbRow[]>(
        `select id, player_id, currency, balance, version from wallets where id = ?`,
        [walletId],
      );
    const row = rows[0];
    if (!row) return undefined;
    return {
      id: row.id,
      playerId: row.player_id,
      balance: { amount: row.balance, currency: row.currency },
      version: row.version,
    };
  }

  async listLedger(
    walletId: string,
    cursor: string | undefined,
    limit: number,
  ): Promise<LedgerPage> {
    const after = cursor ? decodeCursor(cursor) : undefined;
    const rows = await this.em.getConnection().execute<LedgerDbRow[]>(
      `select id, transaction_id, direction, amount, currency, balance_before, balance_after,
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as created_at
       from wallet_ledger_entries
       where wallet_id = ? ${after ? "and id < ?" : ""}
       order by id desc
       limit ?`,
      after ? [walletId, after, limit + 1] : [walletId, limit + 1],
    );

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({
        id: row.id,
        transactionId: row.transaction_id,
        direction: row.direction,
        money: { amount: row.amount, currency: row.currency },
        balanceBefore: { amount: row.balance_before, currency: row.currency },
        balanceAfter: { amount: row.balance_after, currency: row.currency },
        createdAt: row.created_at,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.id) : null,
    };
  }
}

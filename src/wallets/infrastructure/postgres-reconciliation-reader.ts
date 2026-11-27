import type { EntityManager } from "@mikro-orm/postgresql";
import type {
  ReconciliationReader,
  ReconciliationSnapshot,
} from "../application/reconcile-wallet";

interface SnapshotRow {
  id: string;
  currency: string;
  balance: string;
  credits: string;
  debits: string;
  entries: string;
}

export class PostgresReconciliationReader implements ReconciliationReader {
  constructor(private readonly em: EntityManager) {}

  async snapshot(
    walletId: string,
  ): Promise<ReconciliationSnapshot | undefined> {
    const rows = (await this.em.execute(
      `select w.id, w.currency, w.balance,
              coalesce(sum(l.amount) filter (where l.direction = 'CREDIT'), 0) as credits,
              coalesce(sum(l.amount) filter (where l.direction = 'DEBIT'), 0) as debits,
              count(l.id) as entries
       from wallets w
       left join wallet_ledger_entries l on l.wallet_id = w.id
       where w.id = ?
       group by w.id`,
      [walletId],
    )) as unknown as SnapshotRow[];

    const row = rows[0];
    if (!row) return undefined;
    return {
      walletId: row.id,
      currency: row.currency,
      storedBalance: row.balance,
      credits: row.credits,
      debits: row.debits,
      entries: Number(row.entries),
    };
  }
}

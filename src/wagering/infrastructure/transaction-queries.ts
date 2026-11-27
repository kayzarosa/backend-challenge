import type { EntityManager } from "@mikro-orm/postgresql";
import type { MoneyProps } from "../../shared/domain/money";

export interface TransactionView {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  status: string;
  failureCode: string | null;
  balance: MoneyProps;
  referenceTransactionId: string | null;
  createdAt: string;
  processedAt: string | null;
}

interface TransactionDbRow {
  id: string;
  provider_id: string;
  external_transaction_id: string;
  wallet_id: string;
  player_id: string;
  round_id: string;
  game_id: string;
  kind: string;
  amount: string;
  currency: string;
  status: string;
  failure_code: string | null;
  observed_balance: string;
  reference_transaction_id: string | null;
  created_at: string;
  processed_at: string | null;
}

const iso = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ${column}`;

const COLUMNS = `id, provider_id, external_transaction_id, wallet_id, player_id, round_id, game_id, kind, amount, currency, status, failure_code, observed_balance, reference_transaction_id, ${iso("created_at")}, ${iso("processed_at")}`;

const toView = (row: TransactionDbRow): TransactionView => ({
  transactionId: row.id,
  providerId: row.provider_id,
  externalTransactionId: row.external_transaction_id,
  walletId: row.wallet_id,
  playerId: row.player_id,
  roundId: row.round_id,
  gameId: row.game_id,
  kind: row.kind,
  money: { amount: row.amount, currency: row.currency },
  status: row.status,
  failureCode: row.failure_code,
  balance: { amount: row.observed_balance, currency: row.currency },
  referenceTransactionId: row.reference_transaction_id,
  createdAt: row.created_at,
  processedAt: row.processed_at,
});

export class TransactionQueries {
  constructor(private readonly em: EntityManager) {}

  async findById(id: string): Promise<TransactionView | undefined> {
    const rows = await this.em
      .getConnection()
      .execute<TransactionDbRow[]>(
        `select ${COLUMNS} from wager_transactions where id = ?`,
        [id],
      );
    return rows[0] ? toView(rows[0]) : undefined;
  }

  async findByProviderExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<TransactionView | undefined> {
    const rows = await this.em
      .getConnection()
      .execute<TransactionDbRow[]>(
        `select ${COLUMNS} from wager_transactions where provider_id = ? and external_transaction_id = ?`,
        [providerId, externalTransactionId],
      );
    return rows[0] ? toView(rows[0]) : undefined;
  }
}

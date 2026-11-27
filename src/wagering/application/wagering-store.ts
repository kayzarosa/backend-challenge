import type { InboxMessage } from "../../messaging/domain/inbox-message";
import type { IntegrationEvent } from "../../messaging/domain/integration-event";
import type { Money } from "../../shared/domain/money";
import type { Wallet } from "../../wallets/domain/wallet";
import type { WagerTransaction } from "../domain/wager-transaction";
import type { WalletLedgerEntry } from "../domain/wallet-ledger-entry";

export interface StoredTransaction {
  transaction: WagerTransaction;
  observedBalance: Money;
}

export interface PendingTransaction extends StoredTransaction {
  referenceAttempts: number;
}

export interface PendingCandidate {
  id: string;
  walletId: string;
}

export interface InboxRef {
  consumerName: string;
  messageId: string;
  payloadHash: string;
}

export type InboxReceipt = "new" | "duplicate" | "conflict";

export interface WageringStore {
  receiveInbox(message: InboxMessage): Promise<InboxReceipt>;
  markInboxProcessed(message: InboxMessage): Promise<void>;
  insertWallet(wallet: Wallet): Promise<void>;
  lockWallet(walletId: string): Promise<Wallet | undefined>;
  findByIdempotencyKey(key: string): Promise<StoredTransaction | undefined>;
  findByProviderExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<StoredTransaction | undefined>;
  findProcessedReversalOf(
    referenceTransactionId: string,
  ): Promise<WagerTransaction | undefined>;
  insertTransaction(
    transaction: WagerTransaction,
    observedBalance: Money,
  ): Promise<void>;
  insertLedgerEntry(entry: WalletLedgerEntry): Promise<void>;
  findDuePendingReferences(
    now: Date,
    limit: number,
  ): Promise<PendingCandidate[]>;
  lockPendingTransaction(id: string): Promise<PendingTransaction | undefined>;
  updateTransaction(
    transaction: WagerTransaction,
    observedBalance: Money,
  ): Promise<void>;
  scheduleReferenceRetry(
    id: string,
    attempts: number,
    nextAttemptAt: Date,
  ): Promise<void>;
  updateWallet(wallet: Wallet): Promise<void>;
  enqueueOutbox(events: IntegrationEvent<unknown>[]): Promise<void>;
}

export interface WageringUnitOfWork {
  run<T>(work: (store: WageringStore) => Promise<T>): Promise<T>;
}

import { LockMode, UniqueConstraintViolationException } from "@mikro-orm/core";
import type { EntityManager } from "@mikro-orm/postgresql";
import type { InboxMessage } from "../../messaging/domain/inbox-message";
import type { IntegrationEvent } from "../../messaging/domain/integration-event";
import { OutboxMessage } from "../../messaging/domain/outbox-message";
import { OutboxMessageSchema } from "../../messaging/infrastructure/outbox-message.schema";
import { type Metrics, noopMetrics } from "../../shared/application/metrics";
import { Money } from "../../shared/domain/money";
import { isLockConflictError } from "../../shared/infrastructure/transient-errors";
import { WalletAlreadyExistsError } from "../../wallets/application/errors";
import { Wallet } from "../../wallets/domain/wallet";
import { WalletSchema } from "../../wallets/infrastructure/wallet.schema";
import { DuplicateTransactionError } from "../application/errors";
import type {
  InboxReceipt,
  PendingCandidate,
  PendingTransaction,
  StoredTransaction,
  WageringStore,
  WageringUnitOfWork,
} from "../application/wagering-store";
import type { FailureCode } from "../domain/failure-code";
import type { LedgerDirection } from "../domain/ledger-direction";
import { WagerTransaction } from "../domain/wager-transaction";
import type { WagerTransactionKind } from "../domain/wager-transaction-kind";
import { WagerTransactionStatus } from "../domain/wager-transaction-status";
import type { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import {
  type WagerTransactionRow,
  WagerTransactionSchema,
} from "./wager-transaction.schema";
import { WalletLedgerEntrySchema } from "./wallet-ledger-entry.schema";

const toMoney = (amount: string, currency: string) =>
  Money.from({ amount, currency });

const toDomain = (row: WagerTransactionRow): StoredTransaction => ({
  transaction: WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.providerId,
    externalTransactionId: row.externalTransactionId,
    idempotencyKey: row.idempotencyKey,
    payloadHash: row.payloadHash,
    walletId: row.walletId,
    playerId: row.playerId,
    roundId: row.roundId,
    gameId: row.gameId,
    kind: row.kind as WagerTransactionKind,
    money: toMoney(row.amount, row.currency),
    referenceExternalTransactionId:
      row.referenceExternalTransactionId ?? undefined,
    createdAt: row.createdAt,
    status: row.status as WagerTransactionStatus,
    referenceTransactionId: row.referenceTransactionId ?? undefined,
    failureCode: (row.failureCode as FailureCode | null) ?? undefined,
    processedAt: row.processedAt ?? undefined,
  }),
  observedBalance: toMoney(row.observedBalance, row.currency),
});

export class MikroWageringStore implements WageringStore {
  constructor(private readonly em: EntityManager) {}

  async receiveInbox(message: InboxMessage): Promise<InboxReceipt> {
    const inserted = (await this.em.execute(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at)
       values (?, ?, ?, ?)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [
        message.consumerName,
        message.messageId,
        message.payloadHash,
        message.receivedAt,
      ],
    )) as unknown as unknown[];
    if (inserted.length > 0) return "new";

    const existing = (await this.em.execute(
      `select payload_hash from inbox_messages where consumer_name = ? and message_id = ?`,
      [message.consumerName, message.messageId],
    )) as unknown as { payload_hash: string }[];
    return existing[0] && message.matchesPayload(existing[0].payload_hash)
      ? "duplicate"
      : "conflict";
  }

  async markInboxProcessed(message: InboxMessage): Promise<void> {
    await this.em.execute(
      `update inbox_messages set processed_at = ? where consumer_name = ? and message_id = ?`,
      [message.processedAt ?? null, message.consumerName, message.messageId],
    );
  }

  async insertWallet(wallet: Wallet): Promise<void> {
    try {
      await this.em.insert(WalletSchema, {
        id: wallet.id,
        playerId: wallet.playerId,
        currency: wallet.currency,
        balance: wallet.balance.toJSON().amount,
        version: wallet.version,
        createdAt: wallet.createdAt,
        updatedAt: wallet.updatedAt,
      });
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException) {
        throw new WalletAlreadyExistsError(
          "Wallet already exists for this player and currency",
        );
      }
      throw error;
    }
  }

  async lockWallet(walletId: string): Promise<Wallet | undefined> {
    const row = await this.em.findOne(
      WalletSchema,
      { id: walletId },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    if (!row) return undefined;
    return Wallet.rehydrate({
      id: row.id,
      playerId: row.playerId,
      balance: toMoney(row.balance, row.currency),
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }

  async findByIdempotencyKey(
    key: string,
  ): Promise<StoredTransaction | undefined> {
    const row = await this.em.findOne(WagerTransactionSchema, {
      idempotencyKey: key,
    });
    return row ? toDomain(row) : undefined;
  }

  async findByProviderExternalId(
    providerId: string,
    externalTransactionId: string,
  ): Promise<StoredTransaction | undefined> {
    const row = await this.em.findOne(WagerTransactionSchema, {
      providerId,
      externalTransactionId,
    });
    return row ? toDomain(row) : undefined;
  }

  async findProcessedReversalOf(
    referenceTransactionId: string,
  ): Promise<WagerTransaction | undefined> {
    const row = await this.em.findOne(WagerTransactionSchema, {
      referenceTransactionId,
      status: WagerTransactionStatus.Processed,
    });
    return row ? toDomain(row).transaction : undefined;
  }

  async insertTransaction(
    tx: WagerTransaction,
    observedBalance: Money,
  ): Promise<void> {
    try {
      await this.em.insert(WagerTransactionSchema, {
        id: tx.id,
        providerId: tx.providerId,
        externalTransactionId: tx.externalTransactionId,
        idempotencyKey: tx.idempotencyKey,
        payloadHash: tx.payloadHash,
        walletId: tx.walletId,
        playerId: tx.playerId,
        roundId: tx.roundId,
        gameId: tx.gameId,
        kind: tx.kind,
        amount: tx.money.toJSON().amount,
        currency: tx.money.currency,
        status: tx.status,
        observedBalance: observedBalance.toJSON().amount,
        referenceAttempts: 0,
        nextReferenceAttemptAt: null,
        referenceExternalTransactionId:
          tx.referenceExternalTransactionId ?? null,
        referenceTransactionId: tx.referenceTransactionId ?? null,
        failureCode: tx.failureCode ?? null,
        createdAt: tx.createdAt,
        processedAt: tx.processedAt ?? null,
      });
    } catch (error) {
      if (error instanceof UniqueConstraintViolationException) {
        throw new DuplicateTransactionError("Transaction already exists");
      }
      throw error;
    }
  }

  async findDuePendingReferences(
    now: Date,
    limit: number,
  ): Promise<PendingCandidate[]> {
    const rows = (await this.em.execute(
      `select id, wallet_id from wager_transactions
       where status = ?
         and (next_reference_attempt_at is null or next_reference_attempt_at <= ?)
       order by coalesce(next_reference_attempt_at, created_at), id
       limit ?`,
      [WagerTransactionStatus.PendingReference, now, limit],
    )) as unknown as { id: string; wallet_id: string }[];
    return rows.map((row) => ({ id: row.id, walletId: row.wallet_id }));
  }

  async lockPendingTransaction(
    id: string,
  ): Promise<PendingTransaction | undefined> {
    const row = await this.em.findOne(
      WagerTransactionSchema,
      { id, status: WagerTransactionStatus.PendingReference },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    );
    if (!row) return undefined;
    return { ...toDomain(row), referenceAttempts: row.referenceAttempts };
  }

  async updateTransaction(
    tx: WagerTransaction,
    observedBalance: Money,
  ): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id: tx.id },
      {
        status: tx.status,
        observedBalance: observedBalance.toJSON().amount,
        referenceTransactionId: tx.referenceTransactionId ?? null,
        failureCode: tx.failureCode ?? null,
        processedAt: tx.processedAt ?? null,
        nextReferenceAttemptAt: null,
      },
    );
  }

  async scheduleReferenceRetry(
    id: string,
    attempts: number,
    nextAttemptAt: Date,
  ): Promise<void> {
    await this.em.nativeUpdate(
      WagerTransactionSchema,
      { id },
      { referenceAttempts: attempts, nextReferenceAttemptAt: nextAttemptAt },
    );
  }

  async insertLedgerEntry(entry: WalletLedgerEntry): Promise<void> {
    await this.em.insert(WalletLedgerEntrySchema, {
      id: entry.id,
      walletId: entry.walletId,
      transactionId: entry.transactionId,
      direction: entry.direction satisfies LedgerDirection,
      amount: entry.money.toJSON().amount,
      currency: entry.money.currency,
      balanceBefore: entry.balanceBefore.toJSON().amount,
      balanceAfter: entry.balanceAfter.toJSON().amount,
      createdAt: entry.createdAt,
    });
  }

  async updateWallet(wallet: Wallet): Promise<void> {
    await this.em.nativeUpdate(
      WalletSchema,
      { id: wallet.id },
      {
        balance: wallet.balance.toJSON().amount,
        version: wallet.version,
        updatedAt: wallet.updatedAt,
      },
    );
  }

  async enqueueOutbox(events: IntegrationEvent<unknown>[]): Promise<void> {
    for (const event of events) {
      const message = OutboxMessage.enqueue(event);
      await this.em.insert(OutboxMessageSchema, {
        id: message.id,
        aggregateId: message.aggregateId,
        eventType: message.eventType,
        payload: message.payload as Record<string, unknown>,
        occurredAt: message.occurredAt,
        attempts: message.attempts,
        nextAttemptAt: null,
        publishedAt: null,
      });
    }
  }
}

export class MikroWageringUnitOfWork implements WageringUnitOfWork {
  constructor(
    private readonly em: EntityManager,
    private readonly metrics: Metrics = noopMetrics,
  ) {}

  async run<T>(work: (store: WageringStore) => Promise<T>): Promise<T> {
    try {
      return await this.em
        .fork()
        .transactional((em) => work(new MikroWageringStore(em)));
    } catch (error) {
      if (isLockConflictError(error)) this.metrics.lockConflict("deadlock");
      throw error;
    }
  }
}

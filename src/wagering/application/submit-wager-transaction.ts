import { InboxMessage } from "../../messaging/domain/inbox-message";
import { type AppLogger, noopLogger } from "../../shared/application/logger";
import { type Metrics, noopMetrics } from "../../shared/application/metrics";
import type { Clock, IdGenerator } from "../../shared/application/ports";
import { Money, type MoneyProps } from "../../shared/domain/money";
import type { FailureCode } from "../domain/failure-code";
import {
  InvalidWagerTransactionError,
  WagerTransaction,
} from "../domain/wager-transaction";
import { WagerTransactionKind } from "../domain/wager-transaction-kind";
import type { WagerTransactionStatus } from "../domain/wager-transaction-status";
import {
  DuplicateTransactionError,
  IdempotencyConflictError,
  InboxPayloadMismatchError,
  WalletNotFoundError,
} from "./errors";
import { computePayloadHash } from "./payload-hash";
import type { TransactionProcessor } from "./transaction-processor";
import type {
  InboxRef,
  StoredTransaction,
  WageringStore,
  WageringUnitOfWork,
} from "./wagering-store";

export interface SubmitWagerTransactionInput {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: MoneyProps;
  referenceExternalTransactionId?: string | undefined;
  correlationId: string;
}

export interface SubmitWagerTransactionResult {
  transactionId: string;
  status: WagerTransactionStatus;
  balance: MoneyProps;
  failureCode?: FailureCode;
  idempotentReplay: boolean;
  duplicateMessage?: boolean;
}

const KINDS = Object.values(WagerTransactionKind) as string[];

export class SubmitWagerTransactionUseCase {
  constructor(
    private readonly uow: WageringUnitOfWork,
    private readonly processor: TransactionProcessor,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly metrics: Metrics = noopMetrics,
    private readonly logger: AppLogger = noopLogger,
  ) {}

  async execute(
    input: SubmitWagerTransactionInput,
    inbox?: InboxRef,
  ): Promise<SubmitWagerTransactionResult> {
    const startedAt = performance.now();
    try {
      const result = await this.handle(input, inbox);
      this.observe(input, result, startedAt, inbox);
      return result;
    } catch (error) {
      this.metrics.processingSeconds(
        (performance.now() - startedAt) / 1000,
        "error",
      );
      throw error;
    }
  }

  private observe(
    input: SubmitWagerTransactionInput,
    result: SubmitWagerTransactionResult,
    startedAt: number,
    inbox?: InboxRef,
  ): void {
    const isInboxDuplicate = result.duplicateMessage === true;
    if (isInboxDuplicate) {
      this.metrics.duplicateDetected("inbox");
    } else if (result.idempotentReplay) {
      this.metrics.duplicateDetected("idempotency");
    } else {
      this.metrics.transactionHandled(input.kind, result.status);
    }
    this.metrics.processingSeconds(
      (performance.now() - startedAt) / 1000,
      result.idempotentReplay ? "replay" : result.status,
    );
    this.logger.info("wager transaction handled", {
      correlationId: input.correlationId,
      messageId: inbox?.messageId,
      transactionId: result.transactionId,
      walletId: input.walletId,
      providerId: input.providerId,
      kind: input.kind,
      status: result.status,
      failureCode: result.failureCode,
      replay: result.idempotentReplay,
      duplicateMessage: isInboxDuplicate,
    });
  }

  private async handle(
    input: SubmitWagerTransactionInput,
    inbox?: InboxRef,
  ): Promise<SubmitWagerTransactionResult> {
    const money = Money.from(input.money);
    if (!KINDS.includes(input.kind)) {
      throw new InvalidWagerTransactionError(`Unknown kind: ${input.kind}`);
    }
    const kind = input.kind as WagerTransactionKind;
    const payloadHash = computePayloadHash({
      ...input,
      money: money.toJSON(),
    });

    const tx = WagerTransaction.create({
      id: this.ids.next(),
      providerId: input.providerId,
      externalTransactionId: input.externalTransactionId,
      idempotencyKey: input.idempotencyKey,
      payloadHash,
      walletId: input.walletId,
      playerId: input.playerId,
      roundId: input.roundId,
      gameId: input.gameId,
      kind,
      money,
      referenceExternalTransactionId: input.referenceExternalTransactionId,
      createdAt: this.clock.now(),
    });

    if (!inbox) {
      const known = await this.uow.run((store) => this.findExisting(store, tx));
      if (known) return known;
    }

    const attempt = () =>
      this.uow.run((store) =>
        this.processLocked(store, tx, input.correlationId, inbox),
      );

    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof DuplicateTransactionError)) throw error;
      this.metrics.lockConflict("idempotency_race");
      return attempt();
    }
  }

  private async processLocked(
    store: WageringStore,
    tx: WagerTransaction,
    correlationId: string,
    inbox?: InboxRef,
  ): Promise<SubmitWagerTransactionResult> {
    const lockStartedAt = performance.now();
    const wallet = await store.lockWallet(tx.walletId);
    this.metrics.walletLockWait((performance.now() - lockStartedAt) / 1000);
    if (!wallet)
      throw new WalletNotFoundError(`Wallet ${tx.walletId} not found`);

    let duplicateMessage = false;
    const inboxMessage = inbox
      ? InboxMessage.receive({ ...inbox, receivedAt: this.clock.now() })
      : undefined;
    if (inboxMessage) {
      const receipt = await store.receiveInbox(inboxMessage);
      if (receipt === "conflict") {
        throw new InboxPayloadMismatchError(
          "messageId already received with a different payload",
        );
      }
      duplicateMessage = receipt === "duplicate";
    }

    const existing = await this.findExisting(store, tx);
    if (existing) {
      if (inboxMessage) await this.completeInbox(store, inboxMessage);
      return duplicateMessage ? { ...existing, duplicateMessage } : existing;
    }

    const outcome = await this.processor.process(tx, wallet, store, {
      now: this.clock.now(),
      correlationId,
    });

    await store.insertTransaction(tx, wallet.balance);
    if (outcome.entry) {
      await store.insertLedgerEntry(outcome.entry);
      await store.updateWallet(wallet);
    }
    await store.enqueueOutbox(outcome.events);
    if (inboxMessage) await this.completeInbox(store, inboxMessage);

    return this.toResult(tx, wallet.balance.toJSON(), false);
  }

  private async completeInbox(
    store: WageringStore,
    message: InboxMessage,
  ): Promise<void> {
    message.markProcessed(this.clock.now());
    await store.markInboxProcessed(message);
  }

  private async findExisting(
    store: WageringStore,
    tx: WagerTransaction,
  ): Promise<SubmitWagerTransactionResult | undefined> {
    const byKey = await store.findByIdempotencyKey(tx.idempotencyKey);
    if (byKey) return this.replay(byKey, tx);

    const byExternal = await store.findByProviderExternalId(
      tx.providerId,
      tx.externalTransactionId,
    );
    if (byExternal) {
      if (byExternal.transaction.idempotencyKey === tx.idempotencyKey) {
        return this.replay(byExternal, tx);
      }
      throw new IdempotencyConflictError(
        "externalTransactionId already used with another idempotency key",
      );
    }
    return undefined;
  }

  private replay(
    stored: StoredTransaction,
    incoming: WagerTransaction,
  ): SubmitWagerTransactionResult {
    if (!stored.transaction.matchesPayload(incoming.payloadHash)) {
      throw new IdempotencyConflictError(
        "Idempotency key already used with a different payload",
      );
    }
    return this.toResult(
      stored.transaction,
      stored.observedBalance.toJSON(),
      true,
    );
  }

  private toResult(
    tx: WagerTransaction,
    balance: MoneyProps,
    idempotentReplay: boolean,
  ): SubmitWagerTransactionResult {
    return {
      transactionId: tx.id,
      status: tx.status,
      balance,
      ...(tx.failureCode !== undefined && { failureCode: tx.failureCode }),
      idempotentReplay,
    };
  }
}

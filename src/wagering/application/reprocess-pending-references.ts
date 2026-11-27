import { type AppLogger, noopLogger } from "../../shared/application/logger";
import { type Metrics, noopMetrics } from "../../shared/application/metrics";
import type { Clock, IdGenerator } from "../../shared/application/ports";
import { WagerTransactionRejected } from "../domain/events";
import { FailureCode } from "../domain/failure-code";
import { WagerTransactionStatus } from "../domain/wager-transaction-status";
import type { ReferenceRetryPolicy } from "./reference-retry-policy";
import type { TransactionProcessor } from "./transaction-processor";
import type {
  PendingCandidate,
  WageringStore,
  WageringUnitOfWork,
} from "./wagering-store";

export type ReprocessResult =
  | "skipped"
  | "still-pending"
  | "expired"
  | "processed"
  | "rejected";

export interface ReprocessReport {
  checked: number;
  skipped: number;
  stillPending: number;
  expired: number;
  processed: number;
  rejected: number;
}

export class ReprocessPendingReferencesUseCase {
  constructor(
    private readonly uow: WageringUnitOfWork,
    private readonly processor: TransactionProcessor,
    private readonly policy: ReferenceRetryPolicy,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly batchSize = 20,
    private readonly metrics: Metrics = noopMetrics,
    private readonly logger: AppLogger = noopLogger,
  ) {}

  async runOnce(): Promise<ReprocessReport> {
    const candidates = await this.uow.run((store) =>
      store.findDuePendingReferences(this.clock.now(), this.batchSize),
    );

    const report: ReprocessReport = {
      checked: candidates.length,
      skipped: 0,
      stillPending: 0,
      expired: 0,
      processed: 0,
      rejected: 0,
    };
    for (const candidate of candidates) {
      const result = await this.uow.run((store) =>
        this.reprocess(store, candidate),
      );
      switch (result) {
        case "skipped":
          report.skipped += 1;
          break;
        case "still-pending":
          report.stillPending += 1;
          break;
        case "expired":
          report.expired += 1;
          break;
        case "processed":
          report.processed += 1;
          break;
        case "rejected":
          report.rejected += 1;
          break;
      }
    }
    return report;
  }

  private async reprocess(
    store: WageringStore,
    candidate: PendingCandidate,
  ): Promise<ReprocessResult> {
    const wallet = await store.lockWallet(candidate.walletId);
    if (!wallet) return "skipped";

    const pending = await store.lockPendingTransaction(candidate.id);
    if (!pending) return "skipped";

    const now = this.clock.now();
    const tx = pending.transaction;
    const outcome = await this.processor.process(tx, wallet, store, {
      now,
      correlationId: tx.id,
    });

    if (tx.status === WagerTransactionStatus.PendingReference) {
      const attempts = pending.referenceAttempts + 1;
      if (!this.policy.isExhausted(attempts)) {
        await store.scheduleReferenceRetry(
          tx.id,
          attempts,
          new Date(now.getTime() + this.policy.delayMs(attempts)),
        );
        this.metrics.retry("pending_reference", "reference_missing");
        return "still-pending";
      }

      tx.reject(FailureCode.ReferenceNotFound);
      await store.updateTransaction(tx, wallet.balance);
      await store.enqueueOutbox([
        WagerTransactionRejected.from(tx, FailureCode.ReferenceNotFound, {
          eventId: this.ids.next(),
          correlationId: tx.id,
          causationId: tx.id,
          occurredAt: now,
        }),
      ]);
      this.metrics.transactionHandled(tx.kind, WagerTransactionStatus.Rejected);
      this.logger.warn("pending reference expired", {
        correlationId: tx.id,
        transactionId: tx.id,
        walletId: tx.walletId,
        providerId: tx.providerId,
        failureCode: FailureCode.ReferenceNotFound,
        attempts,
      });
      return "expired";
    }

    await store.updateTransaction(tx, wallet.balance);
    if (outcome.entry) {
      await store.insertLedgerEntry(outcome.entry);
      await store.updateWallet(wallet);
    }
    await store.enqueueOutbox(outcome.events);
    this.metrics.transactionHandled(tx.kind, tx.status);
    this.logger.info("pending reference resolved", {
      correlationId: tx.id,
      transactionId: tx.id,
      walletId: tx.walletId,
      providerId: tx.providerId,
      status: tx.status,
      failureCode: tx.failureCode,
    });
    return tx.status === WagerTransactionStatus.Processed
      ? "processed"
      : "rejected";
  }
}

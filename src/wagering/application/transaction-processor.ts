import type { IntegrationEvent } from "../../messaging/domain/integration-event";
import type { IdGenerator } from "../../shared/application/ports";
import { InsufficientFundsError } from "../../wallets/domain/errors";
import type { Wallet } from "../../wallets/domain/wallet";
import {
  WagerTransactionPendingReference,
  WagerTransactionProcessed,
  WagerTransactionRejected,
  WalletBalanceChanged,
} from "../domain/events";
import { FailureCode } from "../domain/failure-code";
import { LedgerDirection } from "../domain/ledger-direction";
import type { WagerTransaction } from "../domain/wager-transaction";
import type { WalletLedgerEntry } from "../domain/wallet-ledger-entry";
import type { WageringStore } from "./wagering-store";

export interface ProcessContext {
  now: Date;
  correlationId: string;
}

export interface ProcessOutcome {
  entry?: WalletLedgerEntry;
  events: IntegrationEvent<unknown>[];
}

export class TransactionProcessor {
  constructor(private readonly ids: IdGenerator) {}

  async process(
    tx: WagerTransaction,
    wallet: Wallet,
    store: WageringStore,
    ctx: ProcessContext,
  ): Promise<ProcessOutcome> {
    if (tx.playerId !== wallet.playerId) {
      return this.reject(tx, FailureCode.PlayerWalletMismatch, ctx);
    }
    if (tx.money.currency !== wallet.currency) {
      return this.reject(tx, FailureCode.CurrencyMismatch, ctx);
    }

    let reference: WagerTransaction | undefined;
    if (tx.requiresReference()) {
      const found = await store.findByProviderExternalId(
        tx.providerId,
        tx.referenceExternalTransactionId ?? "",
      );
      if (!found?.transaction.isTerminal()) {
        return this.waitForReference(tx, ctx);
      }
      reference = found.transaction;

      const code = tx.checkReference(reference);
      if (code) return this.reject(tx, code, ctx);

      if (await store.findProcessedReversalOf(reference.id)) {
        return this.reject(tx, FailureCode.AlreadyReversed, ctx);
      }
    }

    if (!tx.affectsBalance()) {
      tx.markProcessed(undefined, ctx.now);
      return {
        events: [
          WagerTransactionProcessed.from(tx, wallet, this.eventCtx(tx, ctx)),
        ],
      };
    }

    const move = {
      entryId: this.ids.next(),
      transactionId: tx.id,
      money: tx.money,
      at: ctx.now,
    };

    let entry: WalletLedgerEntry;
    try {
      entry =
        tx.ledgerDirectionFor(reference) === LedgerDirection.Debit
          ? wallet.debit(move)
          : wallet.credit(move);
    } catch (error) {
      if (error instanceof InsufficientFundsError) {
        const code = tx.requiresReference()
          ? FailureCode.ReversalWouldGoNegative
          : FailureCode.InsufficientFunds;
        return this.reject(tx, code, ctx);
      }
      throw error;
    }

    tx.markProcessed(reference?.id, ctx.now);
    return {
      entry,
      events: [
        WagerTransactionProcessed.from(tx, wallet, this.eventCtx(tx, ctx)),
        WalletBalanceChanged.from(wallet, entry, this.eventCtx(tx, ctx)),
      ],
    };
  }

  private reject(
    tx: WagerTransaction,
    code: FailureCode,
    ctx: ProcessContext,
  ): ProcessOutcome {
    tx.reject(code);
    return {
      events: [WagerTransactionRejected.from(tx, code, this.eventCtx(tx, ctx))],
    };
  }

  private waitForReference(
    tx: WagerTransaction,
    ctx: ProcessContext,
  ): ProcessOutcome {
    tx.markPendingReference();
    return {
      events: [
        WagerTransactionPendingReference.from(tx, this.eventCtx(tx, ctx)),
      ],
    };
  }

  private eventCtx(tx: WagerTransaction, ctx: ProcessContext) {
    return {
      eventId: this.ids.next(),
      correlationId: ctx.correlationId,
      causationId: tx.id,
      occurredAt: ctx.now,
    };
  }
}

import type { Clock, IdGenerator } from "../../shared/application/ports";
import { Money, type MoneyProps } from "../../shared/domain/money";
import type { WageringUnitOfWork } from "../../wagering/application/wagering-store";
import {
  WagerTransactionProcessed,
  WalletBalanceChanged,
} from "../../wagering/domain/events";
import { LedgerDirection } from "../../wagering/domain/ledger-direction";
import { WagerTransaction } from "../../wagering/domain/wager-transaction";
import { WalletLedgerEntry } from "../../wagering/domain/wallet-ledger-entry";
import { Wallet } from "../domain/wallet";

export interface CreateWalletInput {
  playerId: string;
  initialBalance: MoneyProps;
  correlationId: string;
}

export interface CreateWalletResult {
  id: string;
  playerId: string;
  balance: MoneyProps;
  version: number;
}

export class CreateWalletUseCase {
  constructor(
    private readonly uow: WageringUnitOfWork,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(input: CreateWalletInput): Promise<CreateWalletResult> {
    const initialBalance = Money.from(input.initialBalance);
    const now = this.clock.now();
    const wallet = Wallet.open({
      id: this.ids.next(),
      playerId: input.playerId,
      initialBalance,
      at: now,
    });

    await this.uow.run(async (store) => {
      await store.insertWallet(wallet);
      if (!initialBalance.isPositive()) return;

      const opening = WagerTransaction.createOpening({
        id: this.ids.next(),
        providerId: "internal",
        externalTransactionId: `opening:${wallet.id}`,
        idempotencyKey: `opening:${wallet.id}`,
        payloadHash: "opening",
        walletId: wallet.id,
        playerId: wallet.playerId,
        roundId: "opening",
        gameId: "opening",
        money: initialBalance,
        createdAt: now,
      });
      opening.markProcessed(undefined, now);

      const entry = WalletLedgerEntry.create({
        id: this.ids.next(),
        walletId: wallet.id,
        transactionId: opening.id,
        direction: LedgerDirection.Credit,
        money: initialBalance,
        balanceBefore: Money.zero(wallet.currency),
        balanceAfter: initialBalance,
        createdAt: now,
      });

      const eventCtx = () => ({
        eventId: this.ids.next(),
        correlationId: input.correlationId,
        causationId: opening.id,
        occurredAt: now,
      });

      await store.insertTransaction(opening, wallet.balance);
      await store.insertLedgerEntry(entry);
      await store.enqueueOutbox([
        WagerTransactionProcessed.from(opening, wallet, eventCtx()),
        WalletBalanceChanged.from(wallet, entry, eventCtx()),
      ]);
    });

    return {
      id: wallet.id,
      playerId: wallet.playerId,
      balance: wallet.balance.toJSON(),
      version: wallet.version,
    };
  }
}

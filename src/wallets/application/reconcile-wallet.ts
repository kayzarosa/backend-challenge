import { type AppLogger, noopLogger } from "../../shared/application/logger";
import { type Metrics, noopMetrics } from "../../shared/application/metrics";
import { Money, type MoneyProps } from "../../shared/domain/money";
import { ResourceNotFoundError } from "./errors";

export interface ReconciliationSnapshot {
  walletId: string;
  currency: string;
  storedBalance: string;
  credits: string;
  debits: string;
  entries: number;
}

export interface ReconciliationReader {
  snapshot(walletId: string): Promise<ReconciliationSnapshot | undefined>;
}

export interface ReconciliationResult {
  walletId: string;
  storedBalance: MoneyProps;
  calculatedBalance: MoneyProps;
  difference: MoneyProps;
  consistent: boolean;
  checkedEntries: number;
}

export class ReconcileWalletUseCase {
  constructor(
    private readonly reader: ReconciliationReader,
    private readonly metrics: Metrics = noopMetrics,
    private readonly logger: AppLogger = noopLogger,
  ) {}

  async execute(
    walletId: string,
    correlationId?: string,
  ): Promise<ReconciliationResult> {
    const snapshot = await this.reader.snapshot(walletId);
    if (!snapshot) throw new ResourceNotFoundError("Wallet not found");

    const money = (amount: string) =>
      Money.from({ amount, currency: snapshot.currency });

    const stored = money(snapshot.storedBalance);
    const calculated = money(snapshot.credits).subtract(money(snapshot.debits));
    const difference = stored.subtract(calculated);
    const consistent = difference.isZero();

    if (!consistent) {
      this.metrics.reconciliationDivergence();
      this.logger.error("wallet diverges from its ledger", {
        correlationId,
        walletId,
        checkedEntries: snapshot.entries,
      });
    }

    return {
      walletId,
      storedBalance: stored.toJSON(),
      calculatedBalance: calculated.toJSON(),
      difference: difference.toJSON(),
      consistent,
      checkedEntries: snapshot.entries,
    };
  }
}

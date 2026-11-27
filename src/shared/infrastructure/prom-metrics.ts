import {
  Counter,
  collectDefaultMetrics,
  Gauge,
  Histogram,
  Registry,
} from "prom-client";
import type { Metrics } from "../application/metrics";

export interface OperationalStats {
  outbox(): Promise<{ pending: number; oldestAgeSeconds: number }>;
  pendingReferences(): Promise<number>;
}

const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

export class PromMetrics implements Metrics {
  readonly registry = new Registry();

  private readonly transactions = new Counter({
    name: "wager_transactions_total",
    help: "Wager transactions handled, by kind and resulting status",
    labelNames: ["kind", "status"],
    registers: [this.registry],
  });

  private readonly duplicates = new Counter({
    name: "wager_duplicates_detected_total",
    help: "Duplicate requests detected, by detection source",
    labelNames: ["source"],
    registers: [this.registry],
  });

  private readonly retries = new Counter({
    name: "wager_retries_total",
    help: "Retries scheduled, by component and reason",
    labelNames: ["component", "reason"],
    registers: [this.registry],
  });

  private readonly dlq = new Counter({
    name: "wager_dlq_messages_total",
    help: "Messages sent to the dead-letter queue, by reason",
    labelNames: ["reason"],
    registers: [this.registry],
  });

  private readonly lockConflicts = new Counter({
    name: "wager_lock_conflicts_total",
    help: "Concurrency conflicts (deadlocks, lock timeouts, idempotency races)",
    labelNames: ["type"],
    registers: [this.registry],
  });

  private readonly lockWait = new Histogram({
    name: "wager_wallet_lock_wait_seconds",
    help: "Time spent waiting for the wallet row lock",
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });

  private readonly processing = new Histogram({
    name: "wager_processing_duration_seconds",
    help: "End-to-end processing latency of a wager transaction",
    labelNames: ["outcome"],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });

  private readonly divergences = new Counter({
    name: "wager_reconciliation_divergences_total",
    help: "Wallets found inconsistent with their ledger",
    registers: [this.registry],
  });

  private readonly outboxPublishedTotal = new Counter({
    name: "wager_outbox_published_total",
    help: "Outbox events successfully published",
    registers: [this.registry],
  });

  private readonly outboxPhase = new Histogram({
    name: "wager_outbox_phase_seconds",
    help: "Time spent in each phase of an outbox publish cycle",
    labelNames: ["phase"],
    buckets: LATENCY_BUCKETS,
    registers: [this.registry],
  });

  constructor(stats?: OperationalStats) {
    collectDefaultMetrics({ register: this.registry });
    if (!stats) return;

    new Gauge({
      name: "wager_outbox_pending",
      help: "Outbox messages waiting to be published",
      registers: [this.registry],
      async collect() {
        this.set((await stats.outbox()).pending);
      },
    });
    new Gauge({
      name: "wager_outbox_lag_seconds",
      help: "Age of the oldest unpublished outbox message",
      registers: [this.registry],
      async collect() {
        this.set((await stats.outbox()).oldestAgeSeconds);
      },
    });
    new Gauge({
      name: "wager_pending_reference_transactions",
      help: "Transactions waiting for their referenced transaction",
      registers: [this.registry],
      async collect() {
        this.set(await stats.pendingReferences());
      },
    });
  }

  transactionHandled(kind: string, status: string): void {
    this.transactions.inc({ kind, status });
  }

  duplicateDetected(source: "idempotency" | "inbox"): void {
    this.duplicates.inc({ source });
  }

  retry(component: string, reason: string): void {
    this.retries.inc({ component, reason });
  }

  deadLettered(reason: string): void {
    this.dlq.inc({ reason });
  }

  lockConflict(type: string): void {
    this.lockConflicts.inc({ type });
  }

  walletLockWait(seconds: number): void {
    this.lockWait.observe(seconds);
  }

  processingSeconds(seconds: number, outcome: string): void {
    this.processing.observe({ outcome }, seconds);
  }

  reconciliationDivergence(): void {
    this.divergences.inc();
  }

  outboxPhaseSeconds(phase: string, seconds: number): void {
    this.outboxPhase.observe({ phase }, seconds);
  }

  outboxPublished(count: number): void {
    this.outboxPublishedTotal.inc(count);
  }

  render(): Promise<string> {
    return this.registry.metrics();
  }
}

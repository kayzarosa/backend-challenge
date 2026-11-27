export interface Metrics {
  transactionHandled(kind: string, status: string): void;
  duplicateDetected(source: "idempotency" | "inbox"): void;
  retry(component: string, reason: string): void;
  deadLettered(reason: string): void;
  lockConflict(type: string): void;
  walletLockWait(seconds: number): void;
  processingSeconds(seconds: number, outcome: string): void;
  reconciliationDivergence(): void;
  outboxPublished(count: number): void;
  outboxPhaseSeconds(phase: string, seconds: number): void;
}

export const noopMetrics: Metrics = {
  transactionHandled: () => undefined,
  duplicateDetected: () => undefined,
  retry: () => undefined,
  deadLettered: () => undefined,
  lockConflict: () => undefined,
  walletLockWait: () => undefined,
  processingSeconds: () => undefined,
  reconciliationDivergence: () => undefined,
  outboxPublished: () => undefined,
  outboxPhaseSeconds: () => undefined,
};

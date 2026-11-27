export interface ReadinessCheck {
  name: string;
  check(): Promise<void>;
}

export interface ReadinessReport {
  status: "ok" | "unavailable";
  checks: Record<string, "up" | "down" | "shutting_down">;
}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

export class HealthService {
  private shuttingDown = false;

  constructor(
    private readonly checks: ReadinessCheck[],
    private readonly timeoutMs = 2000,
  ) {}

  markShuttingDown(): void {
    this.shuttingDown = true;
  }

  async readiness(): Promise<ReadinessReport> {
    if (this.shuttingDown) {
      return { status: "unavailable", checks: { app: "shutting_down" } };
    }
    const results = await Promise.all(
      this.checks.map(async (check) => {
        try {
          await withTimeout(check.check(), this.timeoutMs);
          return [check.name, "up"] as const;
        } catch {
          return [check.name, "down"] as const;
        }
      }),
    );
    const checks = Object.fromEntries(results) as ReadinessReport["checks"];
    const allUp = results.every(([, state]) => state === "up");
    return { status: allUp ? "ok" : "unavailable", checks };
  }
}

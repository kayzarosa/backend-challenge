export interface WorkerLogger {
  error(message: string, error: unknown): void;
}

export class PollingWorker {
  private running = false;
  private loop: Promise<void> | undefined;
  private wakeUp: (() => void) | undefined;

  constructor(
    private readonly cycle: () => Promise<boolean>,
    private readonly pollIntervalMs: number,
    private readonly logger: WorkerLogger,
    private readonly name = "worker",
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wakeUp?.();
    await this.loop;
  }

  private async run(): Promise<void> {
    while (this.running) {
      let didWork = false;
      try {
        didWork = await this.cycle();
      } catch (error) {
        this.logger.error(`${this.name} cycle failed`, error);
      }
      if (!didWork && this.running) await this.sleep();
    }
  }

  private sleep(): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, this.pollIntervalMs);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
}

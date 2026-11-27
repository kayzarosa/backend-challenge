export class ReferenceRetryPolicy {
  constructor(
    public readonly maxAttempts = 10,
    private readonly baseSeconds = 5,
    private readonly capSeconds = 300,
  ) {}

  delayMs(attempt: number): number {
    const seconds = Math.min(
      this.baseSeconds * 2 ** (attempt - 1),
      this.capSeconds,
    );
    return seconds * 1000;
  }

  isExhausted(attempts: number): boolean {
    return attempts >= this.maxAttempts;
  }
}

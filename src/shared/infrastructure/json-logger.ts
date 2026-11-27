import type { LoggerService } from "@nestjs/common";
import type { AppLogger, LogFields } from "../application/logger";

type Level = "info" | "warn" | "error";

export interface LogSink {
  write(line: string): void;
}

const stdout: LogSink = { write: (line) => process.stdout.write(`${line}\n`) };
const stderr: LogSink = { write: (line) => process.stderr.write(`${line}\n`) };

const FORBIDDEN_KEYS = new Set([
  "amount",
  "money",
  "balance",
  "payload",
  "body",
  "initialBalance",
]);

const sanitize = (fields: LogFields): LogFields =>
  Object.fromEntries(
    Object.entries(fields).filter(
      ([key, value]) => value !== undefined && !FORBIDDEN_KEYS.has(key),
    ),
  );

export class JsonLogger implements AppLogger, LoggerService {
  constructor(
    private readonly sink?: LogSink,
    private readonly service = "wagering-processor",
  ) {}

  info(msg: string, fields: LogFields = {}): void {
    this.emit("info", msg, fields);
  }

  warn(msg: string, fields: LogFields = {}): void {
    this.emit("warn", msg, fields);
  }

  error(msg: string, fields: LogFields = {}): void {
    this.emit("error", msg, fields);
  }

  log(message: unknown, context?: string): void {
    this.emit("info", String(message), { context });
  }

  fatal(message: unknown, context?: string): void {
    this.emit("error", String(message), { context });
  }

  debug(): void {}

  verbose(): void {}

  private emit(level: Level, msg: string, fields: LogFields): void {
    if (!this.sink && process.env.LOG_SILENT === "1") return;
    const sink = this.sink ?? (level === "error" ? stderr : stdout);
    sink.write(
      JSON.stringify({
        level,
        ts: new Date().toISOString(),
        service: this.service,
        msg,
        ...sanitize(fields),
      }),
    );
  }
}

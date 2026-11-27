import {
  ConnectionException,
  DeadlockException,
  LockWaitTimeoutException,
} from "@mikro-orm/core";

const TRANSIENT_CODES = new Set([
  "40001",
  "40P01",
  "53300",
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
]);

const TRANSIENT_CODE_PREFIXES = ["08", "57P"];

const TRANSIENT_MESSAGES = [
  "Connection terminated",
  "Connection closed",
  "timeout exceeded when trying to connect",
  "the database system is shutting down",
  "the database system is starting up",
  "too many clients",
  "socket hang up",
  "EPIPE",
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
];

const hasTransientCode = (code: string): boolean =>
  TRANSIENT_CODES.has(code) ||
  TRANSIENT_CODE_PREFIXES.some((prefix) => code.startsWith(prefix));

export const isTransientInfraError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (
      current instanceof DeadlockException ||
      current instanceof LockWaitTimeoutException ||
      current instanceof ConnectionException
    ) {
      return true;
    }
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      typeof candidate.code === "string" &&
      hasTransientCode(candidate.code)
    ) {
      return true;
    }
    if (
      typeof candidate.message === "string" &&
      TRANSIENT_MESSAGES.some((m) => (candidate.message as string).includes(m))
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
};

const LOCK_CONFLICT_CODES = new Set(["40P01", "55P03", "40001"]);

export const isLockConflictError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth += 1) {
    if (
      current instanceof DeadlockException ||
      current instanceof LockWaitTimeoutException
    ) {
      return true;
    }
    const candidate = current as { code?: unknown; cause?: unknown };
    if (
      typeof candidate.code === "string" &&
      LOCK_CONFLICT_CODES.has(candidate.code)
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
};

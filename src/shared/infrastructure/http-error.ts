import { HttpException } from "@nestjs/common";
import { ZodError } from "zod";
import {
  IdempotencyConflictError,
  WalletNotFoundError,
} from "../../wagering/application/errors";
import { InvalidWagerTransactionError } from "../../wagering/domain/wager-transaction";
import {
  ResourceNotFoundError,
  WalletAlreadyExistsError,
} from "../../wallets/application/errors";
import { InvalidOperationAmountError } from "../../wallets/domain/errors";
import { InvalidCursorError } from "../../wallets/infrastructure/wallet-queries";
import { CurrencyMismatchError, InvalidMoneyError } from "../domain/money";
import { isTransientInfraError } from "./transient-errors";

export interface HttpErrorBody {
  code: string;
  message: string;
  retryable: boolean;
  details?: unknown;
}

export interface MappedHttpError {
  status: number;
  body: HttpErrorBody;
  retryAfterSeconds?: number;
}

const body = (
  code: string,
  message: string,
  retryable: boolean,
  details?: unknown,
): HttpErrorBody => ({
  code,
  message,
  retryable,
  ...(details !== undefined && { details }),
});

export const mapError = (error: unknown): MappedHttpError => {
  if (error instanceof ZodError) {
    return {
      status: 400,
      body: body("INVALID_PAYLOAD", "Invalid request", false, error.issues),
    };
  }
  if (
    error instanceof InvalidMoneyError ||
    error instanceof InvalidWagerTransactionError ||
    error instanceof InvalidOperationAmountError ||
    error instanceof CurrencyMismatchError ||
    error instanceof InvalidCursorError
  ) {
    return {
      status: 400,
      body: body("INVALID_PAYLOAD", error.message, false),
    };
  }
  if (
    error instanceof IdempotencyConflictError ||
    error instanceof WalletAlreadyExistsError
  ) {
    return { status: 409, body: body(error.code, error.message, false) };
  }
  if (
    error instanceof WalletNotFoundError ||
    error instanceof ResourceNotFoundError
  ) {
    return { status: 404, body: body(error.code, error.message, false) };
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status === 401) {
      return {
        status,
        body: body("UNAUTHORIZED", "Authentication required", false),
      };
    }
    if (status === 403) {
      return { status, body: body("FORBIDDEN", "Access denied", false) };
    }
    if (status === 404) {
      return { status, body: body("NOT_FOUND", "Route not found", false) };
    }
    if (status >= 400 && status < 500) {
      return {
        status: 400,
        body: body("INVALID_PAYLOAD", "Malformed request", false),
      };
    }
  }
  if (isTransientInfraError(error)) {
    return {
      status: 503,
      body: body(
        "TEMPORARILY_UNAVAILABLE",
        "Temporary infrastructure failure, retry with the same idempotency key",
        true,
      ),
      retryAfterSeconds: 1,
    };
  }
  return {
    status: 500,
    body: body("INTERNAL_ERROR", "Unexpected error", true),
  };
};

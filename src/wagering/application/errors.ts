import { DomainError } from "../../shared/domain/domain-error";

export class IdempotencyConflictError extends DomainError {
  readonly code = "IDEMPOTENCY_CONFLICT";
}

export class WalletNotFoundError extends DomainError {
  readonly code = "WALLET_NOT_FOUND";
}

export class DuplicateTransactionError extends DomainError {
  readonly code = "DUPLICATE_TRANSACTION";
}

export class InboxPayloadMismatchError extends DomainError {
  readonly code = "INBOX_PAYLOAD_MISMATCH";
}

import { DomainError } from "../../shared/domain/domain-error";

export class InsufficientFundsError extends DomainError {
  readonly code = "INSUFFICIENT_FUNDS";
}

export class InvalidOperationAmountError extends DomainError {
  readonly code = "INVALID_OPERATION_AMOUNT";
}

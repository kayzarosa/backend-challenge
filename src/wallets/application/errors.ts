import { DomainError } from "../../shared/domain/domain-error";

export class WalletAlreadyExistsError extends DomainError {
  readonly code = "WALLET_ALREADY_EXISTS";
}

export class ResourceNotFoundError extends DomainError {
  readonly code = "NOT_FOUND";
}

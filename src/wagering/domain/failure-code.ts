export enum FailureCode {
  InsufficientFunds = "INSUFFICIENT_FUNDS",
  ReversalWouldGoNegative = "REVERSAL_WOULD_GO_NEGATIVE",
  ReferenceNotFound = "REFERENCE_NOT_FOUND",
  ReferenceNotProcessed = "REFERENCE_NOT_PROCESSED",
  ReferenceMismatch = "REFERENCE_MISMATCH",
  InvalidReferenceKind = "INVALID_REFERENCE_KIND",
  AlreadyReversed = "ALREADY_REVERSED",
  AmountMismatch = "AMOUNT_MISMATCH",
  WalletNotFound = "WALLET_NOT_FOUND",
  CurrencyMismatch = "CURRENCY_MISMATCH",
  PlayerWalletMismatch = "PLAYER_WALLET_MISMATCH",
  InternalError = "INTERNAL_ERROR",
}

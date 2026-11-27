import { z } from "zod";
import {
  CurrencyMismatchError,
  InvalidMoneyError,
} from "../../shared/domain/money";
import { isTransientInfraError } from "../../shared/infrastructure/transient-errors";
import {
  IdempotencyConflictError,
  InboxPayloadMismatchError,
  WalletNotFoundError,
} from "../../wagering/application/errors";
import { canonicalHash } from "../../wagering/application/payload-hash";
import type { SubmitWagerTransactionUseCase } from "../../wagering/application/submit-wager-transaction";
import { InvalidWagerTransactionError } from "../../wagering/domain/wager-transaction";
import { InvalidOperationAmountError } from "../../wallets/domain/errors";

export const CONSUMER_NAME = "wager-transaction-consumer";
export const MESSAGE_TYPE = "WagerTransactionRequested";

const messageSchema = z.object({
  messageId: z.string().min(1).max(200),
  type: z.string(),
  occurredAt: z.string(),
  data: z.object({
    providerId: z.string().min(1).max(100),
    externalTransactionId: z.string().min(1).max(200),
    idempotencyKey: z.string().min(1).max(255),
    playerId: z.uuid(),
    walletId: z.uuid(),
    roundId: z.string().min(1).max(200),
    gameId: z.string().min(1).max(200),
    kind: z.string().min(1),
    money: z.object({ amount: z.string(), currency: z.string() }),
    referenceExternalTransactionId: z.string().min(1).max(200).optional(),
  }),
});

export type HandlerOutcome =
  | { action: "ack"; status: string; duplicate: boolean; messageId?: string }
  | { action: "retry"; reason: string; messageId?: string }
  | { action: "dead-letter"; reason: string; messageId?: string };

const PERMANENT_ERRORS = [
  InvalidMoneyError,
  InvalidWagerTransactionError,
  CurrencyMismatchError,
  InvalidOperationAmountError,
  IdempotencyConflictError,
  WalletNotFoundError,
  InboxPayloadMismatchError,
];

export class WagerMessageHandler {
  constructor(
    private readonly useCase: SubmitWagerTransactionUseCase,
    private readonly maxAttempts: number,
  ) {}

  async handle(body: string, receiveCount: number): Promise<HandlerOutcome> {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return { action: "dead-letter", reason: "MALFORMED_JSON" };
    }

    const parsed = messageSchema.safeParse(json);
    if (!parsed.success) {
      return { action: "dead-letter", reason: "INVALID_MESSAGE" };
    }
    const message = parsed.data;
    if (message.type !== MESSAGE_TYPE) {
      return { action: "dead-letter", reason: "UNKNOWN_MESSAGE_TYPE" };
    }

    try {
      const result = await this.useCase.execute(
        { ...message.data, correlationId: message.messageId },
        {
          consumerName: CONSUMER_NAME,
          messageId: message.messageId,
          payloadHash: canonicalHash(message.data),
        },
      );
      return {
        action: "ack",
        status: result.status,
        duplicate: result.duplicateMessage === true,
        messageId: message.messageId,
      };
    } catch (error) {
      return {
        ...this.classify(error, receiveCount),
        messageId: message.messageId,
      };
    }
  }

  private classify(error: unknown, receiveCount: number): HandlerOutcome {
    const permanent = PERMANENT_ERRORS.find((type) => error instanceof type);
    if (permanent) {
      return {
        action: "dead-letter",
        reason: (error as { code?: string }).code ?? "PERMANENT_ERROR",
      };
    }

    const reason = isTransientInfraError(error)
      ? "TRANSIENT_INFRA_ERROR"
      : "UNEXPECTED_ERROR";
    if (receiveCount >= this.maxAttempts) {
      return {
        action: "dead-letter",
        reason: `MAX_ATTEMPTS_EXCEEDED:${reason}`,
      };
    }
    return { action: "retry", reason };
  }
}

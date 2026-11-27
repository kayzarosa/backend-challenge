import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Res,
} from "@nestjs/common";
import { z } from "zod";
import { ResourceNotFoundError } from "../wallets/application/errors";
import type { SubmitWagerTransactionResult } from "./application/submit-wager-transaction";
import { SubmitWagerTransactionUseCase } from "./application/submit-wager-transaction";
import { WagerTransactionStatus } from "./domain/wager-transaction-status";
import { TransactionQueries } from "./infrastructure/transaction-queries";

const submitSchema = z.object({
  providerId: z.string().min(1).max(100),
  externalTransactionId: z.string().min(1).max(200),
  playerId: z.uuid(),
  walletId: z.uuid(),
  roundId: z.string().min(1).max(200),
  gameId: z.string().min(1).max(200),
  kind: z.string().min(1),
  money: z.object({ amount: z.string(), currency: z.string() }),
  referenceExternalTransactionId: z.string().min(1).max(200).optional(),
});

const idempotencyKeySchema = z.string().trim().min(1).max(255);
const idSchema = z.uuid();

export const httpStatusFor = (result: SubmitWagerTransactionResult): number => {
  switch (result.status) {
    case WagerTransactionStatus.Processed:
      return result.idempotentReplay ? 200 : 201;
    case WagerTransactionStatus.PendingReference:
      return 202;
    case WagerTransactionStatus.Rejected:
      return 422;
    default:
      return 500;
  }
};

@Controller()
export class WageringController {
  constructor(
    @Inject(SubmitWagerTransactionUseCase)
    private readonly submit: SubmitWagerTransactionUseCase,
    @Inject(TransactionQueries) private readonly queries: TransactionQueries,
  ) {}

  @Post("wagering/transactions")
  async submitTransaction(
    @Body() body: unknown,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const key = idempotencyKeySchema.parse(idempotencyKey);
    const input = submitSchema.parse(body);
    const result = await this.submit.execute({
      ...input,
      idempotencyKey: key,
      correlationId: correlationId ?? Bun.randomUUIDv7(),
    });
    res.status(httpStatusFor(result));
    return result;
  }

  @Get("wagering/transactions/:transactionId")
  async getById(@Param("transactionId") transactionId: string) {
    const view = await this.queries.findById(idSchema.parse(transactionId));
    if (!view) throw new ResourceNotFoundError("Transaction not found");
    return view;
  }

  @Get("providers/:providerId/wagering/transactions/:externalTransactionId")
  async getByExternalId(
    @Param("providerId") providerId: string,
    @Param("externalTransactionId") externalTransactionId: string,
  ) {
    const view = await this.queries.findByProviderExternalId(
      providerId,
      externalTransactionId,
    );
    if (!view) throw new ResourceNotFoundError("Transaction not found");
    return view;
  }
}

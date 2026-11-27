import {
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  Res,
} from "@nestjs/common";
import { z } from "zod";
import { CreateWalletUseCase } from "./application/create-wallet";
import { ResourceNotFoundError } from "./application/errors";
import { ReconcileWalletUseCase } from "./application/reconcile-wallet";
import { WalletQueries } from "./infrastructure/wallet-queries";

const createWalletSchema = z.object({
  playerId: z.uuid(),
  initialBalance: z.object({ amount: z.string(), currency: z.string() }),
});

const walletIdSchema = z.uuid();

const ledgerQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

@Controller("wallets")
export class WalletsController {
  constructor(
    @Inject(CreateWalletUseCase)
    private readonly createWallet: CreateWalletUseCase,
    @Inject(WalletQueries) private readonly queries: WalletQueries,
    @Inject(ReconcileWalletUseCase)
    private readonly reconcile: ReconcileWalletUseCase,
  ) {}

  @Post()
  async create(
    @Body() body: unknown,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const input = createWalletSchema.parse(body);
    const wallet = await this.createWallet.execute({
      ...input,
      correlationId: correlationId ?? Bun.randomUUIDv7(),
    });
    res.status(201);
    return wallet;
  }

  @Get(":walletId")
  async get(@Param("walletId") walletId: string) {
    const wallet = await this.queries.findWallet(
      walletIdSchema.parse(walletId),
    );
    if (!wallet) throw new ResourceNotFoundError("Wallet not found");
    return wallet;
  }

  @Get(":walletId/ledger")
  async ledger(
    @Param("walletId") walletId: string,
    @Query() query: Record<string, unknown>,
  ) {
    const id = walletIdSchema.parse(walletId);
    const { cursor, limit } = ledgerQuerySchema.parse(query);
    const wallet = await this.queries.findWallet(id);
    if (!wallet) throw new ResourceNotFoundError("Wallet not found");
    return this.queries.listLedger(id, cursor, limit);
  }

  @Post(":walletId/reconciliation")
  async reconciliation(
    @Param("walletId") walletId: string,
    @Headers("x-correlation-id") correlationId: string | undefined,
    @Res({ passthrough: true }) res: { status(code: number): unknown },
  ) {
    const result = await this.reconcile.execute(
      walletIdSchema.parse(walletId),
      correlationId,
    );
    res.status(200);
    return result;
  }
}

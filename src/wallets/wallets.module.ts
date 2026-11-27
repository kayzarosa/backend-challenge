import { EntityManager } from "@mikro-orm/postgresql";
import { Module } from "@nestjs/common";
import type { AppLogger } from "../shared/application/logger";
import type { Metrics } from "../shared/application/metrics";
import type { Clock, IdGenerator } from "../shared/application/ports";
import {
  CLOCK,
  ID_GENERATOR,
  LOGGER,
  METRICS,
  UNIT_OF_WORK,
} from "../shared/infrastructure/tokens";
import type { WageringUnitOfWork } from "../wagering/application/wagering-store";
import { CreateWalletUseCase } from "./application/create-wallet";
import { ReconcileWalletUseCase } from "./application/reconcile-wallet";
import { PostgresReconciliationReader } from "./infrastructure/postgres-reconciliation-reader";
import { WalletQueries } from "./infrastructure/wallet-queries";
import { WalletsController } from "./wallets.controller";

@Module({
  controllers: [WalletsController],
  providers: [
    {
      provide: CreateWalletUseCase,
      useFactory: (uow: WageringUnitOfWork, clock: Clock, ids: IdGenerator) =>
        new CreateWalletUseCase(uow, clock, ids),
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR],
    },
    {
      provide: ReconcileWalletUseCase,
      useFactory: (em: EntityManager, metrics: Metrics, logger: AppLogger) =>
        new ReconcileWalletUseCase(
          new PostgresReconciliationReader(em),
          metrics,
          logger,
        ),
      inject: [EntityManager, METRICS, LOGGER],
    },
    {
      provide: WalletQueries,
      useFactory: (em: EntityManager) => new WalletQueries(em),
      inject: [EntityManager],
    },
  ],
})
export class WalletsModule {}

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
import { ReferenceRetryPolicy } from "./application/reference-retry-policy";
import { ReprocessPendingReferencesUseCase } from "./application/reprocess-pending-references";
import { SubmitWagerTransactionUseCase } from "./application/submit-wager-transaction";
import { TransactionProcessor } from "./application/transaction-processor";
import type { WageringUnitOfWork } from "./application/wagering-store";
import { TransactionQueries } from "./infrastructure/transaction-queries";
import { WageringController } from "./wagering.controller";

@Module({
  controllers: [WageringController],
  exports: [SubmitWagerTransactionUseCase, ReprocessPendingReferencesUseCase],
  providers: [
    {
      provide: SubmitWagerTransactionUseCase,
      useFactory: (
        uow: WageringUnitOfWork,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: AppLogger,
      ) =>
        new SubmitWagerTransactionUseCase(
          uow,
          new TransactionProcessor(ids),
          clock,
          ids,
          metrics,
          logger,
        ),
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR, METRICS, LOGGER],
    },
    {
      provide: ReprocessPendingReferencesUseCase,
      useFactory: (
        uow: WageringUnitOfWork,
        clock: Clock,
        ids: IdGenerator,
        metrics: Metrics,
        logger: AppLogger,
      ) =>
        new ReprocessPendingReferencesUseCase(
          uow,
          new TransactionProcessor(ids),
          new ReferenceRetryPolicy(
            Number(process.env.REFERENCE_MAX_ATTEMPTS ?? 10),
            Number(process.env.REFERENCE_BACKOFF_BASE_SECONDS ?? 5),
            Number(process.env.REFERENCE_BACKOFF_CAP_SECONDS ?? 300),
          ),
          clock,
          ids,
          20,
          metrics,
          logger,
        ),
      inject: [UNIT_OF_WORK, CLOCK, ID_GENERATOR, METRICS, LOGGER],
    },
    {
      provide: TransactionQueries,
      useFactory: (em: EntityManager) => new TransactionQueries(em),
      inject: [EntityManager],
    },
  ],
})
export class WageringModule {}

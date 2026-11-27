import { EntityManager } from "@mikro-orm/postgresql";
import { Global, Module } from "@nestjs/common";
import { MikroWageringUnitOfWork } from "../../wagering/infrastructure/mikro-wagering-store";
import type { Clock, IdGenerator } from "../application/ports";
import { JsonLogger } from "./json-logger";
import { MetricsController } from "./metrics.controller";
import { type OperationalStats, PromMetrics } from "./prom-metrics";
import { CLOCK, ID_GENERATOR, LOGGER, METRICS, UNIT_OF_WORK } from "./tokens";

const systemClock: Clock = { now: () => new Date() };
const uuidV7: IdGenerator = { next: () => Bun.randomUUIDv7() };

const operationalStats = (em: EntityManager): OperationalStats => ({
  outbox: async () => {
    const rows = (await em.execute(
      `select count(*) as pending,
              coalesce(extract(epoch from (now() - min(occurred_at))), 0) as age
       from outbox_messages where published_at is null`,
    )) as unknown as { pending: string; age: string }[];
    return {
      pending: Number(rows[0]?.pending ?? 0),
      oldestAgeSeconds: Number(rows[0]?.age ?? 0),
    };
  },
  pendingReferences: async () => {
    const rows = (await em.execute(
      `select count(*) as n from wager_transactions where status = 'PENDING_REFERENCE'`,
    )) as unknown as { n: string }[];
    return Number(rows[0]?.n ?? 0);
  },
});

@Global()
@Module({
  controllers: [MetricsController],
  providers: [
    { provide: CLOCK, useValue: systemClock },
    { provide: ID_GENERATOR, useValue: uuidV7 },
    { provide: LOGGER, useFactory: () => new JsonLogger() },
    {
      provide: METRICS,
      useFactory: (em: EntityManager) => new PromMetrics(operationalStats(em)),
      inject: [EntityManager],
    },
    {
      provide: UNIT_OF_WORK,
      useFactory: (em: EntityManager, metrics: PromMetrics) =>
        new MikroWageringUnitOfWork(em, metrics),
      inject: [EntityManager, METRICS],
    },
  ],
  exports: [CLOCK, ID_GENERATOR, UNIT_OF_WORK, METRICS, LOGGER],
})
export class SharedModule {}

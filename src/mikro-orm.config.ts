import { Migrator } from "@mikro-orm/migrations";
import { defineConfig } from "@mikro-orm/postgresql";
import { InboxMessageSchema } from "./messaging/infrastructure/inbox-message.schema";
import { OutboxMessageSchema } from "./messaging/infrastructure/outbox-message.schema";
import { WagerTransactionSchema } from "./wagering/infrastructure/wager-transaction.schema";
import { WalletLedgerEntrySchema } from "./wagering/infrastructure/wallet-ledger-entry.schema";
import { WalletSchema } from "./wallets/infrastructure/wallet.schema";

export const DEFAULT_DATABASE_URL =
  "postgres://wagering:wagering@localhost:5434/wagering";

export default defineConfig({
  entities: [
    WalletSchema,
    WagerTransactionSchema,
    WalletLedgerEntrySchema,
    InboxMessageSchema,
    OutboxMessageSchema,
  ],
  clientUrl: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  pool: { min: 2, max: Number(process.env.DB_POOL_MAX ?? 10) },
  extensions: [Migrator],
  migrations: {
    path: "./src/migrations",
    emit: "ts",
    snapshot: false,
  },
});

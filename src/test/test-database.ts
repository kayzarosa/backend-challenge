process.env.LOG_SILENT = "1";

import { MikroORM } from "@mikro-orm/postgresql";
import { SQL } from "bun";
import config, { DEFAULT_DATABASE_URL } from "../mikro-orm.config";

const TEST_DB = "wagering_test";

const adminUrl = () => {
  const url = new URL(
    process.env.TEST_ADMIN_DATABASE_URL ?? DEFAULT_DATABASE_URL,
  );
  url.pathname = "/postgres";
  return url.toString();
};

export const databaseUrlFor = (name: string) => {
  const url = new URL(
    process.env.TEST_ADMIN_DATABASE_URL ?? DEFAULT_DATABASE_URL,
  );
  url.pathname = `/${name}`;
  return url.toString();
};

export const testDatabaseUrl = () => databaseUrlFor(TEST_DB);

const ensureDatabase = async (name: string) => {
  const admin = new SQL(adminUrl());
  try {
    const rows = await admin`select 1 from pg_database where datname = ${name}`;
    if (rows.length === 0) {
      await admin.unsafe(`create database ${name}`);
    }
  } finally {
    await admin.close();
  }
};

export const setupOrmFor = async (name: string): Promise<MikroORM> => {
  await ensureDatabase(name);
  const orm = await MikroORM.init({
    ...config,
    clientUrl: databaseUrlFor(name),
    pool: { min: 1, max: 3 },
    debug: false,
  });
  await orm.migrator.up();
  return orm;
};

export const setupTestOrm = (): Promise<MikroORM> => setupOrmFor(TEST_DB);

export const truncateAll = async (orm: MikroORM): Promise<void> => {
  await orm.em
    .getConnection()
    .execute(
      `truncate table "wallet_ledger_entries", "wager_transactions", "outbox_messages", "inbox_messages", "wallets" restart identity cascade`,
    );
};

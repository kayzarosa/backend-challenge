import { Migration } from "@mikro-orm/migrations";

export class Migration20261124225620 extends Migration {
  override name = "Migration20261124225620";

  override up(): void | Promise<void> {
    this.addSql(
      `create table "inbox_messages" ("consumer_name" varchar(255) not null, "message_id" varchar(255) not null, "payload_hash" varchar(255) not null, "received_at" timestamptz not null, "processed_at" timestamptz null, primary key ("consumer_name", "message_id"));`,
    );

    this.addSql(
      `create table "outbox_messages" ("id" uuid not null, "aggregate_id" uuid not null, "event_type" varchar(255) not null, "payload" jsonb not null, "occurred_at" timestamptz not null, "attempts" int not null default 0, "next_attempt_at" timestamptz null, "published_at" timestamptz null, primary key ("id"));`,
    );
    this.addSql(
      `alter table "outbox_messages" add constraint "outbox_messages_attempts_non_negative" check ("attempts" >= 0);`,
    );
    this.addSql(
      `create index "outbox_messages_pending_idx" on "outbox_messages" ("next_attempt_at", "occurred_at") where "published_at" is null;`,
    );

    this.addSql(
      `create table "wager_transactions" ("id" uuid not null, "provider_id" varchar(255) not null, "external_transaction_id" varchar(255) not null, "idempotency_key" varchar(255) not null, "payload_hash" varchar(255) not null, "wallet_id" uuid not null, "player_id" uuid not null, "round_id" varchar(255) not null, "game_id" varchar(255) not null, "kind" varchar(255) not null, "amount" numeric(19,2) not null, "currency" varchar(3) not null, "status" varchar(255) not null, "reference_external_transaction_id" varchar(255) null, "reference_transaction_id" uuid null, "failure_code" varchar(255) null, "created_at" timestamptz not null, "processed_at" timestamptz null, primary key ("id"));`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_idempotency_key_unique" unique ("idempotency_key");`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_provider_id_external_transaction_id_unique" unique ("provider_id", "external_transaction_id");`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_wallet_fk" foreign key ("wallet_id") references "wallets" ("id");`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_reference_fk" foreign key ("reference_transaction_id") references "wager_transactions" ("id");`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_kind_valid" check ("kind" in ('OPENING','BET','WIN','LOSS','REFUND','ROLLBACK'));`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_status_valid" check ("status" in ('PENDING','PENDING_REFERENCE','PROCESSED','REJECTED','FAILED'));`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_amount_non_negative" check ("amount" >= 0);`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_failure_code_required" check (("status" in ('REJECTED','FAILED')) = ("failure_code" is not null));`,
    );
    this.addSql(
      `create unique index "wager_transactions_one_reversal_per_reference" on "wager_transactions" ("reference_transaction_id", "kind") where "status" = 'PROCESSED' and "kind" in ('REFUND','ROLLBACK');`,
    );
    this.addSql(
      `create index "wager_transactions_pending_reference_idx" on "wager_transactions" ("created_at") where "status" = 'PENDING_REFERENCE';`,
    );

    this.addSql(
      `create table "wallet_ledger_entries" ("id" uuid not null, "wallet_id" uuid not null, "transaction_id" uuid not null, "direction" varchar(255) not null, "amount" numeric(19,2) not null, "currency" varchar(3) not null, "balance_before" numeric(19,2) not null, "balance_after" numeric(19,2) not null, "created_at" timestamptz not null, primary key ("id"));`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_wallet_id_transaction_id_unique" unique ("wallet_id", "transaction_id");`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_wallet_fk" foreign key ("wallet_id") references "wallets" ("id");`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_transaction_fk" foreign key ("transaction_id") references "wager_transactions" ("id");`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_direction_valid" check ("direction" in ('DEBIT','CREDIT'));`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_amount_positive" check ("amount" > 0);`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_balance_after_non_negative" check ("balance_after" >= 0);`,
    );
    this.addSql(
      `alter table "wallet_ledger_entries" add constraint "wallet_ledger_entries_balanced" check (("direction" = 'CREDIT' and "balance_after" = "balance_before" + "amount") or ("direction" = 'DEBIT' and "balance_after" = "balance_before" - "amount"));`,
    );
    this.addSql(
      `create index "wallet_ledger_entries_wallet_created_idx" on "wallet_ledger_entries" ("wallet_id", "created_at", "id");`,
    );

    this.addSql(
      `create function "forbid_ledger_mutation"() returns trigger language plpgsql as $$ begin raise exception 'wallet_ledger_entries is append-only'; end; $$;`,
    );
    this.addSql(
      `create trigger "wallet_ledger_entries_immutable" before update or delete on "wallet_ledger_entries" for each row execute function "forbid_ledger_mutation"();`,
    );
  }

  override down(): void | Promise<void> {
    this.addSql(
      `drop trigger if exists "wallet_ledger_entries_immutable" on "wallet_ledger_entries";`,
    );
    this.addSql(`drop function if exists "forbid_ledger_mutation"();`);
    this.addSql(`drop table if exists "wallet_ledger_entries" cascade;`);
    this.addSql(`drop table if exists "wager_transactions" cascade;`);
    this.addSql(`drop table if exists "outbox_messages" cascade;`);
    this.addSql(`drop table if exists "inbox_messages" cascade;`);
  }
}

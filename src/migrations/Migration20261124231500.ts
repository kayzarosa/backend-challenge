import { Migration } from "@mikro-orm/migrations";

export class Migration20261124231500 extends Migration {
  override name = "Migration20261124231500";

  override up(): void | Promise<void> {
    this.addSql(
      `alter table "wager_transactions" add column "reference_attempts" int not null default 0;`,
    );
    this.addSql(
      `alter table "wager_transactions" add column "next_reference_attempt_at" timestamptz null;`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_reference_attempts_non_negative" check ("reference_attempts" >= 0);`,
    );
    this.addSql(`drop index "wager_transactions_pending_reference_idx";`);
    this.addSql(
      `create index "wager_transactions_pending_reference_idx" on "wager_transactions" ("next_reference_attempt_at" nulls first, "created_at") where "status" = 'PENDING_REFERENCE';`,
    );
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "wager_transactions_pending_reference_idx";`);
    this.addSql(
      `create index "wager_transactions_pending_reference_idx" on "wager_transactions" ("created_at") where "status" = 'PENDING_REFERENCE';`,
    );
    this.addSql(
      `alter table "wager_transactions" drop constraint "wager_transactions_reference_attempts_non_negative";`,
    );
    this.addSql(
      `alter table "wager_transactions" drop column "next_reference_attempt_at";`,
    );
    this.addSql(
      `alter table "wager_transactions" drop column "reference_attempts";`,
    );
  }
}

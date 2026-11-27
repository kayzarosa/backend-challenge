import { Migration } from "@mikro-orm/migrations";

export class Migration20261124230500 extends Migration {
  override name = "Migration20261124230500";

  override up(): void | Promise<void> {
    this.addSql(
      `alter table "wager_transactions" add column "observed_balance" numeric(19,2) not null;`,
    );
    this.addSql(
      `alter table "wager_transactions" add constraint "wager_transactions_observed_balance_non_negative" check ("observed_balance" >= 0);`,
    );
    this.addSql(`drop index "wager_transactions_one_reversal_per_reference";`);
    this.addSql(
      `create unique index "wager_transactions_one_reversal_per_reference" on "wager_transactions" ("reference_transaction_id") where "status" = 'PROCESSED' and "kind" in ('REFUND','ROLLBACK');`,
    );
  }

  override down(): void | Promise<void> {
    this.addSql(`drop index "wager_transactions_one_reversal_per_reference";`);
    this.addSql(
      `create unique index "wager_transactions_one_reversal_per_reference" on "wager_transactions" ("reference_transaction_id", "kind") where "status" = 'PROCESSED' and "kind" in ('REFUND','ROLLBACK');`,
    );
    this.addSql(
      `alter table "wager_transactions" drop constraint "wager_transactions_observed_balance_non_negative";`,
    );
    this.addSql(
      `alter table "wager_transactions" drop column "observed_balance";`,
    );
  }
}

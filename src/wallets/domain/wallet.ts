import { CurrencyMismatchError, type Money } from "../../shared/domain/money";
import { LedgerDirection } from "../../wagering/domain/ledger-direction";
import { WalletLedgerEntry } from "../../wagering/domain/wallet-ledger-entry";
import { InsufficientFundsError, InvalidOperationAmountError } from "./errors";

export interface WalletState {
  id: string;
  playerId: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface MoveProps {
  entryId: string;
  transactionId: string;
  money: Money;
  at: Date;
}

export class Wallet {
  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    public readonly createdAt: Date,
    private _updatedAt: Date,
  ) {}

  static open(props: {
    id: string;
    playerId: string;
    initialBalance: Money;
    at: Date;
  }): Wallet {
    if (props.initialBalance.isNegative()) {
      throw new InvalidOperationAmountError(
        "Initial balance cannot be negative",
      );
    }
    return new Wallet(
      props.id,
      props.playerId,
      props.initialBalance.currency,
      props.initialBalance,
      1,
      props.at,
      props.at,
    );
  }

  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.balance.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get updatedAt(): Date {
    return this._updatedAt;
  }

  debit(props: MoveProps): WalletLedgerEntry {
    this.assertValid(props.money);
    if (this._balance.isLessThan(props.money)) {
      throw new InsufficientFundsError("Insufficient funds");
    }
    return this.move(
      LedgerDirection.Debit,
      props,
      this._balance.subtract(props.money),
    );
  }

  credit(props: MoveProps): WalletLedgerEntry {
    this.assertValid(props.money);
    return this.move(
      LedgerDirection.Credit,
      props,
      this._balance.add(props.money),
    );
  }

  private move(
    direction: LedgerDirection,
    props: MoveProps,
    balanceAfter: Money,
  ): WalletLedgerEntry {
    const entry = WalletLedgerEntry.create({
      id: props.entryId,
      walletId: this.id,
      transactionId: props.transactionId,
      direction,
      money: props.money,
      balanceBefore: this._balance,
      balanceAfter,
      createdAt: props.at,
    });
    this._balance = balanceAfter;
    this._version += 1;
    this._updatedAt = props.at;
    return entry;
  }

  private assertValid(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidOperationAmountError("Amount must be greater than zero");
    }
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError(
        `Wallet is ${this.currency}, operation is ${money.currency}`,
      );
    }
  }
}

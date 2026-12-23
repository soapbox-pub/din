/**
 * One Bitcoin transaction in full, whichever server it came from
 * (`fetchTransaction` in esplora.ts, `getTransaction` in blockbook.ts), and
 * what it did to an account: for Wallet's page about a transaction and
 * `din wallet transaction`.
 */

export const isTxid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** A coin a transaction spends or makes. */
export interface TxCoin {
  /** Missing where there isn't one: data (OP_RETURN), an unusual script, or newly mined bitcoin. */
  address?: string;
  /** In sats. */
  value: number;
  /** Newly mined: a block's reward, which spends nothing. */
  mined?: boolean;
}

export interface TxDetails {
  txid: string;
  confirmed: boolean;
  /** Blocks since, its own included; null when the server didn't say how many. */
  confirmations: number | null;
  height?: number;
  /** Unix seconds, once confirmed. */
  time?: number;
  fee: number;
  vsize: number;
  inputs: TxCoin[];
  outputs: TxCoin[];
}

/** What a transaction did to an account, by the account's own addresses. */
export interface TxEffect {
  /** Whether it spent from the account or paid it at all. */
  touches: boolean;
  /** What the account gained (positive) or lost (negative), fee included. */
  net: number;
  /** The account paid the whole fee: every coin spent was its own. */
  paidFee: boolean;
  /** The other side's coins: who was paid, for a payment out; who paid, for one in. Empty when it stayed in the account. */
  others: TxCoin[];
}

export function txEffect(tx: TxDetails, own: ReadonlySet<string>): TxEffect {
  const mine = (coin: TxCoin) => coin.address !== undefined && own.has(coin.address);
  const sum = (coins: TxCoin[]) => coins.filter(mine).reduce((n, c) => n + c.value, 0);
  const net = sum(tx.outputs) - sum(tx.inputs);
  return {
    touches: tx.inputs.some(mine) || tx.outputs.some(mine),
    net,
    paidFee: tx.inputs.length > 0 && tx.inputs.every(mine),
    others: (net < 0 ? tx.outputs : tx.inputs).filter((c) => !mine(c)),
  };
}

/** The fee as a rate: "4.2 sat/vB", or null when its size isn't known. */
export function feeRateLabel(tx: Pick<TxDetails, 'fee' | 'vsize'>): string | null {
  return tx.vsize > 0 ? `${(tx.fee / tx.vsize).toLocaleString(undefined, { maximumFractionDigits: 1 })} sat/vB` : null;
}

/**
 * The Bitcoin network as a Blockbook server sees it, over its websocket API
 * (what Trezor Suite uses): a whole account at once by its descriptor (the
 * xpub and its script), its balance, history, addresses and UTXOs, a
 * transaction, fee estimates, and broadcasting. Trezor's own servers by
 * default, or the user's (`server`), for the Trezor accounts in Wallet and
 * `din wallet`.
 *
 * Blockbook sees every address of an account asked about, and so its whole
 * history: pointing it at a server of one's own keeps that private.
 *
 * What comes back is checked before it's used: these numbers decide how
 * much money a transaction moves.
 */

import { isTxid, type TxCoin, type TxDetails } from './bitcoinTx';

/** Trezor's Blockbook servers for Bitcoin, tried in turn. */
export const TREZOR_BLOCKBOOK = ['wss://btc1.trezor.io/websocket', 'wss://btc2.trezor.io/websocket', 'wss://btc3.trezor.io/websocket', 'wss://btc4.trezor.io/websocket', 'wss://btc5.trezor.io/websocket'] as const;

const CONNECT_MS = 10_000;
const REQUEST_MS = 30_000;
/** A connection nobody's used in this long is closed. */
const IDLE_MS = 60_000;

interface Pending {
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class Connection {
  private socket: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private pending = new Map<string, Pending>();
  private next = 1;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private servers: readonly string[];

  constructor(servers: readonly string[]) {
    this.servers = servers;
  }

  private async open(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return this.socket;
    this.opening ??= (async () => {
      let lastError: unknown = null;
      for (const url of this.servers) {
        try {
          const socket = await connect(url);
          socket.onmessage = (event) => this.receive(event.data);
          socket.onclose = () => {
            if (this.socket === socket) this.socket = null;
            for (const [, waiting] of this.pending) {
              clearTimeout(waiting.timer);
              waiting.reject(new Error('The connection to the Bitcoin network closed'));
            }
            this.pending.clear();
          };
          this.socket = socket;
          return socket;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('The Bitcoin network can’t be reached');
    })().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private receive(data: unknown): void {
    let message: { id?: unknown; data?: unknown };
    try {
      message = JSON.parse(String(data)) as typeof message;
    } catch {
      return;
    }
    const waiting = typeof message.id === 'string' ? this.pending.get(message.id) : undefined;
    if (!waiting) return;
    this.pending.delete(message.id as string);
    clearTimeout(waiting.timer);
    const error = (message.data as { error?: { message?: unknown } } | undefined)?.error;
    if (error) waiting.reject(new Error(typeof error.message === 'string' ? error.message : 'The Bitcoin network refused it'));
    else waiting.resolve(message.data);
    this.scheduleIdle();
  }

  private scheduleIdle(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      if (this.pending.size === 0) {
        this.socket?.close();
        this.socket = null;
      }
    }, IDLE_MS);
  }

  async request<T>(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const socket = await this.open();
    signal?.throwIfAborted();
    const id = String(this.next++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('The Bitcoin network took too long to answer'));
      }, REQUEST_MS);
      this.pending.set(id, { resolve: resolve as (data: unknown) => void, reject, timer });
      signal?.addEventListener(
        'abort',
        () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
        },
        { once: true },
      );
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
}

function connect(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error(`${new URL(url).host} didn’t answer`));
    }, CONNECT_MS);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve(socket);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`${new URL(url).host} can’t be reached`));
    };
  });
}

const connections = new Map<string, Connection>();

/** The servers to ask: the user's, or Trezor's. */
export function blockbookServers(server: string | null | undefined): readonly string[] {
  return server ? [server] : TREZOR_BLOCKBOOK;
}

function connection(server: string | null | undefined): Connection {
  const servers = blockbookServers(server);
  const key = servers.join(' ');
  let c = connections.get(key);
  if (!c) {
    c = new Connection(servers);
    connections.set(key, c);
  }
  return c;
}

// ---------------------------------------------------------------------------
// Checking what comes back
// ---------------------------------------------------------------------------

/** Sats from Blockbook's decimal strings; 0 for anything that isn't a whole, sane amount. */
function satsOf(value: unknown): number {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^-?\d{1,16}$/.test(text)) return 0;
  const n = Number(text);
  return Number.isSafeInteger(n) && Math.abs(n) <= 2_100_000_000_000_000 ? n : 0;
}

const count = (value: unknown): number => (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0);

export interface BlockbookAddress {
  address: string;
  /** m/84'/0'/0'/0/5 */
  path: string;
  /** How many transactions touched it. */
  transfers: number;
  balance: number;
}

/** A transaction as it touched an account. */
export interface AccountTx {
  txid: string;
  /** What the account gained (positive) or lost (negative), fee included. */
  net: number;
  fee: number;
  confirmed: boolean;
  /** Unix seconds, once confirmed. */
  time?: number;
  /** For a payment out, who got it (the first output that isn't the account's); for one in, who sent it. */
  counterparty?: string;
  /** Replaceable (BIP-125) and not yet confirmed, sent by the account: its fee can be raised. */
  replaceable: boolean;
  vsize: number;
}

export interface AccountInfo {
  balance: number;
  /** In the mempool, not yet confirmed (negative while a payment out is waiting). */
  pending: number;
  txCount: number;
  /** The addresses Blockbook derived: used ones and the next unused (the gap). */
  addresses: BlockbookAddress[];
  transactions: AccountTx[];
  page: number;
  totalPages: number;
}

interface RawVin {
  txid?: unknown;
  vout?: unknown;
  sequence?: unknown;
  addresses?: unknown;
  isAddress?: unknown;
  isOwn?: unknown;
  value?: unknown;
  coinbase?: unknown;
}
interface RawVout {
  value?: unknown;
  addresses?: unknown;
  isAddress?: unknown;
  isOwn?: unknown;
  hex?: unknown;
}
interface RawTx {
  txid?: unknown;
  vin?: RawVin[];
  vout?: RawVout[];
  blockHeight?: unknown;
  confirmations?: unknown;
  blockTime?: unknown;
  fees?: unknown;
  vsize?: unknown;
  size?: unknown;
  hex?: unknown;
}

const firstAddress = (list: unknown): string | undefined => (Array.isArray(list) && typeof list[0] === 'string' ? list[0] : undefined);

function accountTx(tx: RawTx, own: ReadonlySet<string>): AccountTx | null {
  if (!isTxid(tx.txid)) return null;
  const mine = (io: { isOwn?: unknown; addresses?: unknown }) => io.isOwn === true || own.has(firstAddress(io.addresses) ?? '');
  let out = 0;
  let back = 0;
  let from: string | undefined;
  let to: string | undefined;
  let replaceable = false;
  let ours = false;
  for (const input of tx.vin ?? []) {
    if (mine(input)) {
      out += satsOf(input.value);
      ours = true;
      if (typeof input.sequence === 'number' && input.sequence < 0xfffffffe) replaceable = true;
    } else from ??= firstAddress(input.addresses);
  }
  for (const output of tx.vout ?? []) {
    if (mine(output)) back += satsOf(output.value);
    else to ??= firstAddress(output.addresses);
  }
  const net = back - out;
  const confirmed = count(tx.confirmations) > 0;
  return {
    txid: tx.txid,
    net,
    fee: satsOf(tx.fees),
    confirmed,
    time: confirmed && typeof tx.blockTime === 'number' ? tx.blockTime : undefined,
    counterparty: net < 0 ? to : from,
    replaceable: !confirmed && ours && replaceable,
    vsize: count(tx.vsize) || count(tx.size),
  };
}

/**
 * An account by its descriptor: balance, its derived addresses, and a page
 * of its transactions (newest first, `pageSize` a page).
 */
export async function getAccount(
  server: string | null,
  descriptor: string,
  options: { page?: number; pageSize?: number; signal?: AbortSignal } = {},
): Promise<AccountInfo> {
  const data = await connection(server).request<Record<string, unknown>>(
    'getAccountInfo',
    { descriptor, details: 'txs', tokens: 'derived', page: options.page ?? 1, pageSize: options.pageSize ?? 25 },
    options.signal,
  );
  const tokens = Array.isArray(data.tokens) ? (data.tokens as Record<string, unknown>[]) : [];
  const addresses = tokens.flatMap((t) =>
    typeof t.name === 'string' && typeof t.path === 'string' && /^m(\/\d+'?)+$/.test(t.path)
      ? [{ address: t.name, path: t.path, transfers: count(t.transfers), balance: satsOf(t.balance) }]
      : [],
  );
  const own = new Set(addresses.map((a) => a.address));
  const txs = Array.isArray(data.transactions) ? (data.transactions as RawTx[]) : [];
  return {
    balance: satsOf(data.balance),
    pending: satsOf(data.unconfirmedBalance),
    txCount: count(data.txs),
    addresses,
    transactions: txs.flatMap((tx) => accountTx(tx, own) ?? []),
    page: count(data.page) || 1,
    totalPages: count(data.totalPages) || 1,
  };
}

/** Whether an account has ever been used: what discovery asks of each one in turn. */
export async function accountUsed(server: string | null, descriptor: string, signal?: AbortSignal): Promise<boolean> {
  const data = await connection(server).request<Record<string, unknown>>('getAccountInfo', { descriptor, details: 'basic' }, signal);
  return count(data.txs) > 0 || count(data.unconfirmedTxs) > 0;
}

export interface AccountUtxo {
  txid: string;
  vout: number;
  value: number;
  address: string;
  path: string;
  confirmations: number;
}

export async function getUtxos(server: string | null, descriptor: string, signal?: AbortSignal): Promise<AccountUtxo[]> {
  const list = await connection(server).request<unknown>('getAccountUtxo', { descriptor }, signal);
  return (Array.isArray(list) ? (list as Record<string, unknown>[]) : []).flatMap((u) =>
    isTxid(u.txid) && Number.isSafeInteger(u.vout) && satsOf(u.value) > 0 && typeof u.path === 'string' && /^m(\/\d+'?)+$/.test(u.path) && typeof u.address === 'string'
      ? [{ txid: u.txid, vout: u.vout as number, value: satsOf(u.value), address: u.address, path: u.path, confirmations: count(u.confirmations) }]
      : [],
  );
}

/** A transaction in full, by its ID. */
export async function getTransaction(server: string | null, txid: string, signal?: AbortSignal): Promise<TxDetails> {
  if (!isTxid(txid)) throw new Error('Not a transaction ID');
  const tx = await connection(server).request<RawTx>('getTransaction', { txid }, signal);
  if (tx?.txid !== txid) throw new Error('The Bitcoin network sent a different transaction');
  const confirmations = count(tx.confirmations);
  // What isn't an address (OP_RETURN's data) is listed among them, marked.
  const coin = (io: RawVin | RawVout): TxCoin => ({ address: io.isAddress === false ? undefined : firstAddress(io.addresses), value: satsOf(io.value) });
  return {
    txid,
    confirmed: confirmations > 0,
    confirmations,
    height: confirmations > 0 ? count(tx.blockHeight) || undefined : undefined,
    time: confirmations > 0 ? count(tx.blockTime) || undefined : undefined,
    fee: satsOf(tx.fees),
    vsize: count(tx.vsize) || count(tx.size),
    inputs: (tx.vin ?? []).map((i) => ({ ...coin(i), ...(typeof i.coinbase === 'string' ? { mined: true } : {}) })),
    outputs: (tx.vout ?? []).map(coin),
  };
}

/** A transaction's raw bytes, hex. */
export async function getRawTransaction(server: string | null, txid: string, signal?: AbortSignal): Promise<string> {
  if (!isTxid(txid)) throw new Error('Not a transaction id');
  const tx = await connection(server).request<RawTx>('getTransaction', { txid }, signal);
  if (typeof tx?.hex !== 'string' || !/^([0-9a-f]{2})+$/.test(tx.hex)) throw new Error(`The Bitcoin network didn’t send transaction ${txid}`);
  return tx.hex;
}

export interface FeeRates {
  /** Next block, about 10 minutes. */
  fast: number;
  /** About half an hour. */
  normal: number;
  /** About an hour or more. */
  slow: number;
}

/** Blockbook's sat/kB as whole sat/vB, never below 1 or absurdly high. */
function rate(value: unknown): number {
  const perKb = Number((value as { feePerUnit?: unknown })?.feePerUnit);
  return Number.isFinite(perKb) && perKb > 0 ? Math.min(5_000, Math.max(1, Math.ceil(perKb / 1000))) : 1;
}

export async function getFeeRates(server: string | null, signal?: AbortSignal): Promise<FeeRates> {
  const list = await connection(server).request<unknown[]>('estimateFee', { blocks: [1, 3, 6] }, signal);
  if (!Array.isArray(list) || list.length < 3) throw new Error('The Bitcoin network didn’t say what fees are');
  const [fast, normal, slow] = list.map(rate);
  return { fast, normal: Math.min(normal, fast), slow: Math.min(slow, normal, fast) };
}

/** Send a signed raw transaction to the network; resolves with its txid. */
export async function sendTransaction(server: string | null, hex: string, signal?: AbortSignal): Promise<string> {
  if (!/^([0-9a-f]{2})+$/i.test(hex)) throw new Error('Not a transaction');
  const data = await connection(server).request<{ result?: unknown }>('sendTransaction', { hex }, signal);
  if (!isTxid(data?.result)) throw new Error('The network didn’t take it');
  return data.result;
}

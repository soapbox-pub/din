/**
 * Bitcoin on a Trezor, shared by the Wallet app and `din wallet`: its
 * accounts (BIP-44/49/84/86, one xpub each), finding the ones used,
 * addresses, building a payment from an account's coins, and sending it
 * once the device has signed it. The device is reached through a
 * `TrezorBridge` (src/lib/trezor.ts) and the network through Blockbook
 * (blockbook.ts).
 *
 * Nothing the server says decides where money goes: receiving and change
 * addresses are derived here from the account's xpub (and a receiving one
 * shown on the device to check), the Trezor checks each input's amount
 * against the transaction it spends, and what it signed is read back and
 * compared with what was asked for before it's sent.
 */

import { hex } from '@scure/base';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import type {
  AccountType,
  InputScriptType,
  OutputScriptType,
  TrezorAccount,
  TrezorBridge,
  TrezorDevice,
  TrezorRefTx,
  TrezorSignInput,
  TrezorSignOutput,
  TrezorState,
  TrezorWallet,
  WalletHandle,
} from '@/lib/trezor';
import { addressScript, DUST_LIMIT, MAX_FEE_RATE } from './bitcoin';
import { formatSats } from './bitcoinAmounts';
import { accountUsed, getAccount, getRawTransaction, getUtxos, sendTransaction, type AccountInfo, type AccountUtxo } from './blockbook';

export interface AccountKind {
  type: AccountType;
  purpose: 44 | 49 | 84 | 86;
  /** What it's called in Wallet. */
  label: string;
  /** A line on what it is, for choosing one to add. */
  about: string;
  input: InputScriptType;
  change: OutputScriptType;
  /** A signed input's size, vbytes. */
  inputVbytes: number;
}

/** In the order Wallet lists them: Native SegWit first, as Trezor Suite's default account is. */
export const ACCOUNT_KINDS: readonly AccountKind[] = [
  { type: 'segwit', purpose: 84, label: 'Native SegWit', about: 'bc1q… addresses: low fees, and every wallet can pay them', input: 'SPENDWITNESS', change: 'PAYTOWITNESS', inputVbytes: 68 },
  { type: 'taproot', purpose: 86, label: 'Taproot', about: 'bc1p… addresses: the lowest fees, and more private', input: 'SPENDTAPROOT', change: 'PAYTOTAPROOT', inputVbytes: 57.5 },
  { type: 'nested', purpose: 49, label: 'SegWit', about: '3… addresses, for services that can’t pay bc1 ones', input: 'SPENDP2SHWITNESS', change: 'PAYTOP2SHWITNESS', inputVbytes: 91 },
  { type: 'legacy', purpose: 44, label: 'Legacy', about: '1… addresses: the oldest kind, with the highest fees', input: 'SPENDADDRESS', change: 'PAYTOADDRESS', inputVbytes: 148 },
];

export function accountKind(type: AccountType): AccountKind {
  return ACCOUNT_KINDS.find((k) => k.type === type)!;
}

export function accountPath(type: AccountType, index: number): string {
  return `m/${accountKind(type).purpose}'/0'/${index}'`;
}

/** What to call an account: its own name, or "Bitcoin" (the first Native SegWit one) and its kind and number. */
export function accountName(account: TrezorAccount): string {
  if (account.name) return account.name;
  const number = account.index > 0 ? ` #${account.index + 1}` : '';
  return account.type === 'segwit' ? `Bitcoin${number}` : `Bitcoin ${accountKind(account.type).label}${number}`;
}

/** An account's output descriptor (BIP-380), as Blockbook takes it: both chains, receiving and change. */
export function accountDescriptor(account: Pick<TrezorAccount, 'type' | 'index' | 'xpub'>, fingerprint: string): string {
  const key = `[${fingerprint}/${accountKind(account.type).purpose}h/0h/${account.index}h]${account.xpub}/<0;1>/*`;
  switch (account.type) {
    case 'taproot':
      return `tr(${key})`;
    case 'segwit':
      return `wpkh(${key})`;
    case 'nested':
      return `sh(wpkh(${key}))`;
    case 'legacy':
      return `pkh(${key})`;
  }
}

const accountKeys = new Map<string, HDKey>();

function accountKey(xpub: string): HDKey {
  let key = accountKeys.get(xpub);
  if (!key) {
    key = HDKey.fromExtendedKey(xpub);
    if (key.depth !== 3) throw new Error('That isn’t an account’s key');
    accountKeys.set(xpub, key);
  }
  return key;
}

/** The address at `chain` (0 receiving, 1 change) and `index` of an account, derived here from its xpub. */
export function deriveAddress(account: Pick<TrezorAccount, 'type' | 'xpub'>, chain: 0 | 1, index: number): string {
  const child = accountKey(account.xpub).deriveChild(chain).deriveChild(index);
  const pub = child.publicKey;
  if (!pub) throw new Error('That key can’t make addresses');
  let payment: { address?: string };
  switch (account.type) {
    case 'taproot':
      payment = btc.p2tr(pub.slice(1), undefined, btc.NETWORK);
      break;
    case 'segwit':
      payment = btc.p2wpkh(pub, btc.NETWORK);
      break;
    case 'nested':
      payment = btc.p2sh(btc.p2wpkh(pub, btc.NETWORK), btc.NETWORK);
      break;
    case 'legacy':
      payment = btc.p2pkh(pub, btc.NETWORK);
      break;
  }
  if (!payment.address) throw new Error('That key can’t make addresses');
  return payment.address;
}

/** "m/84'/0'/0'/1/7" → [1, 7], when it's under the account. */
function chainAndIndex(account: TrezorAccount, path: string): [0 | 1, number] | null {
  if (!path.startsWith(`${account.path}/`)) return null;
  const [chain, index, ...rest] = path.slice(account.path.length + 1).split('/');
  if (rest.length || (chain !== '0' && chain !== '1') || !/^\d{1,9}$/.test(index ?? '')) return null;
  return [chain === '0' ? 0 : 1, Number(index)];
}

/**
 * The first address on a chain nothing has been sent to yet: Blockbook
 * says which have been used, and the address is derived here (so a server
 * can't hand out one of its own).
 */
export function nextAddress(account: TrezorAccount, info: AccountInfo, chain: 0 | 1): { address: string; path: string; index: number } {
  let used = -1;
  for (const a of info.addresses) {
    const at = chainAndIndex(account, a.path);
    if (at && at[0] === chain && a.transfers > 0) used = Math.max(used, at[1]);
  }
  const index = used + 1;
  return { address: deriveAddress(account, chain, index), path: `${account.path}/${chain}/${index}`, index };
}

// ---------------------------------------------------------------------------
// Devices and wallets
// ---------------------------------------------------------------------------

/** The device a wallet is on, when it's plugged in. */
export function deviceFor(state: TrezorState | undefined, wallet: TrezorWallet): TrezorDevice | undefined {
  return state?.devices.find((d) => d.deviceId === wallet.deviceId);
}

/** The session to reach a wallet in: the standard one, the hidden one already open, or a new one (its passphrase asked for then). */
export async function sessionFor(bridge: TrezorBridge, device: TrezorDevice, wallet: TrezorWallet): Promise<WalletHandle> {
  if (!wallet.hidden) return 'standard';
  const open = device.sessions.find((s) => s.handle !== 'standard' && s.fingerprint === wallet.fingerprint);
  return open ? open.handle : bridge.openHidden(device.id);
}

/**
 * Check the device holds the wallet the account is from, by deriving the
 * account's key again: after a wipe, or with another passphrase, it won't.
 */
export async function checkAccount(bridge: TrezorBridge, device: TrezorDevice, handle: WalletHandle, wallet: TrezorWallet, account: TrezorAccount): Promise<void> {
  const [key] = await bridge.publicKeys(device.id, handle, [{ path: account.path, scriptType: accountKind(account.type).input }]);
  if (key?.xpub !== account.xpub) {
    throw new Error(
      wallet.hidden
        ? `That passphrase opens a different wallet than “${wallet.name}”. Try again with its passphrase.`
        : `This Trezor doesn’t hold “${wallet.name}” anymore (it was wiped or restored from another backup).`,
    );
  }
}

/** A wallet's master fingerprint from a key derived in it (firmware too old to say: from its parent's). */
async function fingerprintOf(bridge: TrezorBridge, device: TrezorDevice, handle: WalletHandle, rootFingerprint: string | null): Promise<string> {
  if (rootFingerprint && /^[0-9a-f]{8}$/.test(rootFingerprint)) return rootFingerprint;
  const [top] = await bridge.publicKeys(device.id, handle, [{ path: "m/44'", scriptType: 'SPENDADDRESS' }]);
  return (top.fingerprint >>> 0).toString(16).padStart(8, '0');
}

function sortAccounts(accounts: TrezorAccount[]): TrezorAccount[] {
  const order = (a: TrezorAccount) => ACCOUNT_KINDS.findIndex((k) => k.type === a.type);
  return [...accounts].sort((a, b) => order(a) - order(b) || a.index - b.index);
}

/** How opening a wallet is going, for its progress. */
export type OpenProgress = { stage: 'keys' } | { stage: 'accounts'; found: number };

/**
 * Open a wallet on a device: the standard one, or a hidden one (whose
 * passphrase the device asks for), finding its used accounts the way
 * Trezor Suite does (each kind's, in turn, until one has never been used;
 * the first Native SegWit one always), and keep it watch-only.
 */
export async function openWallet(
  bridge: TrezorBridge,
  server: string | null,
  device: TrezorDevice,
  options: { hidden: boolean; existing?: readonly TrezorWallet[]; onProgress?: (progress: OpenProgress) => void },
): Promise<TrezorWallet> {
  if (!device.deviceId || !device.initialized) throw new Error('This Trezor isn’t set up yet');
  const handle = options.hidden ? await bridge.openHidden(device.id) : 'standard';
  options.onProgress?.({ stage: 'keys' });
  const first = await bridge.publicKeys(
    device.id,
    handle,
    ACCOUNT_KINDS.map((k) => ({ path: accountPath(k.type, 0), scriptType: k.input })),
  );
  const fingerprint = await fingerprintOf(bridge, device, handle, first[0]?.rootFingerprint ?? null);
  const key = `${device.deviceId}:${fingerprint}`;
  const existing = options.existing?.find((w) => w.key === key);

  const accounts: TrezorAccount[] = [];
  for (const [i, kind] of ACCOUNT_KINDS.entries()) {
    let xpub = first[i].xpub;
    for (let index = 0; ; index++) {
      const account: TrezorAccount = { type: kind.type, index, path: accountPath(kind.type, index), xpub };
      const used = await accountUsed(server, accountDescriptor(account, fingerprint));
      if (used || (kind.type === 'segwit' && index === 0)) {
        accounts.push(account);
        options.onProgress?.({ stage: 'accounts', found: accounts.length });
      }
      if (!used || index >= 49) break;
      [{ xpub }] = await bridge.publicKeys(device.id, handle, [{ path: accountPath(kind.type, index + 1), scriptType: kind.input }]);
    }
  }
  // What was kept before stays, with its names; what's new is added.
  const merged = [...(existing?.accounts ?? [])];
  for (const a of accounts) if (!merged.some((m) => m.path === a.path)) merged.push(a);
  const wallet: TrezorWallet = {
    key,
    deviceId: device.deviceId,
    fingerprint,
    hidden: options.hidden,
    name: existing?.name ?? (options.hidden ? 'Hidden wallet' : (device.label ?? device.name)),
    model: device.name,
    accounts: sortAccounts(merged),
    labels: existing?.labels ?? {},
    addedAt: existing?.addedAt ?? Date.now(),
  };
  await bridge.saveWallet(wallet);
  return wallet;
}

/** Add a wallet's next account of a kind (the device derives its key), and keep it. */
export async function addAccount(bridge: TrezorBridge, device: TrezorDevice, wallet: TrezorWallet, type: AccountType): Promise<TrezorAccount> {
  const handle = await sessionFor(bridge, device, wallet);
  const index = Math.max(-1, ...wallet.accounts.filter((a) => a.type === type).map((a) => a.index)) + 1;
  const path = accountPath(type, index);
  const [key] = await bridge.publicKeys(device.id, handle, [{ path, scriptType: accountKind(type).input }]);
  if (key.rootFingerprint && key.rootFingerprint !== wallet.fingerprint) {
    throw new Error(wallet.hidden ? 'That passphrase opens a different wallet' : `This Trezor doesn’t hold “${wallet.name}” anymore`);
  }
  const account: TrezorAccount = { type, index, path, xpub: key.xpub };
  await bridge.saveWallet({ ...wallet, accounts: sortAccounts([...wallet.accounts, account]) });
  return account;
}

/**
 * Show the next receiving address on the device, to check it against the
 * one Wallet shows: Trezor derives it itself, so what it shows is the
 * wallet's own.
 */
export async function verifyAddress(bridge: TrezorBridge, device: TrezorDevice, wallet: TrezorWallet, account: TrezorAccount, path: string, expected: string): Promise<void> {
  const handle = await sessionFor(bridge, device, wallet);
  const { address } = await bridge.address(device.id, handle, { path, scriptType: accountKind(account.type).input, show: true });
  if (address !== expected) throw new Error('The Trezor shows a different address. Don’t use this one.');
}

// ---------------------------------------------------------------------------
// Paying from an account
// ---------------------------------------------------------------------------

export interface TrezorPlan {
  inputs: TrezorSignInput[];
  outputs: TrezorSignOutput[];
  /** What the recipient gets. */
  amount: number;
  fee: number;
  /** Back to the account's change address; 0 when it would have been dust. */
  change: number;
  changeAddress?: string;
  /** The coins it spends. */
  spends: AccountUtxo[];
  vsize: number;
}

const outputVbytes = (script: Uint8Array) => 8 + 1 + script.length;

/**
 * The payment of `amount` sats (or everything, `'max'`) to `to` from
 * `utxos` (the account's, or just the ones the user picked) at `feeRate`
 * sat/vB, change to `change`. Spends the largest coins first, as few as
 * cover it; change that would be dust goes to the fee. Throws, saying why,
 * when it can't be paid.
 */
export function planTrezorPayment(options: {
  account: TrezorAccount;
  utxos: readonly AccountUtxo[];
  to: string;
  amount: number | 'max';
  feeRate: number;
  change: { path: string; address: string };
}): TrezorPlan {
  const { account, utxos, to, feeRate, change } = options;
  if (!Number.isFinite(feeRate) || feeRate < 1 || feeRate > MAX_FEE_RATE) throw new Error(`Invalid fee rate: ${feeRate} sat/vB`);
  const recipientScript = addressScript(to);
  if (!recipientScript) throw new Error('That isn’t a Bitcoin address');
  const changeScript = addressScript(change.address);
  if (!changeScript || deriveAddress(account, 1, Number(change.path.split('/').pop())) !== change.address) throw new Error('The change address isn’t the account’s');
  if (utxos.length === 0) throw new Error('There’s nothing to send');
  const kind = accountKind(account.type);
  const overhead = account.type === 'legacy' ? 10 : 10.5;
  const vsize = (inputs: number, scripts: Uint8Array[]) => Math.ceil(overhead + inputs * kind.inputVbytes + scripts.reduce((n, s) => n + outputVbytes(s), 0));
  const feeFor = (inputs: number, scripts: Uint8Array[]) => Math.ceil(vsize(inputs, scripts) * feeRate);
  const total = (list: readonly AccountUtxo[]) => list.reduce((n, u) => n + u.value, 0);
  const sorted = [...utxos].sort((a, b) => b.value - a.value);

  let chosen: AccountUtxo[];
  let amount: number;
  let fee: number;
  let changeValue = 0;
  if (options.amount === 'max') {
    chosen = sorted;
    fee = feeFor(chosen.length, [recipientScript]);
    amount = total(chosen) - fee;
    if (amount < DUST_LIMIT) throw new Error('The balance doesn’t cover the network fee');
  } else {
    amount = options.amount;
    if (!Number.isInteger(amount) || amount < DUST_LIMIT) throw new Error(`The least you can send is ${formatSats(DUST_LIMIT)}`);
    chosen = [];
    fee = 0;
    let covered = false;
    for (const utxo of sorted) {
      chosen.push(utxo);
      const have = total(chosen);
      const withChange = feeFor(chosen.length, [recipientScript, changeScript]);
      if (have - amount - withChange >= DUST_LIMIT) {
        fee = withChange;
        changeValue = have - amount - withChange;
        covered = true;
        break;
      }
      const without = feeFor(chosen.length, [recipientScript]);
      if (have - amount - without >= 0) {
        fee = have - amount;
        covered = true;
        break;
      }
    }
    if (!covered) {
      const need = amount + feeFor(sorted.length, [recipientScript]);
      throw new Error(`Not enough bitcoin: that needs ${formatSats(need)} with the fee, and there’s ${formatSats(total(sorted))}`);
    }
  }

  const inputs: TrezorSignInput[] = chosen.map((u) => {
    if (!u.path.startsWith(`${account.path}/`)) throw new Error('A coin isn’t the account’s');
    // Replaceable (BIP-125), so a stuck payment can be sped up.
    return { path: u.path, txid: u.txid, vout: u.vout, amount: u.value, scriptType: kind.input, sequence: 0xfffffffd };
  });
  const outputs: TrezorSignOutput[] = [{ address: to, amount }];
  if (changeValue > 0) outputs.push({ path: change.path, amount: changeValue, scriptType: kind.change });
  return {
    inputs,
    outputs,
    amount,
    fee,
    change: changeValue,
    changeAddress: changeValue > 0 ? change.address : undefined,
    spends: chosen,
    vsize: vsize(chosen.length, changeValue > 0 ? [recipientScript, changeScript] : [recipientScript]),
  };
}

/** A transaction an input spends, from its raw bytes, as Trezor asks for it. */
export function refTx(txid: string, rawHex: string): TrezorRefTx {
  const raw = btc.RawTx.decode(hex.decode(rawHex));
  return {
    txid,
    version: raw.version,
    lockTime: raw.lockTime,
    inputs: raw.inputs.map((i) => ({ txid: hex.encode(i.txid), vout: i.index, scriptSig: hex.encode(i.finalScriptSig), sequence: i.sequence })),
    outputs: raw.outputs.map((o) => ({ amount: Number(o.amount), script: hex.encode(o.script) })),
  };
}

/**
 * Read back what the Trezor signed and check it's the payment that was
 * planned: the same coins, paying the same amounts to the same scripts.
 * Returns the transaction's id.
 */
export function checkSigned(serializedTx: string, plan: TrezorPlan, to: string): string {
  const tx = btc.Transaction.fromRaw(hex.decode(serializedTx), { allowUnknownOutputs: true, disableScriptCheck: true });
  if (tx.inputsLength !== plan.inputs.length || tx.outputsLength !== plan.outputs.length) throw new Error('The Trezor signed a different transaction');
  for (let i = 0; i < tx.inputsLength; i++) {
    const input = tx.getInput(i);
    if (!input.txid || hex.encode(input.txid) !== plan.inputs[i].txid || input.index !== plan.inputs[i].vout) throw new Error('The Trezor signed a different transaction');
  }
  const expected = [{ script: addressScript(to)!, amount: plan.amount }];
  if (plan.changeAddress) expected.push({ script: addressScript(plan.changeAddress)!, amount: plan.change });
  for (let i = 0; i < tx.outputsLength; i++) {
    const output = tx.getOutput(i);
    if (!output.script || hex.encode(output.script) !== hex.encode(expected[i].script) || output.amount !== BigInt(expected[i].amount)) {
      throw new Error('The Trezor signed a different transaction');
    }
  }
  return tx.id;
}

export type TrezorSendStage = 'preparing' | 'confirm' | 'sending';

/**
 * Pay `amount` sats (or everything) to `to` from an account on a Trezor:
 * the device is checked to hold the account, the account's coins are
 * looked up fresh (or the ones picked, still unspent), the Trezor shows
 * where the money goes and signs once the user confirms on it, and the
 * network gets it. Resolves with the txid once a server took it.
 */
export async function sendFromTrezor(options: {
  bridge: TrezorBridge;
  server: string | null;
  device: TrezorDevice;
  wallet: TrezorWallet;
  account: TrezorAccount;
  to: string;
  amount: number | 'max';
  feeRate: number;
  /** Only these coins, by `txid:vout` (coin control). */
  coins?: readonly string[];
  onStage?: (stage: TrezorSendStage) => void;
}): Promise<{ txid: string; plan: TrezorPlan }> {
  const { bridge, server, device, wallet, account, to } = options;
  options.onStage?.('preparing');
  const handle = await sessionFor(bridge, device, wallet);
  await checkAccount(bridge, device, handle, wallet, account);
  const descriptor = accountDescriptor(account, wallet.fingerprint);
  const [info, all] = await Promise.all([getAccount(server, descriptor, { pageSize: 1 }), getUtxos(server, descriptor)]);
  let utxos = all;
  if (options.coins) {
    const picked = new Set(options.coins);
    utxos = all.filter((u) => picked.has(`${u.txid}:${u.vout}`));
    if (utxos.length !== picked.size) throw new Error('Some of the coins picked have been spent since. Pick them again.');
  }
  const plan = planTrezorPayment({ account, utxos, to, amount: options.amount, feeRate: options.feeRate, change: nextAddress(account, info, 1) });
  const txids = [...new Set(plan.inputs.map((i) => i.txid))];
  const refTxs = await Promise.all(txids.map(async (txid) => refTx(txid, await getRawTransaction(server, txid))));
  options.onStage?.('confirm');
  const { serializedTx } = await bridge.signTx(device.id, handle, { inputs: plan.inputs, outputs: plan.outputs, refTxs, version: 2, lockTime: 0 });
  const txid = checkSigned(serializedTx, plan, to);
  options.onStage?.('sending');
  const accepted = await sendTransaction(server, serializedTx);
  if (accepted.toLowerCase() !== txid) throw new Error('The network took a different transaction than the one signed');
  return { txid, plan };
}

/** Why a Trezor call failed, in words for the user. */
export function trezorFailure(error: unknown): string {
  const message = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error);
  if (/^Cancelled/.test(message)) return 'Cancelled, so nothing was done.';
  return message;
}

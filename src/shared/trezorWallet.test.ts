import { hex } from '@scure/base';
import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TrezorAccount, TrezorBridge, TrezorDevice, TrezorWallet } from '@/lib/trezor';
import { bitcoinQr, parseRecipient } from './bitcoin';
import type { AccountInfo } from './blockbook';
import { accountPath, deriveAddress, nextAddress, openWallet, PaymentUnsent, sendFromTrezor, sendSigned } from './trezorWallet';

// jsdom's Uint8Array isn't Node's, which its Buffers are and the libraries here check for.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
});

const network = vi.hoisted(() => ({
  accountUsed: vi.fn(),
  getAccount: vi.fn(),
  getRawTransaction: vi.fn(),
  getTransaction: vi.fn(),
  getUtxos: vi.fn(),
  sendTransaction: vi.fn(),
}));
vi.mock('./blockbook', () => network);

const master = HDKey.fromMasterSeed(new Uint8Array(32).fill(7));
const xpubAt = (path: string) => master.derive(path).publicExtendedKey;
const account = (type: TrezorAccount['type']): TrezorAccount => ({ type, index: 0, path: accountPath(type, 0), xpub: xpubAt(accountPath(type, 0)) });
const segwit = account('segwit');

const info = (...paths: string[]): AccountInfo => ({
  balance: 0,
  pending: 0,
  txCount: 0,
  addresses: paths.map((path) => ({ address: '', path, transfers: 1, balance: 0 })),
  transactions: [],
  page: 1,
  totalPages: 1,
});

const device = { id: 'usb-1', deviceId: 'D', initialized: true, label: null, name: 'Trezor', sessions: [] } as unknown as TrezorDevice;
const wallet: TrezorWallet = { key: 'D:00000001', deviceId: 'D', fingerprint: '00000001', hidden: false, name: 'Mine', model: 'Trezor', accounts: [segwit], labels: {}, addedAt: 1 };

beforeEach(() => Object.values(network).forEach((f) => f.mockReset()));

describe('the next address', () => {
  const at = (...indexes: number[]) => nextAddress(segwit, info(...indexes.map((i) => `${segwit.path}/1/${i}`)), 1).index;

  it('is the one after the last used', () => {
    expect(at()).toBe(0);
    expect(at(1, 0, 4)).toBe(5);
    expect(at(19)).toBe(20);
    expect(at(0, 20)).toBe(21);
  });

  it('never skips further ahead than a wallet looks, whatever the server says', () => {
    expect(at(999_999)).toBe(0);
    expect(at(20)).toBe(0);
    expect(at(0, 1, 22)).toBe(2);
  });
});

describe('an address’s QR code', () => {
  it.each(['segwit', 'taproot', 'nested', 'legacy'] as const)('scans back to the same %s address', (type) => {
    const address = deriveAddress(account(type), 0, 0);
    const scanned = parseRecipient(bitcoinQr(address))?.address;
    expect(type === 'segwit' || type === 'taproot' ? scanned?.toLowerCase() : scanned).toBe(address);
  });
});

describe('opening a wallet', () => {
  const bridge = (saved: TrezorWallet[]) =>
    ({
      openHidden: async () => 'hidden:1',
      publicKeys: async (_id: string, _handle: string, requests: { path: string }[]) => requests.map((r) => ({ path: r.path, xpub: xpubAt(r.path), rootFingerprint: '00000001' })),
      saveWallet: async (w: TrezorWallet) => void saved.push(w),
    }) as unknown as TrezorBridge;

  it('keeps a hidden one only while it’s connected, unless told to remember it', async () => {
    network.accountUsed.mockResolvedValue(false);
    const saved: TrezorWallet[] = [];
    await openWallet(bridge(saved), null, device, { hidden: true });
    await openWallet(bridge(saved), null, device, { hidden: true, remember: true });
    await openWallet(bridge(saved), null, device, { hidden: false });
    expect(saved.map((w) => [w.hidden, w.temporary ?? false])).toEqual([[true, true], [true, false], [false, false]]);
  });

  it('leaves the standard wallet standard when an empty passphrase opens it, and puts a wrong key right', async () => {
    network.accountUsed.mockResolvedValue(false);
    const saved: TrezorWallet[] = [];
    const existing = { ...wallet, accounts: [{ ...account('taproot'), name: 'Savings', xpub: segwit.xpub }] };
    await openWallet(bridge(saved), null, device, { hidden: true, existing: [existing] });
    expect(saved[0]).toMatchObject({ hidden: false, name: 'Mine' });
    expect(saved[0].temporary).toBeUndefined();
    expect(saved[0].accounts.find((a) => a.type === 'taproot')).toEqual({ ...account('taproot'), name: 'Savings' });
  });
});

describe('sending', () => {
  const to = deriveAddress(account('taproot'), 0, 3);
  const script = (address: string) => btc.OutScript.encode(btc.Address(btc.NETWORK).decode(address));
  /** A signed transaction, hex; its signatures don't matter here. */
  const signed = (inputs: { txid: string; vout: number; sequence?: number }[], outputs: { address: string; amount: number }[]) =>
    hex.encode(
      btc.RawTx.encode({
        version: 2,
        segwitFlag: true,
        inputs: inputs.map((i) => ({ txid: hex.decode(i.txid), index: i.vout, finalScriptSig: new Uint8Array(), sequence: i.sequence ?? 0xffffffff })),
        outputs: outputs.map((o) => ({ amount: BigInt(o.amount), script: script(o.address) })),
        witnesses: inputs.map(() => [new Uint8Array([1])]),
        lockTime: 0,
      }),
    );
  const raw = signed([{ txid: '11'.repeat(32), vout: 0 }], [{ address: deriveAddress(segwit, 0, 0), amount: 100_000 }]);
  const fundingId = btc.Transaction.fromRaw(hex.decode(raw), { disableScriptCheck: true }).id;

  /** A Trezor that signs what it's given. */
  const bridge = {
    publicKeys: async () => [{ xpub: segwit.xpub }],
    signTx: async (_id: string, _handle: string, p: { inputs: { txid: string; vout: number; sequence: number }[]; outputs: { address?: string; amount: number }[] }) => ({
      signatures: [],
      serializedTx: signed(p.inputs, p.outputs.map((o) => ({ address: o.address ?? deriveAddress(segwit, 1, 0), amount: o.amount }))),
    }),
  } as unknown as TrezorBridge;
  const send = () => sendFromTrezor({ bridge, server: null, device, wallet, account: segwit, to, amount: 10_000, feeRate: 2 });

  beforeEach(() => {
    network.getAccount.mockResolvedValue(info());
    network.getUtxos.mockResolvedValue([{ txid: fundingId, vout: 0, value: 100_000, address: '', path: `${segwit.path}/0/0`, confirmations: 1 }]);
    network.getRawTransaction.mockResolvedValue(raw);
  });

  it('counts a payment the network has as sent, though its answer was lost', async () => {
    network.sendTransaction.mockRejectedValue(new Error('took too long'));
    network.getTransaction.mockResolvedValue({});
    const { txid } = await send();
    expect(network.getTransaction).toHaveBeenCalledWith(null, txid);
  });

  it('hands back what was signed when it may not have gone out, to send the same one again', async () => {
    network.sendTransaction.mockRejectedValueOnce(new Error('took too long'));
    network.getTransaction.mockRejectedValue(new Error('not found'));
    const error = await send().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaymentUnsent);
    const { payment } = error as PaymentUnsent;
    network.sendTransaction.mockResolvedValue(payment.txid);
    expect(await sendSigned(null, payment.tx)).toBe(payment.txid);
    expect(network.sendTransaction.mock.calls.map((c) => c[1])).toEqual([payment.tx, payment.tx]);
  });
});

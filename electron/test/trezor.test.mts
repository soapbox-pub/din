// Keeping a Trezor's answers with their questions (electron/trezor.mts),
// against a stand-in for one that speaks protocol v1 over the emulator's
// UDP, and answers every message in turn as Trezor's firmware does.

import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
type Message = { type: string; message: Record<string, unknown> };
interface State {
  devices: { id: string; model: string; deviceId: string | null; busy: boolean; prompt: { kind: string; word?: number; pick?: number; columns?: number } | null }[];
  wallets: { key: string; temporary?: boolean; labels: Record<string, string> }[];
}

// jsdom's Uint8Array isn't Node's, which its Buffers are and the libraries here check for.
vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor as Uint8ArrayConstructor;
});

const electron = vi.hoisted(() => ({ handlers: new Map<string, unknown>(), userData: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => electron.userData },
  BrowserWindow: class {
    constructor() {
      throw new Error('no USB here');
    }
  },
  ipcMain: { handle: (channel: string, handler: unknown) => void electron.handlers.set(channel, handler) },
  session: { fromPartition: () => ({ protocol: { handle() {} }, webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {}, on() {} }) },
}));
vi.mock('../bluetooth.mts', () => ({
  BluetoothGone: class extends Error {},
  bluetoothTrezors: async () => [],
  onBluetoothChanged: () => () => {},
  openTrezorGatt: async () => {
    throw new Error('no Bluetooth here');
  },
}));

const FEATURES = { major_version: 1, minor_version: 13, patch_version: 1, device_id: 'FAKE', initialized: true, model: '1' };
const HARDENED = 0x80000000;
const invoke = (channel: string, ...args: unknown[]) => (electron.handlers.get(`trezor:${channel}`) as Handler)({}, ...args);

async function loadCodec() {
  const base = '@trezor/protobuf/lib/definitions/';
  const { ProtobufManager } = await import('@trezor/protobuf/lib/manager.js');
  const modules = await Promise.all(['options_pb', 'messages_pb', 'messages-common_pb', 'messages-management_pb', 'messages-bitcoin_pb', 'messages-thp_pb'].map((m) => import(/* @vite-ignore */ `${base}${m}.js`)));
  const manager = ProtobufManager();
  manager.load(modules);
  return manager as { encode(name: string, data: Record<string, unknown>): { messageType: number; message: Buffer }; decode(type: number, data: Uint8Array): Message };
}

/** A Trezor: `on` says what it answers to each message, by type; what isn't in it answers as firmware would. */
async function fakeTrezor(on: Record<string, (message: Record<string, unknown>) => [string, Record<string, unknown>][]>) {
  const { encode, decode } = await loadCodec();
  const socket = dgram.createSocket('udp4');
  const heard: string[] = [];
  let partial: { type: number; length: number; body: Buffer; port: number } | null = null;
  const say = (port: number, name: string, data: Record<string, unknown>) => {
    const { messageType, message } = encode(name, data);
    const full = Buffer.alloc(8 + message.length);
    full.write('##');
    full.writeUInt16BE(messageType, 2);
    full.writeUInt32BE(message.length, 4);
    Buffer.from(message).copy(full, 8);
    for (let at = 0; at < full.length; at += 63) {
      const packet = Buffer.alloc(64);
      packet[0] = 0x3f;
      full.copy(packet, 1, at, at + 63);
      socket.send(packet, port, '127.0.0.1');
    }
  };
  const answers: Record<string, (message: Record<string, unknown>) => [string, Record<string, unknown>][]> = {
    Cancel: () => [['Failure', { code: 'Failure_ActionCancelled' }]],
    Ping: (m) => [['Success', { message: m.message }]],
    Initialize: () => [['Features', { ...FEATURES, session_id: '01' }]],
    GetFeatures: () => [['Features', FEATURES]],
    GetPublicKey: (m) => [publicKey(m.address_n as number[])],
    ...on,
  };
  socket.on('message', (packet, from) => {
    if (packet.toString('latin1') === 'PINGPING') return void socket.send('PONGPONG', from.port, '127.0.0.1');
    if (partial) partial.body = Buffer.concat([partial.body, packet.subarray(1)]);
    else partial = { type: packet.readUInt16BE(3), length: packet.readUInt32BE(5), body: packet.subarray(9), port: from.port };
    if (partial.body.length < partial.length) return;
    const { type, message } = decode(partial.type, partial.body.subarray(0, partial.length));
    partial = null;
    heard.push(type);
    for (const [name, data] of answers[type]?.(message) ?? []) say(from.port, name, data);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { port: socket.address().port, heard, close: () => socket.close() };
}

function publicKey(path: number[]): [string, Record<string, unknown>] {
  return [
    'PublicKey',
    {
      node: { depth: path.length, fingerprint: 1, child_num: path.at(-1) ?? 0, chain_code: '00'.repeat(32), public_key: `02${'11'.repeat(32)}` },
      xpub: `key at ${path.map((n) => (n >= HARDENED ? `${n - HARDENED}'` : n)).join('/')}`,
      root_fingerprint: 0xabcdef01,
    },
  ];
}

const request = (p: string) => ({ path: p, scriptType: 'SPENDWITNESS' });
const ID = 'emulator';

describe('a Trezor over protocol v1', () => {
  let trezor: Awaited<ReturnType<typeof fakeTrezor>>;

  async function plugIn(on: Parameters<typeof fakeTrezor>[0]) {
    trezor = await fakeTrezor(on);
    process.env.DIN_TREZOR_EMULATOR = String(trezor.port);
    const { registerTrezorHandlers } = await import('../trezor.mts');
    registerTrezorHandlers({ assertShellSender: () => {}, sendToShell: () => {} });
    await vi.waitFor(async () => {
      const { devices } = (await invoke('state')) as State;
      expect(devices[0]).toMatchObject({ deviceId: 'FAKE', busy: false });
    });
  }
  const device = async () => ((await invoke('state')) as State).devices[0];

  beforeEach(() => {
    vi.resetModules();
    electron.handlers.clear();
    electron.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'din-trezor-'));
  });
  afterEach(() => {
    trezor.close();
    delete process.env.DIN_TREZOR_EMULATOR;
    fs.rmSync(electron.userData, { recursive: true, force: true });
  });

  it('knows a Model One, which only says it’s a “1”', async () => {
    await plugIn({});
    expect((await device()).model).toBe('T1B1');
  });

  it('gives the right keys after Cancel is pressed twice', async () => {
    await plugIn({ WipeDevice: () => [['ButtonRequest', { code: 'ButtonRequest_WipeDevice' }]], ButtonAck: () => [] });
    const wiping = invoke('wipe', ID);
    const stopped = expect(wiping).rejects.toThrow('Cancelled');
    await vi.waitFor(async () => expect((await device()).prompt?.kind).toBe('button'));
    await Promise.all([invoke('cancel', ID), invoke('cancel', ID)]);
    await stopped;
    const keys = (await invoke('publicKeys', ID, 'standard', [request("m/84'/0'/0'"), request("m/86'/0'/0'")])) as { xpub: string }[];
    expect(keys.map((k) => k.xpub)).toEqual(["key at 84'/0'/0'", "key at 86'/0'/0'"]);
    expect(trezor.heard.filter((m) => m === 'Cancel')).toHaveLength(2); // Finding its protocol, and this.
  });

  it('gives the right keys after Cancel crosses the answer on its way', async () => {
    let confirming = false;
    await plugIn({
      LockDevice: () => [['ButtonRequest', { code: 'ButtonRequest_Other' }]],
      ButtonAck: () => [],
      // The user confirmed just before: the call's own answer, then Cancel's.
      Cancel: () => [...(confirming ? [['Success', {}] as [string, Record<string, unknown>]] : []), ['Failure', { code: 'Failure_ActionCancelled' }]],
    });
    confirming = true;
    const locking = invoke('lock', ID).catch(() => {});
    await vi.waitFor(async () => expect((await device()).prompt?.kind).toBe('button'));
    await invoke('cancel', ID);
    await locking;
    const [key] = (await invoke('publicKeys', ID, 'standard', [request("m/86'/0'/3'")])) as { xpub: string }[];
    expect(key.xpub).toBe("key at 86'/0'/3'");
  });

  it('refuses a key for another path, and has the right one next time', async () => {
    let wrong = true;
    await plugIn({
      GetPublicKey: (m) => {
        const answer = publicKey(wrong ? [HARDENED + 84, HARDENED, HARDENED + 7] : (m.address_n as number[]));
        wrong = false;
        return [answer];
      },
    });
    await expect(invoke('publicKeys', ID, 'standard', [request("m/84'/0'/0'")])).rejects.toThrow('different key');
    const [key] = (await invoke('publicKeys', ID, 'standard', [request("m/84'/0'/0'")])) as { xpub: string }[];
    expect(key.xpub).toBe("key at 84'/0'/0'");
  });

  it('recovers by the grid, saying which word and pick it is at', async () => {
    const typed: string[] = [];
    const ask = (n: number): [string, Record<string, unknown>] => ['WordRequest', { type: n % 4 === 3 ? 'WordRequestType_Matrix6' : 'WordRequestType_Matrix9' }];
    let at = 0;
    await plugIn({
      RecoveryDevice: (m) => {
        expect(m).toMatchObject({ word_count: 12, input_method: 'Matrix' });
        return [ask(0)];
      },
      WordAck: (m) => {
        typed.push(m.word as string);
        at += m.word === '\b' ? -1 : 1;
        return at === 5 ? [['Success', {}]] : [ask(at)];
      },
    });
    const recovering = invoke('recover', ID, { check: true, wordCount: 12 });
    const press = async (position: string, word: number, pick: number) => {
      await vi.waitFor(async () => expect((await device()).prompt).toMatchObject({ kind: 'matrix', word, pick, columns: pick === 4 ? 2 : 3 }));
      await invoke('answer', ID, { position });
    };
    await press('7', 1, 1);
    await press('back', 1, 2);
    await press('1', 1, 1);
    await press('2', 1, 2);
    await press('3', 1, 3);
    await press('9', 1, 4);
    await press('5', 2, 1);
    await recovering;
    expect(typed).toEqual(['7', '\b', '1', '2', '3', '9', '5']);
  });

  it('keeps a hidden wallet off the disk until it is remembered, and its labels through a save', async () => {
    await plugIn({});
    const wallet = { key: 'FAKE:abcdef01', deviceId: 'FAKE', fingerprint: 'abcdef01', hidden: true, name: 'Hidden wallet', model: 'Trezor', accounts: [], labels: {}, addedAt: 1, temporary: true };
    const file = path.join(electron.userData, 'trezor.json');
    await invoke('saveWallet', wallet);
    await invoke('setLabel', wallet.key, 'bc1qexample', 'Rent');
    expect(((await invoke('state')) as State).wallets).toMatchObject([{ key: wallet.key, temporary: true, labels: { bc1qexample: 'Rent' } }]);
    expect(fs.existsSync(file)).toBe(false);
    await invoke('saveWallet', { ...wallet, temporary: false });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).wallets).toMatchObject([{ key: wallet.key, labels: { bc1qexample: 'Rent' } }]);
  });
});

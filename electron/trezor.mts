// Trezor hardware wallets (din.system.trezor, for the Wallet app in
// src/apps/wallet/, and window.dinos.trezor for `din wallet`), behind the
// `trezor:*` channels. Types in src/lib/trezor.ts.
//
// A Trezor can be talked to by one program at a time, so main is the one:
// the Wallet window and the Assistant's commands both go through here, and
// their calls take turns (one queue per device), so neither cuts into the
// other's exchange with it.
//
// How the bytes get there:
//
//   - A Trezor plugged in by USB is reached with WebUSB, which only a page
//     has: a hidden window of its own (trezor-usb-preload.cjs), in an
//     in-memory session that can see Trezors and nothing else, with no
//     Node, no network and nothing to navigate to. Main sends it packets to
//     write and asks it for the ones read. Linux lets the user's programs
//     open the device by Trezor's udev rules (os/configuration.nix).
//   - A Trezor Safe 7 paired in Settings -> Bluetooth (where BlueZ's own
//     pairing is confirmed) is reached over Bluetooth LE, through BlueZ's
//     GATT objects (bluetooth.mts): 244-byte packets written to one
//     characteristic and notified on another.
//   - Trezor's emulator, for trying this out without one, over UDP on
//     127.0.0.1, only when DIN_TREZOR_EMULATOR names its port
//     (`DIN_TREZOR_EMULATOR=21324`).
//
// On top of these, one of Trezor's two protocols: v1 (64-byte packets,
// `?##` and the message's type and length, then its protobuf bytes), which
// every Trezor before the Safe 7 speaks, or THP (trezor-thp.mts), encrypted
// and paired, which the Safe 7 speaks over USB and Bluetooth alike. A USB
// Trezor is asked in v1 first; a THP one answers that v1 isn't its
// protocol. Pairing over THP shows a code on the Trezor for the user to type
// into Din, once; Din keeps the credential it gets for it
// (userData/trezor-pairings.json) and connects with that from then on.
// Over THP every wallet is a session of its own on one channel, made with
// its passphrase, and what isn't about a wallet goes in the seedless one.
//
// The messages are from @trezor/protobuf (MIT), loaded the first time a
// Trezor is used. The rest is Din's own: no Trezor Connect, whose license
// doesn't allow it.
//
// What the device asks of the host in the middle of a call (a PIN on a
// Model One's scrambled grid, a passphrase, a recovery's grid, or just
// "look at the device") is pushed in the device's `prompt`, and answered
// with `trezor:answer` by whichever window shows it. A device's screen
// and buttons are where the user confirms what it does: nothing here signs
// or changes the device without them.
//
// The wallets the user has opened are kept here too, watch-only
// (userData/trezor.json: their accounts' xpubs, names and labels, never a
// key), so `din wallet` can show balances with the device unplugged. A hidden
// wallet's only while its Trezor is connected, in memory, unless the user has
// it remembered.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { BluetoothGone, bluetoothTrezors, onBluetoothChanged, openTrezorGatt } from './bluetooth.mts';
import {
  codeEntryCode,
  cpaceHost,
  publicKeyOf,
  sha256,
  ThpChannel,
  ThpTransportError,
  type PairingState,
  type ThpCredential,
} from './trezor-thp.mts';

// ---------------------------------------------------------------------------
// Types (mirrored in src/lib/trezor.ts)
// ---------------------------------------------------------------------------

type InputScriptType = 'SPENDADDRESS' | 'SPENDP2SHWITNESS' | 'SPENDWITNESS' | 'SPENDTAPROOT';
type OutputScriptType = 'PAYTOADDRESS' | 'PAYTOP2SHWITNESS' | 'PAYTOWITNESS' | 'PAYTOTAPROOT';

type Prompt =
  /** `standard`: a passphrase typed on it now is the standard wallet's, which is empty. */
  | { kind: 'button'; code: string; standard?: boolean }
  | { kind: 'pin'; type: string }
  | { kind: 'passphrase'; onDevice: boolean }
  /**
   * A Model One's recovery: the next choice on the grid its screen
   * scrambles, `pick` 1 to 4 of the backup's `word`th word. The last pick's
   * grid has two columns.
   */
  | { kind: 'matrix'; word: number; pick: number; columns: 2 | 3 }
  /** Pairing over THP: the six digits the Trezor shows, typed into Din. */
  | { kind: 'pairing' };

type Answer = { pin: string } | { passphrase: string } | { passphraseOnDevice: true } | { position: string } | { code: string } | { cancel: true };

type Connection = 'usb' | 'bluetooth' | 'emulator';

interface DeviceInfo {
  id: string;
  emulator: boolean;
  connection: Connection;
  /** False for a Trezor paired over Bluetooth that isn't connected now. */
  connected: boolean;
  /** Its protocol, once Din has talked to it: v1, or THP (the Safe 7). */
  protocol: 'v1' | 'thp' | null;
  /** Over THP, whether Din is paired with it (and may connect without asking). */
  pairing: PairingState | null;
  model: string;
  name: string;
  label: string | null;
  deviceId: string | null;
  firmware: string | null;
  bootloader: boolean;
  initialized: boolean;
  pinProtection: boolean;
  passphraseProtection: boolean;
  passphraseOnDevice: boolean;
  passphraseAlwaysOnDevice: boolean;
  unlocked: boolean | null;
  needsBackup: boolean;
  noBackup: boolean;
  backupType: string | null;
  autoLockDelayMs: number | null;
  safetyChecks: string | null;
  busy: boolean;
  prompt: Prompt | null;
  error: string | null;
  /** The wallets open on it: each session's handle, and its master fingerprint once a key's been derived in it. */
  sessions: { handle: string; fingerprint: string | null }[];
}

interface SavedAccount {
  type: 'taproot' | 'segwit' | 'nested' | 'legacy';
  index: number;
  path: string;
  xpub: string;
  name?: string;
}

interface SavedWallet {
  key: string;
  deviceId: string;
  fingerprint: string;
  hidden: boolean;
  name: string;
  model: string;
  accounts: SavedAccount[];
  labels: Record<string, string>;
  addedAt: number;
  /** Kept only in memory, while its Trezor is connected (a hidden wallet, unless the user has it remembered). */
  temporary?: boolean;
}

interface TrezorState {
  devices: DeviceInfo[];
  wallets: SavedWallet[];
  server: string | null;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

interface Message {
  type: string;
  message: Record<string, unknown>;
}

interface Codec {
  encode(name: string, data: Record<string, unknown>): { messageType: number; message: Buffer };
  decode(type: number, data: Uint8Array): Message;
}

let codecLoad: Promise<Codec> | null = null;

/** Trezor's messages, loaded the first time one is needed (not with Din). */
function codec(): Promise<Codec> {
  codecLoad ??= (async () => {
    const base = '@trezor/protobuf/lib/definitions/';
    const [{ ProtobufManager }, ...modules] = await Promise.all([
      import('@trezor/protobuf/lib/manager.js'),
      import(`${base}options_pb.js`),
      import(`${base}messages_pb.js`),
      import(`${base}messages-common_pb.js`),
      import(`${base}messages-management_pb.js`),
      import(`${base}messages-bitcoin_pb.js`),
      import(`${base}messages-thp_pb.js`),
    ]);
    const manager = ProtobufManager();
    manager.load(modules);
    return manager as Codec;
  })();
  codecLoad.catch(() => {
    codecLoad = null;
  });
  return codecLoad;
}

// ---------------------------------------------------------------------------
// Links: a way to write and read the device's 64-byte packets
// ---------------------------------------------------------------------------

const PACKET = 64;

interface Link {
  write(packet: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array>;
  close(): Promise<void>;
}

class Unplugged extends Error {
  constructor() {
    super('The Trezor was unplugged');
  }
}

/** Write a message as protocol v1's packets. */
async function writeMessage(link: Link, type: number, body: Uint8Array): Promise<void> {
  const full = Buffer.alloc(8 + body.length);
  full.write('##', 0, 'latin1');
  full.writeUInt16BE(type, 2);
  full.writeUInt32BE(body.length, 4);
  Buffer.from(body).copy(full, 8);
  for (let at = 0; at < full.length; at += PACKET - 1) {
    const packet = Buffer.alloc(PACKET);
    packet[0] = 0x3f;
    full.copy(packet, 1, at, at + PACKET - 1);
    await link.write(packet);
  }
}

/** The biggest message a Trezor sends (a signed transaction's piece is far smaller). */
const MAX_MESSAGE = 1024 * 1024;

async function readMessage(link: Link): Promise<{ type: number; body: Uint8Array }> {
  let first: Uint8Array;
  // Anything before a message's start (a stray ping's answer) is skipped.
  for (;;) {
    first = await link.read();
    if (first.length >= 9 && first[0] === 0x3f && first[1] === 0x23 && first[2] === 0x23) break;
  }
  const head = Buffer.from(first);
  const type = head.readUInt16BE(3);
  const length = head.readUInt32BE(5);
  if (length > MAX_MESSAGE) throw new Error('The Trezor sent a message too big to be one');
  const body = Buffer.alloc(length);
  let have = head.copy(body, 0, 9, Math.min(head.length, 9 + length));
  while (have < length) {
    const next = Buffer.from(await link.read());
    if (next[0] !== 0x3f) throw new Error('The Trezor sent something that isn’t a message');
    have += next.copy(body, have, 1, Math.min(next.length, 1 + length - have));
  }
  return { type, body };
}

// ---- USB, by WebUSB in a hidden window ----

const USB_PARTITION = 'din-trezor-usb';
const USB_ORIGIN = 'app://trezor-usb';
const USB_PRELOAD = path.join(import.meta.dirname, 'trezor-usb-preload.cjs');
/** Trezor's USB ids: the firmware's and the bootloader's (SatoshiLabs' pid.codes). */
const TREZOR_USB = [
  { vendorId: 0x1209, productId: 0x53c1 },
  { vendorId: 0x1209, productId: 0x53c0 },
];

interface UsbDevice {
  id: string;
  serialNumber: string;
  productName: string;
  bootloader: boolean;
}

function isTrezorUsb(device: { vendorId?: number; productId?: number }): boolean {
  return TREZOR_USB.some((t) => t.vendorId === device.vendorId && t.productId === device.productId);
}

let usbSession: Electron.Session | null = null;

function trezorUsbSession(): Electron.Session {
  if (usbSession) return usbSession;
  const ses = session.fromPartition(USB_PARTITION);
  // Its one page, an empty one: the preload does the work.
  void ses.protocol.handle('app', (request) =>
    new URL(request.url).origin === USB_ORIGIN
      ? new Response('<!doctype html><meta charset="utf-8"><title>Trezor</title>', {
          headers: { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'" },
        })
      : new Response(null, { status: 404 }),
  );
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith(`${USB_ORIGIN}/`) }));
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler((_contents, permission, origin) => permission === 'usb' && origin === USB_ORIGIN);
  // Trezors, and nothing else plugged in, are this page's to see.
  ses.setDevicePermissionHandler(
    (details) => details.deviceType === 'usb' && details.origin === USB_ORIGIN && isTrezorUsb(details.device as { vendorId?: number; productId?: number }),
  );
  ses.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  ses.on('will-download', (event) => event.preventDefault());
  usbSession = ses;
  return ses;
}

/** The hidden window that holds Trezors plugged in by USB, started when one is first asked about. */
class UsbHost {
  private win: BrowserWindow | null = null;
  private loading: Promise<void> | null = null;
  private next = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  onChanged: () => void = () => {};

  private start(): Promise<void> {
    if (this.loading) return this.loading;
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        webgl: false,
        spellcheck: false,
        backgroundThrottling: false,
        session: trezorUsbSession(),
        preload: USB_PRELOAD,
      },
    });
    this.win = win;
    const contents = win.webContents;
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.ipc.on('trezor-usb:reply', (_event, reply: { id?: unknown; ok?: unknown; value?: unknown; error?: unknown }) => {
      const waiting = typeof reply?.id === 'number' ? this.pending.get(reply.id) : undefined;
      if (!waiting) return;
      this.pending.delete(reply.id as number);
      if (reply.ok === true) waiting.resolve(reply.value);
      else waiting.reject(String(reply.error).includes('gone') ? new Unplugged() : new Error(String(reply.error)));
    });
    contents.ipc.on('trezor-usb:changed', () => this.onChanged());
    contents.once('render-process-gone', () => this.stopped());
    win.once('closed', () => this.stopped());
    this.loading = contents.loadURL(`${USB_ORIGIN}/`).catch((error: unknown) => {
      this.stopped();
      throw error;
    });
    return this.loading;
  }

  private stopped(): void {
    this.win = null;
    this.loading = null;
    for (const waiting of this.pending.values()) waiting.reject(new Unplugged());
    this.pending.clear();
    this.onChanged();
  }

  async request(op: 'list' | 'open' | 'write' | 'read' | 'close', ...args: unknown[]): Promise<unknown> {
    await this.start();
    const contents = this.win?.webContents;
    if (!contents || contents.isDestroyed()) throw new Unplugged();
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      contents.send('trezor-usb:request', { id, op, args });
    });
  }

  async list(): Promise<UsbDevice[]> {
    const list = await this.request('list');
    return Array.isArray(list)
      ? list.flatMap((d: Partial<UsbDevice>) =>
          typeof d?.id === 'string'
            ? [{ id: d.id, serialNumber: String(d.serialNumber ?? ''), productName: String(d.productName ?? ''), bootloader: d.bootloader === true }]
            : [],
        )
      : [];
  }

  link(id: string): Link {
    return {
      write: async (packet) => void (await this.request('write', id, packet)),
      read: async () => {
        const data = await this.request('read', id);
        if (!(data instanceof Uint8Array)) throw new Error('The Trezor sent nothing');
        return data;
      },
      close: async () => void (await this.request('close', id).catch(() => {})),
    };
  }

  /** Whether the window is running (and so knows what's plugged in). */
  get running(): boolean {
    return this.win !== null;
  }

  stop(): void {
    this.win?.destroy();
  }
}

// ---- The emulator, over UDP ----

const EMULATOR_ID = 'emulator';

function emulatorPort(): number | null {
  const value = process.env.DIN_TREZOR_EMULATOR;
  if (!value) return null;
  const port = Number(value.replace(/^127\.0\.0\.1:/, ''));
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

class UdpLink implements Link {
  private socket = dgram.createSocket('udp4');
  private queue: Buffer[] = [];
  private waiting: { resolve: (packet: Buffer) => void; reject: (error: Error) => void } | null = null;
  private closed = false;
  private port: number;

  constructor(port: number) {
    this.port = port;
    this.socket.on('message', (packet) => {
      if (this.waiting) {
        const { resolve } = this.waiting;
        this.waiting = null;
        resolve(packet);
      } else this.queue.push(packet);
    });
    this.socket.on('error', () => void this.close());
  }

  write(packet: Uint8Array): Promise<void> {
    if (this.closed) return Promise.reject(new Unplugged());
    return new Promise((resolve, reject) => this.socket.send(packet, this.port, '127.0.0.1', (error) => (error ? reject(error) : resolve())));
  }

  read(): Promise<Uint8Array> {
    if (this.queue.length) return Promise.resolve(this.queue.shift()!);
    if (this.closed) return Promise.reject(new Unplugged());
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  /** Whether the emulator answers its ping, within a second. */
  async ping(): Promise<boolean> {
    if (this.waiting) return true;
    this.queue = [];
    await this.write(Buffer.from('PINGPING'));
    const answer = await Promise.race([this.read(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000).unref())]);
    if (answer === null) {
      this.waiting = null;
      return false;
    }
    return Buffer.from(answer).toString('latin1') === 'PONGPONG';
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.waiting?.reject(new Unplugged());
    this.waiting = null;
    try {
      this.socket.close();
    } catch {
      // Closed already.
    }
  }
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

/** A THP Trezor Din isn't paired with, noticed but not asked for anything yet. */
class NeedsPairing extends Error {
  constructor() {
    super('Din isn’t paired with this Trezor yet');
  }
}

class Cancelled extends Error {
  constructor() {
    super('Cancelled');
  }
}

class TrezorFailure extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** What a Trezor says when it fails, in words for the user. */
function failureMessage(code: string, message: string): string {
  if (code === 'Failure_ActionCancelled' || code === 'Failure_PinCancelled') return 'Cancelled on the Trezor';
  if (code === 'Failure_PinInvalid') return 'That PIN is wrong';
  if (code === 'Failure_PinMismatch') return 'The PINs didn’t match';
  if (code === 'Failure_NotInitialized') return 'This Trezor isn’t set up yet';
  if (code === 'Failure_DataError' && /forbidden key path/i.test(message)) return 'The Trezor won’t use that path while its safety checks are on';
  return message || code;
}

interface Device {
  id: string;
  emulator: boolean;
  connection: Connection;
  link: Link | null;
  usbId: string | null;
  /** Its BlueZ object, over Bluetooth. */
  bluetoothPath: string | null;
  /** Whether Bluetooth has it connected (always true for the others). */
  connected: boolean;
  /** What it's called in Bluetooth, before its features say. */
  bluetoothName: string | null;
  protocol: 'v1' | 'thp' | null;
  /** Over THP, the open channel; its sessions are numbered 1 to 255, 0 being the seedless one. */
  thp: ThpChannel | null;
  /** The THP session this call is in. */
  active: number;
  nextSession: number;
  /** Over THP, Din isn't paired with it: it pairs when the user asks for something. */
  needsPairing: boolean;
  /** Whether this call may pair (one the user asked for, not reading a Trezor just noticed). */
  mayPair: boolean;
  features: Record<string, unknown> | null;
  queue: Promise<unknown>;
  busy: boolean;
  prompt: Prompt | null;
  answer: ((answer: Answer) => void) | null;
  /** Mid-call and waiting on the device, which a Cancel message interrupts. */
  onDevice: boolean;
  /** The one Cancel this call sent alongside what it was doing, being written; its reply is read off by `settle`. */
  cancelling: Promise<void> | null;
  /** Each wallet's session on the device, by Din's handle for it ('standard', 'hidden:1'…). */
  sessions: Map<string, string>;
  /** The handle whose session the device is in. */
  current: string | null;
  /** Each session's wallet, by its master fingerprint. */
  fingerprints: Map<string, string>;
  nextHidden: number;
  error: string | null;
}

const devices = new Map<string, Device>();
const usb = new UsbHost();
let sendToShell: (channel: string, payload?: unknown) => void = () => {};

function newDevice(id: string, connection: Connection, usbId: string | null, bluetoothPath: string | null = null): Device {
  return {
    id,
    emulator: connection === 'emulator',
    connection,
    link: null,
    usbId,
    bluetoothPath,
    connected: true,
    bluetoothName: null,
    protocol: null,
    thp: null,
    active: 0,
    nextSession: 1,
    needsPairing: false,
    mayPair: true,
    features: null,
    queue: Promise.resolve(),
    busy: false,
    prompt: null,
    answer: null,
    onDevice: false,
    cancelling: null,
    sessions: new Map(),
    current: null,
    fingerprints: new Map(),
    nextHidden: 1,
    error: null,
  };
}

const str = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const bool = (value: unknown): boolean => value === true;

function modelName(features: Record<string, unknown> | null): string {
  const model = str(features?.model);
  if (model === '1') return 'Trezor Model One';
  if (model === 'T') return 'Trezor Model T';
  return model ? `Trezor ${model}` : 'Trezor';
}

/** The internal models of Trezors that don't say theirs, by the model they do (a Model One's firmware says only that). */
const INTERNAL_MODELS: Record<string, string> = { '1': 'T1B1', T: 'T2T1' };

function describe(device: Device): DeviceInfo {
  const f = device.features;
  const version = f && typeof f.major_version === 'number' ? `${f.major_version}.${f.minor_version}.${f.patch_version}` : null;
  const capabilities = Array.isArray(f?.capabilities) ? (f.capabilities as unknown[]) : [];
  const name = modelName(f);
  return {
    id: device.id,
    emulator: device.emulator,
    connection: device.connection,
    connected: device.connected,
    protocol: device.protocol,
    // The handshake says "paired" even when the credential lets Din connect
    // without the Trezor asking.
    pairing: device.thp?.open
      ? device.thp.state === 'paired' && device.thp.credentialUsed?.autoconnect
        ? 'autoconnect'
        : device.thp.state
      : device.needsPairing
        ? 'unpaired'
        : null,
    model: str(f?.internal_model) ?? INTERNAL_MODELS[str(f?.model) ?? ''] ?? str(f?.model) ?? 'unknown',
    name: device.emulator ? `${name} (emulator)` : name,
    label: str(f?.label) ?? (f ? null : device.bluetoothName),
    deviceId: str(f?.device_id),
    firmware: bool(f?.bootloader_mode) ? null : version,
    bootloader: bool(f?.bootloader_mode),
    initialized: bool(f?.initialized),
    pinProtection: bool(f?.pin_protection),
    passphraseProtection: bool(f?.passphrase_protection),
    passphraseOnDevice: capabilities.includes('Capability_PassphraseEntry'),
    passphraseAlwaysOnDevice: bool(f?.passphrase_always_on_device),
    unlocked: typeof f?.unlocked === 'boolean' ? f.unlocked : null,
    needsBackup: bool(f?.needs_backup),
    noBackup: bool(f?.no_backup),
    backupType: str(f?.backup_type),
    autoLockDelayMs: typeof f?.auto_lock_delay_ms === 'number' ? f.auto_lock_delay_ms : null,
    safetyChecks: str(f?.safety_checks),
    busy: device.busy,
    prompt: device.prompt,
    error: device.error,
    sessions: [...new Set([...device.sessions.keys(), ...device.fingerprints.keys()])].map((handle) => ({ handle, fingerprint: device.fingerprints.get(handle) ?? null })),
  };
}

/** Its sessions are gone (a new wallet, a wipe, a lock): passphrases are asked for again. */
function resetSessions(device: Device): void {
  device.sessions.clear();
  device.fingerprints.clear();
  device.current = null;
}

let pushTimer: NodeJS.Timeout | null = null;

/** Tell the shell (and Wallet) what changed, once per tick however much did. */
function changed(): void {
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    void snapshot().then((state) => sendToShell('trezor:changed', state));
  }, 0);
}

async function snapshot(): Promise<TrezorState> {
  const store = await readStore();
  return { devices: [...devices.values()].map(describe), wallets: [...store.wallets, ...temporaryWallets], server: store.server };
}

function setPrompt(device: Device, prompt: Prompt | null): void {
  device.prompt = prompt;
  changed();
}

/** A Trezor's packets over Bluetooth. */
const BLE_PACKET = 244;

/**
 * Open the device's link, and over THP its channel: paired, or pairing now
 * (which asks the user for the code on the Trezor's screen).
 */
async function openLink(device: Device): Promise<Link> {
  if (device.link) return device.link;
  if (device.connection === 'emulator') {
    const port = emulatorPort();
    if (!port) throw new Unplugged();
    device.link = new UdpLink(port);
  } else if (device.connection === 'bluetooth') {
    if (!device.bluetoothPath) throw new BluetoothGone();
    device.link = await openTrezorGatt(device.bluetoothPath);
    device.connected = true;
  } else {
    if (!device.usbId) throw new Unplugged();
    await usb.request('open', device.usbId);
    device.link = usb.link(device.usbId);
  }
  const link = device.link;
  try {
    // A Trezor over Bluetooth speaks only THP; over USB, a v1 Trezor answers
    // v1 and a THP one says it isn't its protocol.
    if (device.connection === 'bluetooth') device.protocol = 'thp';
    else if (device.protocol === null) device.protocol = (await speaksV1(link)) ? 'v1' : 'thp';
    // Opened again after something went wrong: what it said to that is read off first.
    else if (device.protocol === 'v1') await withTimeout(drain(device), SETTLE_MS);
    changed();
    if (device.protocol === 'thp') await openChannel(device, link);
  } catch (error) {
    closeLink(device);
    throw error;
  }
  return link;
}

function closeLink(device: Device): void {
  if (device.thp) device.thp.close();
  else void device.link?.close();
  device.thp = null;
  device.link = null;
  device.active = 0;
  resetSessions(device);
}

async function speaksV1(link: Link): Promise<boolean> {
  const { encode, decode } = await codec();
  const { messageType, message } = encode('Cancel', {});
  await writeMessage(link, messageType, message);
  const { type, body } = await readMessage(link);
  const response = decode(type, body);
  return !(response.type === 'Failure' && response.message.code === 'Failure_InvalidProtocol');
}

/** Send a message over the open link, without waiting for its answer. */
async function transmit(device: Device, name: string, data: Record<string, unknown>): Promise<void> {
  const { encode } = await codec();
  const { messageType, message } = encode(name, data);
  if (device.thp) await device.thp.send(device.active, messageType, message);
  else if (device.link) await writeMessage(device.link, messageType, message);
  else throw new Unplugged();
}

/** The Trezor's next message (over THP, in the session this call is in). */
async function receive(device: Device): Promise<Message> {
  const { decode } = await codec();
  if (device.thp) {
    for (;;) {
      const reply = await device.thp.receiveMessage();
      if (reply.session === device.active) return decode(reply.type, reply.body);
    }
  }
  if (!device.link) throw new Unplugged();
  const { type, body } = await readMessage(device.link);
  return decode(type, body);
}

async function exchange(device: Device, name: string, data: Record<string, unknown>): Promise<Message> {
  await openLink(device);
  await transmit(device, name, data);
  return receive(device);
}

// ---- Keeping answers with their questions ----
//
// Neither protocol says which message an answer is to: they're matched by
// their order alone. A Cancel sent alongside a call has an answer of its
// own, and a call given up halfway leaves its answer unread; either would be
// taken for the next call's, and every answer after it for the one before.
// So after either, a Ping with a random text goes out, and everything up to
// its echo is dropped. A Trezor that doesn't echo is connected to afresh.

const SETTLE_MS = 5000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The Trezor didn’t answer')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Read off whatever answers are left over. */
async function drain(device: Device): Promise<void> {
  const text = randomBytes(8).toString('hex');
  device.active = 0;
  await transmit(device, 'Ping', { message: text });
  for (;;) {
    const reply = await receive(device);
    if (reply.type === 'Success' && reply.message.message === text) return;
  }
}

/** Send Cancel alongside what the device is doing: once a call, however often it's asked for. */
function sendCancel(device: Device): Promise<void> {
  device.cancelling ??= transmit(device, 'Cancel', {});
  return device.cancelling;
}

/** After a call that sent a Cancel, leave no answer behind for the next one. */
async function settle(device: Device): Promise<void> {
  const sent = device.cancelling;
  if (!sent) return;
  try {
    if (device.link) await withTimeout(sent.then(() => drain(device)), SETTLE_MS);
    else await sent.catch(() => {});
  } catch {
    forget(device);
  } finally {
    device.cancelling = null;
  }
}

// ---- THP: the channel, pairing, and sessions ----

const hex = (value: unknown): Buffer => {
  if (typeof value !== 'string' || !/^([0-9a-f]{2})*$/i.test(value)) throw new Error('The Trezor sent a malformed message');
  return Buffer.from(value, 'hex');
};

function expectType(message: Message, type: string): Message {
  if (message.type !== type) throw new Error(`The Trezor answered ${message.type} where Din expected ${type}`);
  return message;
}

/** CodeEntry, the one pairing method Din offers (a code the Trezor shows, typed into Din). */
const CODE_ENTRY = 2;

async function openChannel(device: Device, link: Link): Promise<void> {
  const channel = new ThpChannel(link, device.connection === 'bluetooth' ? BLE_PACKET : PACKET);
  device.thp = channel;
  device.active = 0;
  await channel.allocate();
  const pairings = await readPairings();
  // A locked Trezor asks for its PIN on its own screen before it finishes.
  const slow = setTimeout(() => setPrompt(device, { kind: 'button', code: 'ButtonRequest_PinEntry' }), 1500);
  let state: PairingState;
  try {
    state = await channel.handshake(pairings, true);
  } finally {
    clearTimeout(slow);
    setPrompt(device, null);
  }
  changed();
  device.needsPairing = state === 'unpaired';
  if (state === 'unpaired') {
    // Only when the user asked for something of it, not on noticing it.
    if (!device.mayPair) throw new NeedsPairing();
    await pair(device, channel);
    device.needsPairing = false;
    return;
  }
  const pairing = pairings.find((p) => p === channel.credentialUsed);
  // Paired, the Trezor asks on its screen whether to connect, every time
  // until it's allowed to connect by itself: asked once.
  if (state === 'paired' && pairing && !pairing.autoconnectAsked) {
    try {
      const response = expectType(
        await call(device, 'ThpCredentialRequest', {
          host_static_public_key: publicKeyOf(channel.hostPrivateKey).toString('hex'),
          autoconnect: true,
          credential: pairing.credential,
        }),
        'ThpCredentialResponse',
      );
      await updatePairing(pairing, { credential: hex(response.message.credential).toString('hex'), autoconnect: true, autoconnectAsked: true });
    } catch (error) {
      if (!(error instanceof TrezorFailure)) throw error;
      await updatePairing(pairing, { autoconnectAsked: true });
    }
  }
  expectType(await call(device, 'ThpEndRequest', {}), 'ThpEndResponse');
}

/** Pair with a Trezor over THP: it shows a code, the user types it into Din, and CPace checks it both ways. */
async function pair(device: Device, channel: ThpChannel): Promise<void> {
  if (!channel.properties?.pairingMethods.includes(CODE_ENTRY)) throw new Error('This Trezor can’t pair by code, the way Din pairs');
  expectType(
    await call(device, 'ThpPairingRequest', { host_name: (os.hostname() || 'Din').slice(0, 64), app_name: 'Din' }),
    'ThpPairingRequestApproved',
  );
  const commitment = expectType(await call(device, 'ThpSelectMethod', { selected_pairing_method: 'CodeEntry' }), 'ThpCodeEntryCommitment');
  const challenge = randomBytes(16);
  const cpace = expectType(await call(device, 'ThpCodeEntryChallenge', { challenge: challenge.toString('hex') }), 'ThpCodeEntryCpaceTrezor');
  const answer = await waitForAnswer(device, { kind: 'pairing' });
  setPrompt(device, null);
  const code = 'code' in answer && typeof answer.code === 'string' ? answer.code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) {
    // Off the Trezor's screen too (cancelExchange ends in Cancelled).
    await cancelExchange(device);
    throw new Cancelled();
  }
  const { publicKey, tag } = cpaceHost(code, channel.handshakeHash, hex(cpace.message.cpace_trezor_public_key));
  let secretMessage: Message;
  try {
    secretMessage = await call(device, 'ThpCodeEntryCpaceHostTag', { cpace_host_public_key: publicKey.toString('hex'), tag: tag.toString('hex') });
  } catch (error) {
    if (error instanceof TrezorFailure) throw new Error('That isn’t the code on the Trezor', { cause: error });
    throw error;
  }
  const secret = hex(expectType(secretMessage, 'ThpCodeEntrySecret').message.secret);
  if (!sha256(secret).equals(hex(commitment.message.commitment)) || codeEntryCode(channel.handshakeHash, secret, challenge) !== code) {
    throw new Error('The Trezor’s pairing didn’t check out: something between Din and the Trezor may be tampering with it');
  }
  const issued = expectType(
    await call(device, 'ThpCredentialRequest', { host_static_public_key: publicKeyOf(channel.hostPrivateKey).toString('hex') }),
    'ThpCredentialResponse',
  );
  const pairing: Pairing = {
    trezorPublicKey: hex(issued.message.trezor_static_public_key).toString('hex'),
    hostPrivateKey: channel.hostPrivateKey.toString('hex'),
    credential: hex(issued.message.credential).toString('hex'),
    autoconnect: false,
    autoconnectAsked: false,
    deviceId: null,
    pairedAt: Date.now(),
  };
  await addPairing(pairing);
  expectType(await call(device, 'ThpEndRequest', {}), 'ThpEndResponse');
  channel.state = 'paired';
  channel.credentialUsed = pairing;
  changed();
}

/**
 * Over THP, a wallet is a session of its own, made with its passphrase
 * (THP has no PassphraseRequest: Din asks first, or the Trezor does on its
 * screen); what isn't about a wallet goes in the seedless session 0.
 */
async function thpSession(device: Device, wallet: string | null): Promise<void> {
  device.active = 0;
  if (!device.features) {
    device.features = expectType(await call(device, 'GetFeatures', {}), 'Features').message;
    await notePairing(device);
  }
  if (wallet === null) return;
  let id = device.sessions.get(wallet);
  if (!id) {
    const session = device.nextSession;
    device.nextSession = session >= 255 ? 1 : session + 1;
    // Set to have passphrases typed on it only, it refuses any from here,
    // even the standard wallet's empty one: it asks for that too.
    const always = bool(device.features.passphrase_always_on_device);
    let data: Record<string, unknown> = always ? { on_device: true } : { passphrase: '' };
    if (wallet !== 'standard' && !always) {
      const onDevice = describe(device).passphraseOnDevice;
      const answer = await waitForAnswer(device, { kind: 'passphrase', onDevice });
      if ('passphraseOnDevice' in answer && onDevice) data = { on_device: true };
      else if ('passphrase' in answer && isPassphrase(answer.passphrase)) data = { passphrase: answer.passphrase.normalize('NFKD') };
      else {
        setPrompt(device, null);
        throw new Cancelled();
      }
    }
    setPrompt(device, data.on_device ? passphrasePrompt(wallet === 'standard') : null);
    // Numbers come round again after 255: whoever had this one has it no more.
    for (const [handle, number] of device.sessions) if (number === String(session)) device.sessions.delete(handle);
    device.active = session;
    device.current = wallet;
    device.onDevice = true;
    try {
      expectType(await call(device, 'ThpCreateNewSession', data), 'Success');
    } catch (error) {
      device.current = null;
      throw error;
    } finally {
      device.onDevice = false;
    }
    id = String(session);
    device.sessions.set(wallet, id);
  }
  device.active = Number(id);
  device.current = wallet;
}

/** A passphrase a Trezor may take, in bytes as it counts them; one with a lower limit (50, on older firmware) says so itself. */
const MAX_PASSPHRASE = 128;

function isPassphrase(value: unknown): value is string {
  return typeof value === 'string' && Buffer.byteLength(value.normalize('NFKD')) <= MAX_PASSPHRASE;
}

const passphrasePrompt = (standard: boolean): Prompt => ({ kind: 'button', code: 'ButtonRequest_PassphraseEntry', ...(standard ? { standard } : {}) });

function waitForAnswer(device: Device, prompt: Prompt): Promise<Answer> {
  return new Promise((resolve) => {
    device.answer = (answer) => {
      device.answer = null;
      resolve(answer);
    };
    setPrompt(device, prompt);
  });
}

/**
 * Send a message and go through what the device asks on the way to its
 * answer: buttons, the PIN, a passphrase, a recovery's grid, entropy. The
 * standard wallet's passphrase is the empty one, answered here.
 */
async function call(device: Device, name: string, data: Record<string, unknown> = {}): Promise<Message> {
  let response = await exchange(device, name, data);
  /** How many picks of a recovery the Trezor has taken: four to a word. */
  let picks = 0;
  for (;;) {
    const m = response.message;
    switch (response.type) {
      case 'ButtonRequest': {
        const code = str(m.code) ?? 'ButtonRequest_Other';
        setPrompt(device, code === 'ButtonRequest_PassphraseEntry' ? passphrasePrompt(device.current === 'standard') : { kind: 'button', code });
        device.onDevice = true;
        try {
          response = await exchange(device, 'ButtonAck', {});
        } finally {
          device.onDevice = false;
        }
        continue;
      }
      case 'PinMatrixRequest': {
        const answer = await waitForAnswer(device, { kind: 'pin', type: str(m.type) ?? 'PinMatrixRequestType_Current' });
        if ('pin' in answer && /^[1-9]{1,50}$/.test(answer.pin)) response = await exchange(device, 'PinMatrixAck', { pin: answer.pin });
        else response = await cancelExchange(device);
        continue;
      }
      case 'PassphraseRequest': {
        if (device.current === 'standard') {
          response = await exchange(device, 'PassphraseAck', { passphrase: '' });
          continue;
        }
        const onDevice = describe(device).passphraseOnDevice;
        const answer = await waitForAnswer(device, { kind: 'passphrase', onDevice });
        if ('passphraseOnDevice' in answer && onDevice) {
          setPrompt(device, passphrasePrompt(false));
          device.onDevice = true;
          try {
            response = await exchange(device, 'PassphraseAck', { on_device: true });
          } finally {
            device.onDevice = false;
          }
        } else if ('passphrase' in answer && isPassphrase(answer.passphrase)) {
          response = await exchange(device, 'PassphraseAck', { passphrase: answer.passphrase.normalize('NFKD') });
        } else response = await cancelExchange(device);
        continue;
      }
      case 'WordRequest': {
        // Words typed here (Plain) are never asked for, and never taken.
        if (m.type !== 'WordRequestType_Matrix9' && m.type !== 'WordRequestType_Matrix6') {
          response = await cancelExchange(device);
          continue;
        }
        const answer = await waitForAnswer(device, { kind: 'matrix', word: Math.floor(picks / 4) + 1, pick: (picks % 4) + 1, columns: m.type === 'WordRequestType_Matrix6' ? 2 : 3 });
        if ('position' in answer && /^[1-9]$/.test(answer.position)) {
          picks++;
          response = await exchange(device, 'WordAck', { word: answer.position });
        } else if ('position' in answer && answer.position === 'back') {
          // One pick back, or at a word's start, the whole word before it.
          picks = picks % 4 ? picks - 1 : Math.max(0, picks - 4);
          response = await exchange(device, 'WordAck', { word: '\b' });
        } else response = await cancelExchange(device);
        continue;
      }
      case 'EntropyRequest':
        response = await exchange(device, 'EntropyAck', { entropy: randomBytes(32).toString('hex') });
        continue;
      case 'Failure': {
        setPrompt(device, null);
        const code = str(m.code) ?? 'Failure_FirmwareError';
        throw new TrezorFailure(code, failureMessage(code, str(m.message) ?? ''));
      }
      default:
        setPrompt(device, null);
        return response;
    }
  }
}

async function cancelExchange(device: Device): Promise<Message> {
  setPrompt(device, null);
  const response = await exchange(device, 'Cancel', {});
  if (response.type === 'Failure') throw new Cancelled();
  return response;
}

function forget(device: Device): void {
  dropTemporaryWallets(str(device.features?.device_id));
  closeLink(device);
  device.features = null;
  device.answer?.({ cancel: true });
  device.prompt = null;
}

/**
 * Run `work` on the device when it's free, in `wallet`'s session (null for
 * what isn't about a wallet: settings, setup). One at a time per device.
 */
function run<T>(id: unknown, wallet: string | null, work: (device: Device) => Promise<T>, options: { mayPair?: boolean } = {}): Promise<T> {
  if (typeof id !== 'string') return Promise.reject(new Error('Not a Trezor'));
  const device = devices.get(id);
  if (!device) return Promise.reject(new Error('That Trezor isn’t plugged in'));
  if (wallet !== null && wallet !== 'standard' && !device.sessions.has(wallet) && !/^hidden:\d+$/.test(wallet)) {
    return Promise.reject(new Error('That wallet isn’t open on the Trezor anymore; open it again'));
  }
  const turn = device.queue.then(async () => {
    device.busy = true;
    device.error = null;
    device.mayPair = options.mayPair !== false;
    changed();
    try {
      await openLink(device);
      if (device.thp) await thpSession(device, wallet);
      else if (!device.features || (wallet !== null && device.current !== wallet)) {
        const handle = wallet ?? device.current ?? 'standard';
        const sessionId = device.sessions.get(handle);
        const features = await call(device, 'Initialize', sessionId ? { session_id: sessionId } : {});
        device.features = expectType(features, 'Features').message;
        device.current = handle;
        const id = str(features.message.session_id);
        if (id) device.sessions.set(handle, id);
      }
      return await work(device);
    } catch (error) {
      // Gone, or its channel is (the Trezor restarted, or dropped it): the
      // next call connects afresh.
      if (error instanceof Unplugged || error instanceof BluetoothGone || error instanceof ThpTransportError || (device.thp && !device.thp.open)) {
        forget(device);
      } else if (error instanceof TrezorFailure) {
        // It keeps only so many sessions: this one is made again next time.
        if (error.code === 'Failure_ThpUnallocatedSession' && wallet !== null) {
          device.sessions.delete(wallet);
          device.fingerprints.delete(wallet);
        }
      } else if (device.link && !(error instanceof Cancelled)) {
        // Given up halfway, with the Trezor still at it.
        void sendCancel(device).catch(() => {});
      }
      throw error;
    } finally {
      await settle(device);
      device.busy = false;
      device.prompt = null;
      changed();
    }
  });
  device.queue = turn.catch(() => {});
  return turn;
}

/** Read the device's features again after something changed them. */
async function refreshFeatures(device: Device): Promise<void> {
  const features = expectType(await call(device, 'GetFeatures', {}), 'Features');
  device.features = features.message;
}

// ---- Who's plugged in ----

let scanning: Promise<void> | null = null;
let emulatorLink: UdpLink | null = null;

async function scanEmulator(): Promise<void> {
  const port = emulatorPort();
  if (!port) return;
  const known = devices.get(EMULATOR_ID);
  if (known?.busy) return;
  emulatorLink ??= new UdpLink(port);
  const alive = await emulatorLink.ping().catch(() => false);
  if (alive && !known) {
    const device = newDevice(EMULATOR_ID, 'emulator', null);
    devices.set(EMULATOR_ID, device);
    void run(EMULATOR_ID, null, async () => {}, { mayPair: false }).catch(() => {});
  } else if (!alive && known && !known.busy) {
    forget(known);
    devices.delete(EMULATOR_ID);
  }
}

async function scanUsb(): Promise<void> {
  const list = await usb.list().catch(() => [] as UsbDevice[]);
  const present = new Set(list.map((d) => d.id));
  for (const device of devices.values()) {
    if (device.connection !== 'usb' || present.has(device.usbId ?? '')) continue;
    forget(device);
    devices.delete(device.id);
  }
  for (const d of list) {
    if ([...devices.values()].some((device) => device.usbId === d.id)) continue;
    const device = newDevice(d.id, 'usb', d.id);
    devices.set(d.id, device);
    // Its features, so the list says what it is.
    void run(d.id, null, async () => {}, { mayPair: false }).catch((error: unknown) => {
      if (error instanceof NeedsPairing) return;
      device.error = error instanceof Error ? error.message : String(error);
      changed();
    });
  }
}

/**
 * Trezors paired in Settings -> Bluetooth: listed whether or not they're
 * connected now, and read once Bluetooth connects them (or the user asks
 * for one, which connects it).
 */
async function scanBluetooth(): Promise<void> {
  const list = (await bluetoothTrezors().catch(() => null)) ?? [];
  const present = new Map(list.map((d) => [`bt:${d.address}`, d]));
  for (const device of devices.values()) {
    if (device.connection !== 'bluetooth' || present.has(device.id)) continue;
    forget(device);
    devices.delete(device.id);
  }
  for (const [id, d] of present) {
    let device = devices.get(id);
    const known = !!device;
    if (!device) {
      device = newDevice(id, 'bluetooth', null, d.path);
      devices.set(id, device);
    }
    device.bluetoothPath = d.path;
    device.bluetoothName = d.name;
    const was = known && device.connected;
    device.connected = d.connected;
    if (!d.connected && device.link && !device.busy) forget(device);
    if (d.connected && !was && !device.features && !device.busy) {
      const it = device;
      void run(id, null, async () => {}, { mayPair: false }).catch((error: unknown) => {
        if (error instanceof NeedsPairing) return;
        it.error = error instanceof Error ? error.message : String(error);
        changed();
      });
    }
  }
}

let bluetoothWatched = false;

function scan(): Promise<void> {
  if (!bluetoothWatched) {
    bluetoothWatched = true;
    onBluetoothChanged(() => void scanBluetooth().then(() => changed()));
  }
  scanning ??= Promise.all([scanUsb(), scanEmulator(), scanBluetooth()])
    .then(() => changed())
    .finally(() => {
      scanning = null;
    });
  return scanning;
}

usb.onChanged = () => void scan();

/** The emulator has no plug to tell us it went: it's pinged while anyone's looking. */
let lastAsked = 0;
const WATCH_MS = 5 * 60_000;
let emulatorTimer: NodeJS.Timeout | null = null;

function watch(): void {
  lastAsked = Date.now();
  if (emulatorPort() && !emulatorTimer) {
    emulatorTimer = setInterval(() => {
      if (Date.now() - lastAsked > WATCH_MS) {
        clearInterval(emulatorTimer!);
        emulatorTimer = null;
        return;
      }
      void scanEmulator().then(() => changed());
    }, 2000);
    emulatorTimer.unref();
  }
}

// ---------------------------------------------------------------------------
// What's asked of a device
// ---------------------------------------------------------------------------

const HARDENED = 0x80000000;

/** "m/84'/0'/0'/0/5" as Trezor's address_n. */
function parsePath(value: unknown): number[] {
  if (typeof value !== 'string' || !/^m(\/\d{1,10}'?)*$/.test(value)) throw new Error(`Not a derivation path: ${String(value)}`);
  return value
    .split('/')
    .slice(1)
    .map((part) => {
      const hardened = part.endsWith("'");
      const n = Number(hardened ? part.slice(0, -1) : part);
      if (!Number.isInteger(n) || n >= HARDENED) throw new Error(`Not a derivation path: ${value}`);
      return hardened ? (n + HARDENED) >>> 0 : n;
    });
}

const INPUT_TYPES: readonly InputScriptType[] = ['SPENDADDRESS', 'SPENDP2SHWITNESS', 'SPENDWITNESS', 'SPENDTAPROOT'];
const OUTPUT_TYPES: readonly OutputScriptType[] = ['PAYTOADDRESS', 'PAYTOP2SHWITNESS', 'PAYTOWITNESS', 'PAYTOTAPROOT'];

function inputType(value: unknown): InputScriptType {
  if (!INPUT_TYPES.includes(value as InputScriptType)) throw new Error(`Not a script type: ${String(value)}`);
  return value as InputScriptType;
}

function isHex(value: unknown, bytes?: number): value is string {
  return typeof value === 'string' && /^([0-9a-f]{2})*$/i.test(value) && (bytes === undefined || value.length === bytes * 2);
}

function sats(value: unknown): string {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,16}$/.test(text) || BigInt(text) > 2_100_000_000_000_000n) throw new Error(`Not an amount: ${String(value)}`);
  return text;
}

function uint32(value: unknown, fallback?: number): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`Not a number the transaction can carry: ${String(value)}`);
  return value;
}

function walletHandle(value: unknown): string {
  if (value === 'standard' || (typeof value === 'string' && /^hidden:\d+$/.test(value))) return value;
  throw new Error('Not a wallet');
}

interface PublicKeyRequest {
  path: string;
  scriptType: InputScriptType;
}

async function publicKeys(device: Device, requests: unknown) {
  if (!Array.isArray(requests) || requests.length === 0 || requests.length > 40) throw new Error('Ask for 1 to 40 keys');
  const out = [];
  for (const request of requests as PublicKeyRequest[]) {
    const path = parsePath(request?.path);
    const response = await call(device, 'GetPublicKey', {
      address_n: path,
      coin_name: 'Bitcoin',
      script_type: inputType(request?.scriptType),
      show_display: false,
      ignore_xpub_magic: true,
    });
    const node = (expectType(response, 'PublicKey').message.node ?? {}) as Record<string, unknown>;
    // An account's addresses all come from this key: be sure it's the one asked for.
    if (node.depth !== path.length || node.child_num !== (path.at(-1) ?? 0)) throw new Error('The Trezor gave a different key than the one asked for');
    const root = response.message.root_fingerprint;
    const rootFingerprint = typeof root === 'number' ? (root >>> 0).toString(16).padStart(8, '0') : null;
    if (rootFingerprint && device.current) device.fingerprints.set(device.current, rootFingerprint);
    out.push({
      path: request.path,
      xpub: String(response.message.xpub),
      rootFingerprint,
      depth: Number(node.depth),
      childNum: Number(node.child_num),
      fingerprint: Number(node.fingerprint),
      chainCode: String(node.chain_code),
      publicKey: String(node.public_key),
    });
  }
  return out;
}

interface SignInput {
  path: string;
  txid: string;
  vout: number;
  amount: number | string;
  scriptType: InputScriptType;
  sequence?: number;
}

type SignOutput = { address: string; amount: number | string } | { path: string; amount: number | string; scriptType: OutputScriptType };

interface RefTx {
  txid: string;
  version: number;
  lockTime: number;
  inputs: { txid: string; vout: number; scriptSig: string; sequence: number }[];
  outputs: { amount: number | string; script: string }[];
}

function trezorInput(input: SignInput) {
  if (!isHex(input?.txid, 32)) throw new Error('Not a transaction id');
  return {
    address_n: parsePath(input.path),
    prev_hash: input.txid.toLowerCase(),
    prev_index: uint32(input.vout),
    amount: sats(input.amount),
    script_type: inputType(input.scriptType),
    sequence: uint32(input.sequence, 0xfffffffd),
  };
}

function trezorOutput(output: SignOutput) {
  if ('path' in output) {
    if (!OUTPUT_TYPES.includes(output.scriptType)) throw new Error(`Not a script type: ${String(output.scriptType)}`);
    return { address_n: parsePath(output.path), amount: sats(output.amount), script_type: output.scriptType };
  }
  if (typeof output?.address !== 'string' || !/^[a-zA-Z0-9]{14,90}$/.test(output.address)) throw new Error('Not an address');
  return { address: output.address, amount: sats(output.amount), script_type: 'PAYTOADDRESS' };
}

function checkRefTx(tx: RefTx): RefTx {
  if (!isHex(tx?.txid, 32) || !Array.isArray(tx.inputs) || !Array.isArray(tx.outputs)) throw new Error('Not a previous transaction');
  for (const input of tx.inputs) if (!isHex(input?.txid, 32) || !isHex(input.scriptSig)) throw new Error('Not a previous transaction');
  for (const output of tx.outputs) if (!isHex(output?.script)) throw new Error('Not a previous transaction');
  return tx;
}

/**
 * Sign a transaction: Trezor's exchange, where it asks for each input and
 * output (and those of the transactions they spend) and shows the user
 * where the money goes before it signs anything.
 */
async function signTx(device: Device, params: unknown) {
  const p = params as { inputs?: unknown; outputs?: unknown; refTxs?: unknown; version?: unknown; lockTime?: unknown };
  if (!Array.isArray(p?.inputs) || !p.inputs.length || !Array.isArray(p.outputs) || !p.outputs.length || !Array.isArray(p.refTxs)) {
    throw new Error('A transaction needs inputs, outputs and the transactions its inputs spend');
  }
  const inputs = (p.inputs as SignInput[]).map(trezorInput);
  const outputs = (p.outputs as SignOutput[]).map(trezorOutput);
  const refs = new Map((p.refTxs as RefTx[]).map((tx) => [checkRefTx(tx).txid.toLowerCase(), tx]));
  const version = uint32(p.version, 2);
  const lockTime = uint32(p.lockTime, 0);

  const signatures: string[] = [];
  const serialized: string[] = [];
  let response = await call(device, 'SignTx', {
    inputs_count: inputs.length,
    outputs_count: outputs.length,
    coin_name: 'Bitcoin',
    version,
    lock_time: lockTime,
    serialize: true,
  });
  for (;;) {
    if (response.type !== 'TxRequest') throw new Error(`The Trezor answered ${response.type} while signing`);
    const m = response.message;
    const part = (m.serialized ?? {}) as { signature_index?: unknown; signature?: unknown; serialized_tx?: unknown };
    if (isHex(part.serialized_tx) && part.serialized_tx) serialized.push(part.serialized_tx);
    if (typeof part.signature_index === 'number' && isHex(part.signature)) signatures[part.signature_index] = part.signature;
    if (m.request_type === 'TXFINISHED') break;
    const details = (m.details ?? {}) as { request_index?: unknown; tx_hash?: unknown };
    const index = typeof details.request_index === 'number' ? details.request_index : 0;
    const hash = isHex(details.tx_hash, 32) ? details.tx_hash.toLowerCase() : null;
    const ref = hash ? refs.get(hash) : null;
    if (hash && !ref) throw new Error(`The Trezor asked for a transaction it wasn’t given (${hash})`);
    const at = <T,>(list: readonly T[]): T => {
      const item = list[index];
      if (item === undefined) throw new Error('The Trezor asked for something that isn’t in the transaction');
      return item;
    };
    switch (m.request_type) {
      case 'TXINPUT':
        response = ref
          ? await call(device, 'TxAckPrevInput', {
              tx: { input: (({ txid, vout, scriptSig, sequence }) => ({ prev_hash: txid, prev_index: uint32(vout), script_sig: scriptSig, sequence: uint32(sequence) }))(at(ref.inputs)) },
            })
          : await call(device, 'TxAckInput', { tx: { input: at(inputs) } });
        break;
      case 'TXOUTPUT':
        response = ref
          ? await call(device, 'TxAckPrevOutput', { tx: { output: (({ amount, script }) => ({ amount: sats(amount), script_pubkey: script }))(at(ref.outputs)) } })
          : await call(device, 'TxAckOutput', { tx: { output: at(outputs) } });
        break;
      case 'TXMETA':
        if (!ref) throw new Error('The Trezor asked about a transaction it wasn’t given');
        response = await call(device, 'TxAckPrevMeta', {
          tx: { version: uint32(ref.version), lock_time: uint32(ref.lockTime), inputs_count: ref.inputs.length, outputs_count: ref.outputs.length, extra_data_len: 0 },
        });
        break;
      default:
        throw new Error(`The Trezor asked for ${String(m.request_type)}, which Din doesn’t send`);
    }
  }
  return { signatures, serializedTx: serialized.join('') };
}

const MAX_MESSAGE_TEXT = 1024;

function messageText(value: unknown): string {
  if (typeof value !== 'string' || !value || Buffer.byteLength(value) > MAX_MESSAGE_TEXT) throw new Error(`A message is 1 to ${MAX_MESSAGE_TEXT} bytes of text`);
  return Buffer.from(value, 'utf8').toString('hex');
}

const SAFETY_CHECKS = ['Strict', 'PromptTemporarily'];
const BACKUP_TYPES = ['Bip39', 'Slip39_Single_Extendable', 'Slip39_Basic_Extendable', 'Slip39_Advanced_Extendable'];

function settingsMessage(value: unknown): Record<string, unknown> {
  const s = (value ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if ('label' in s) {
    if (typeof s.label !== 'string' || [...s.label].length > 32) throw new Error('A name is up to 32 characters');
    out.label = s.label;
  }
  if ('usePassphrase' in s) out.use_passphrase = s.usePassphrase === true;
  if ('passphraseAlwaysOnDevice' in s) out.passphrase_always_on_device = s.passphraseAlwaysOnDevice === true;
  if ('autoLockDelayMs' in s) {
    const ms = s.autoLockDelayMs;
    if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 60_000 || ms > 2_147_483_647) throw new Error('Auto-lock is a minute or more');
    out.auto_lock_delay_ms = ms;
  }
  if ('safetyChecks' in s) {
    if (!SAFETY_CHECKS.includes(s.safetyChecks as string)) throw new Error('Safety checks are Strict or PromptTemporarily');
    out.safety_checks = s.safetyChecks;
  }
  if (!Object.keys(out).length) throw new Error('No settings to change');
  return out;
}

// ---------------------------------------------------------------------------
// The wallets kept watch-only
// ---------------------------------------------------------------------------

interface Store {
  version: 1;
  server: string | null;
  wallets: SavedWallet[];
}

const storeFile = () => path.join(app.getPath('userData'), 'trezor.json');
let storeCache: Store | null = null;
let storeLoad: Promise<Store> | null = null;
let storeWrites: Promise<void> = Promise.resolve();

/**
 * Hidden wallets the user hasn't had remembered: nothing on disk says they
 * exist, and they go when their Trezor does.
 */
let temporaryWallets: SavedWallet[] = [];

function dropTemporaryWallets(deviceId: string | null): void {
  if (deviceId) temporaryWallets = temporaryWallets.filter((w) => w.deviceId !== deviceId);
}

async function readStore(): Promise<Store> {
  if (storeCache) return storeCache;
  storeLoad ??= loadStore();
  const loaded = await storeLoad;
  storeCache ??= loaded;
  return storeCache;
}

async function loadStore(): Promise<Store> {
  let text: string;
  try {
    text = await fsp.readFile(storeFile(), 'utf8');
  } catch {
    return { version: 1, server: null, wallets: [] };
  }
  let data: Partial<Store> | null = null;
  try {
    data = JSON.parse(text) as Partial<Store> | null;
  } catch {
    // Set aside below.
  }
  const listed = Array.isArray(data?.wallets) ? data.wallets : null;
  const wallets = (listed ?? []).filter(isWallet);
  // What can't be read is set aside, not written over: it has the user's labels.
  if (!listed || wallets.length < listed.length) await fsp.copyFile(storeFile(), `${storeFile()}.unreadable`).catch(() => {});
  return { version: 1, server: typeof data?.server === 'string' ? localServer(data.server) : null, wallets };
}

async function writeStore(next: Store): Promise<void> {
  storeCache = next;
  // One at a time: they share a temporary file.
  const turn = storeWrites.then(async () => {
    const file = storeFile();
    const temp = `${file}.${process.pid}.tmp`;
    await fsp.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await fsp.rename(temp, file);
  });
  storeWrites = turn.catch(() => {});
  await turn;
  changed();
}

// ---- THP pairings ----
//
// What lets Din connect to a Trezor it's paired with over THP without
// pairing again: the key Din made for it and the credential it issued.
// Neither unlocks the wallet (the Trezor's PIN and buttons still guard
// that), but they're the pairing, so they're kept apart from the wallets,
// readable only by the user (userData/trezor-pairings.json).

interface Pairing extends ThpCredential {
  /** Asked once whether it may connect without asking, whatever the answer. */
  autoconnectAsked: boolean;
  /** Its device id, once its features are read. */
  deviceId: string | null;
  pairedAt: number;
}

const pairingsFile = () => path.join(app.getPath('userData'), 'trezor-pairings.json');
let pairingsCache: Pairing[] | null = null;
const HEX32 = /^[0-9a-f]{64}$/;

function isPairing(value: unknown): value is Pairing {
  const p = value as Pairing;
  return (
    !!p &&
    typeof p.trezorPublicKey === 'string' &&
    HEX32.test(p.trezorPublicKey) &&
    typeof p.hostPrivateKey === 'string' &&
    HEX32.test(p.hostPrivateKey) &&
    typeof p.credential === 'string' &&
    /^([0-9a-f]{2}){1,512}$/.test(p.credential) &&
    typeof p.autoconnect === 'boolean' &&
    typeof p.autoconnectAsked === 'boolean' &&
    (p.deviceId === null || (typeof p.deviceId === 'string' && p.deviceId.length <= 64)) &&
    typeof p.pairedAt === 'number'
  );
}

async function readPairings(): Promise<Pairing[]> {
  if (pairingsCache) return pairingsCache;
  try {
    const data = JSON.parse(await fsp.readFile(pairingsFile(), 'utf8')) as { pairings?: unknown };
    pairingsCache = Array.isArray(data.pairings) ? data.pairings.filter(isPairing) : [];
  } catch {
    pairingsCache = [];
  }
  return pairingsCache;
}

async function writePairings(next: Pairing[]): Promise<void> {
  pairingsCache = next;
  const file = pairingsFile();
  const temp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify({ version: 1, pairings: next }, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(temp, file);
}

/** A new pairing, in place of any older one with the same Trezor. */
async function addPairing(pairing: Pairing): Promise<void> {
  const pairings = await readPairings();
  await writePairings([...pairings.filter((p) => p.trezorPublicKey !== pairing.trezorPublicKey), pairing]);
}

async function updatePairing(pairing: Pairing, changes: Partial<Pairing>): Promise<void> {
  Object.assign(pairing, changes);
  await writePairings([...(await readPairings())]);
}

/** Note which device a pairing is with, once its features say. */
async function notePairing(device: Device): Promise<void> {
  const deviceId = str(device.features?.device_id);
  const pairing = (await readPairings()).find((p) => p === device.thp?.credentialUsed);
  if (pairing && deviceId && pairing.deviceId !== deviceId) await updatePairing(pairing, { deviceId });
}

/** Forget Din's pairing with a Trezor: the next connection pairs again. */
async function unpair(id: unknown): Promise<void> {
  const device = typeof id === 'string' ? devices.get(id) : undefined;
  const pairings = await readPairings();
  const used = device?.thp?.credentialUsed;
  const deviceId = str(device?.features?.device_id) ?? (typeof id === 'string' ? id : null);
  const left = pairings.filter((p) => p !== used && !(deviceId && p.deviceId === deviceId));
  if (left.length === pairings.length) throw new Error('Din isn’t paired with that Trezor');
  await writePairings(left);
  if (device) {
    // Its channel closes once what it's doing ends.
    device.queue = device.queue.then(() => forget(device));
  }
  changed();
}

const XPUB = /^xpub[1-9A-HJ-NP-Za-km-z]{100,112}$/;
const ACCOUNT_TYPES = ['taproot', 'segwit', 'nested', 'legacy'];

function isAccount(value: unknown): value is SavedAccount {
  const a = value as SavedAccount;
  return (
    !!a &&
    ACCOUNT_TYPES.includes(a.type) &&
    Number.isInteger(a.index) &&
    a.index >= 0 &&
    a.index < 1000 &&
    typeof a.path === 'string' &&
    /^m\/(44|49|84|86)'\/0'\/\d+'$/.test(a.path) &&
    typeof a.xpub === 'string' &&
    XPUB.test(a.xpub) &&
    (a.name === undefined || (typeof a.name === 'string' && a.name.length <= 64))
  );
}

function isWallet(value: unknown): value is SavedWallet {
  const w = value as SavedWallet;
  return (
    !!w &&
    typeof w.key === 'string' &&
    w.key.length <= 128 &&
    typeof w.deviceId === 'string' &&
    w.deviceId.length <= 64 &&
    typeof w.fingerprint === 'string' &&
    /^[0-9a-f]{8}$/.test(w.fingerprint) &&
    w.key === `${w.deviceId}:${w.fingerprint}` &&
    typeof w.hidden === 'boolean' &&
    typeof w.name === 'string' &&
    w.name.length <= 64 &&
    typeof w.model === 'string' &&
    w.model.length <= 64 &&
    Array.isArray(w.accounts) &&
    w.accounts.length <= 100 &&
    w.accounts.every(isAccount) &&
    !!w.labels &&
    typeof w.labels === 'object' &&
    Object.entries(w.labels).length <= 10_000 &&
    Object.entries(w.labels).every(([k, v]) => k.length <= 128 && typeof v === 'string' && v.length <= 200) &&
    typeof w.addedAt === 'number' &&
    (w.temporary === undefined || typeof w.temporary === 'boolean')
  );
}

async function saveWallet(value: unknown): Promise<void> {
  if (!isWallet(value)) throw new Error('Not a wallet Din can keep');
  const store = await readStore();
  const same = (w: SavedWallet) => w.key === value.key;
  // Labels are setLabel's: whoever saves this may have read it before one was added.
  const labels = { ...([...store.wallets, ...temporaryWallets].find(same) ?? value).labels };
  const { temporary, ...wallet } = value;
  const at = store.wallets.findIndex(same);
  if (temporary) {
    const next = { ...wallet, labels, temporary };
    temporaryWallets = temporaryWallets.some(same) ? temporaryWallets.map((w) => (same(w) ? next : w)) : [...temporaryWallets, next];
    if (at !== -1) await writeStore({ ...store, wallets: store.wallets.filter((w) => !same(w)) });
    else changed();
    return;
  }
  temporaryWallets = temporaryWallets.filter((w) => !same(w));
  const next = { ...wallet, labels };
  await writeStore({ ...store, wallets: at === -1 ? [...store.wallets, next] : store.wallets.map((w) => (same(w) ? next : w)) });
}

async function removeWallet(key: unknown): Promise<void> {
  const store = await readStore();
  if (temporaryWallets.some((w) => w.key === key)) {
    temporaryWallets = temporaryWallets.filter((w) => w.key !== key);
    changed();
    return;
  }
  if (!store.wallets.some((w) => w.key === key)) throw new Error('There’s no such wallet');
  await writeStore({ ...store, wallets: store.wallets.filter((w) => w.key !== key) });
}

async function setLabel(key: unknown, target: unknown, label: unknown): Promise<void> {
  const store = await readStore();
  const wallet = [...store.wallets, ...temporaryWallets].find((w) => w.key === key);
  if (!wallet) throw new Error('There’s no such wallet');
  if (typeof target !== 'string' || !target || target.length > 128) throw new Error('Not something to label');
  const labels = { ...wallet.labels };
  if (typeof label === 'string' && label.trim()) labels[target] = label.trim().slice(0, 200);
  else delete labels[target];
  if (wallet.temporary) {
    temporaryWallets = temporaryWallets.map((w) => (w.key === key ? { ...w, labels } : w));
    changed();
    return;
  }
  await writeStore({ ...store, wallets: store.wallets.map((w) => (w.key === key ? { ...w, labels } : w)) });
}

/** ws://localhost as 127.0.0.1, the one name for this computer every page's content policy lets it reach. */
function localServer(url: string): string {
  return url.replace(/^ws:\/\/localhost(?=[:/]|$)/i, 'ws://127.0.0.1');
}

async function setServer(url: unknown): Promise<void> {
  if (url !== null) {
    if (typeof url !== 'string') throw new Error('Not a server');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`“${url}” isn’t a URL`);
    }
    if (parsed.hostname === '[::1]') throw new Error('Reach a Blockbook server on this computer at ws://127.0.0.1');
    const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    if (parsed.protocol !== 'wss:' && !(parsed.protocol === 'ws:' && local)) throw new Error('A Blockbook server is wss:// (or ws:// on this computer)');
  }
  const store = await readStore();
  await writeStore({ ...store, server: url === null ? null : localServer(url as string) });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

export function registerTrezorHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  const { assertShellSender } = options;
  sendToShell = options.sendToShell;

  const handle = (channel: string, listener: (...args: unknown[]) => unknown) =>
    ipcMain.handle(`trezor:${channel}`, async (event, ...args: unknown[]) => {
      assertShellSender(event);
      watch();
      try {
        return await listener(...args);
      } catch (error) {
        if (error instanceof Cancelled) throw new Error('Cancelled', { cause: error });
        throw error;
      }
    });

  handle('state', async () => {
    if (!usb.running || emulatorPort()) await scan();
    return snapshot();
  });
  handle('refresh', async (id) => {
    await scan();
    if (typeof id === 'string') await run(id, null, refreshFeatures);
    return snapshot();
  });
  // A new hidden wallet's handle: its session starts, and its passphrase is
  // asked for, at the first call made in it.
  handle('openHidden', (id) => {
    const device = typeof id === 'string' ? devices.get(id) : undefined;
    if (!device) throw new Error('That Trezor isn’t plugged in');
    const handle = `hidden:${device.nextHidden++}`;
    device.sessions.delete(handle);
    return handle;
  });
  handle('publicKeys', (id, wallet, requests) => run(id, walletHandle(wallet), (device) => publicKeys(device, requests)));
  handle('address', (id, wallet, request) =>
    run(id, walletHandle(wallet), async (device) => {
      const r = (request ?? {}) as { path?: unknown; scriptType?: unknown; show?: unknown };
      const response = await call(device, 'GetAddress', {
        address_n: parsePath(r.path),
        coin_name: 'Bitcoin',
        script_type: inputType(r.scriptType),
        show_display: r.show === true,
      });
      return { address: String(expectType(response, 'Address').message.address) };
    }),
  );
  handle('signTx', (id, wallet, params) => run(id, walletHandle(wallet), (device) => signTx(device, params)));
  handle('signMessage', (id, wallet, request) =>
    run(id, walletHandle(wallet), async (device) => {
      const r = (request ?? {}) as { path?: unknown; scriptType?: unknown; message?: unknown };
      const response = await call(device, 'SignMessage', {
        address_n: parsePath(r.path),
        message: messageText(r.message),
        coin_name: 'Bitcoin',
        script_type: inputType(r.scriptType),
      });
      expectType(response, 'MessageSignature');
      return { address: String(response.message.address), signature: Buffer.from(String(response.message.signature), 'hex').toString('base64') };
    }),
  );
  handle('verifyMessage', (id, request) =>
    run(id, null, async (device) => {
      const r = (request ?? {}) as { address?: unknown; signature?: unknown; message?: unknown };
      if (typeof r.address !== 'string' || typeof r.signature !== 'string') throw new Error('Give an address and a signature');
      const signature = Buffer.from(r.signature, 'base64');
      if (signature.length !== 65) throw new Error('That isn’t a message signature');
      try {
        await call(device, 'VerifyMessage', { address: r.address, signature: signature.toString('hex'), message: messageText(r.message), coin_name: 'Bitcoin' });
        return true;
      } catch (error) {
        if (error instanceof TrezorFailure && (error.code === 'Failure_DataError' || error.code === 'Failure_ProcessError' || error.code === 'Failure_InvalidSignature')) return false;
        throw error;
      }
    }),
  );
  handle('applySettings', (id, settings) =>
    run(id, null, async (device) => {
      await call(device, 'ApplySettings', settingsMessage(settings));
      await refreshFeatures(device);
    }),
  );
  handle('changePin', (id, remove) =>
    run(id, null, async (device) => {
      await call(device, 'ChangePin', { remove: remove === true });
      await refreshFeatures(device);
    }),
  );
  handle('setup', (id, options) =>
    run(id, null, async (device) => {
      const o = (options ?? {}) as { backupType?: unknown; strength?: unknown; label?: unknown };
      const backupType = o.backupType ?? 'Bip39';
      if (!BACKUP_TYPES.includes(backupType as string)) throw new Error('Not a kind of backup');
      const strength = o.strength ?? 128;
      if (strength !== 128 && strength !== 256) throw new Error('A new wallet’s strength is 128 or 256 bits');
      await call(device, 'ResetDevice', {
        strength,
        backup_type: backupType,
        skip_backup: true,
        pin_protection: false,
        passphrase_protection: false,
        ...(typeof o.label === 'string' && o.label ? { label: o.label.slice(0, 32) } : {}),
      });
      resetSessions(device);
      await refreshFeatures(device);
    }),
  );
  handle('backup', (id) =>
    run(id, null, async (device) => {
      await call(device, 'BackupDevice', {});
      await refreshFeatures(device);
    }),
  );
  handle('recover', (id, options) =>
    run(id, null, async (device) => {
      const o = (options ?? {}) as { wordCount?: unknown; check?: unknown };
      const legacy = str(device.features?.model) === '1';
      const wordCount = o.wordCount ?? 24;
      if (legacy && wordCount !== 12 && wordCount !== 18 && wordCount !== 24) throw new Error('A backup is 12, 18 or 24 words');
      await call(device, 'RecoveryDevice', {
        ...(o.check === true ? { type: 'DryRun' } : { pin_protection: false, passphrase_protection: false }),
        ...(legacy ? { word_count: wordCount, input_method: 'Matrix', enforce_wordlist: true } : {}),
      });
      if (o.check !== true) {
        resetSessions(device);
      }
      await refreshFeatures(device);
    }),
  );
  handle('wipe', (id) =>
    run(id, null, async (device) => {
      await call(device, 'WipeDevice', {});
      resetSessions(device);
      await refreshFeatures(device);
    }),
  );
  handle('lock', (id) =>
    run(id, null, async (device) => {
      await call(device, 'LockDevice', {});
      resetSessions(device);
      await refreshFeatures(device);
    }),
  );
  handle('answer', (id, answer) => {
    const device = typeof id === 'string' ? devices.get(id) : undefined;
    if (!device?.answer) throw new Error('The Trezor isn’t asking for anything');
    device.answer(answer as Answer);
  });
  handle('cancel', async (id) => {
    const device = typeof id === 'string' ? devices.get(id) : undefined;
    if (!device) return;
    if (device.answer) {
      device.answer({ cancel: true });
      return;
    }
    // Waiting on the device: Cancel goes alongside, and the call it's in
    // ends with the device's Failure.
    if (device.onDevice && device.link) {
      await sendCancel(device);
    }
  });
  // Connect to it, pairing over THP if Din isn't paired with it yet.
  handle('pair', async (id) => {
    await scan();
    await run(id, null, async () => {});
    return snapshot();
  });
  handle('unpair', (id) => unpair(id));
  handle('saveWallet', (wallet) => saveWallet(wallet));
  handle('removeWallet', (key) => removeWallet(key));
  handle('setLabel', (key, target, label) => setLabel(key, target, label));
  handle('setServer', (url) => setServer(url));
}

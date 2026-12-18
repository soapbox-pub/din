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
//   - Trezor's emulator, for trying this out without one, over UDP on
//     127.0.0.1, only when DIN_TREZOR_EMULATOR names its port
//     (`DIN_TREZOR_EMULATOR=21324`).
//
// On top of either: Trezor's protocol v1 (64-byte packets, `?##` and the
// message's type and length, then its protobuf bytes), with the messages
// from @trezor/protobuf (MIT), loaded the first time a Trezor is used. The
// rest is Din's own: no Trezor Connect, whose license doesn't allow it.
//
// What the device asks of the host in the middle of a call (a PIN on a
// Model One's scrambled grid, a passphrase, a recovery word, or just
// "look at the device") is pushed in the device's `prompt`, and answered
// with `trezor:answer` by whichever window shows it. A device's screen
// and buttons are where the user confirms what it does: nothing here signs
// or changes the device without them.
//
// The wallets the user has opened are kept here too, watch-only
// (userData/trezor.json: their accounts' xpubs, names and labels, never a
// key), so `din wallet` can show balances with the device unplugged.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, session } from 'electron';

// ---------------------------------------------------------------------------
// Types (mirrored in src/lib/trezor.ts)
// ---------------------------------------------------------------------------

type InputScriptType = 'SPENDADDRESS' | 'SPENDP2SHWITNESS' | 'SPENDWITNESS' | 'SPENDTAPROOT';
type OutputScriptType = 'PAYTOADDRESS' | 'PAYTOP2SHWITNESS' | 'PAYTOWITNESS' | 'PAYTOTAPROOT';

type Prompt =
  | { kind: 'button'; code: string }
  | { kind: 'pin'; type: string }
  | { kind: 'passphrase'; onDevice: boolean }
  | { kind: 'word' };

type Answer = { pin: string } | { passphrase: string } | { passphraseOnDevice: true } | { word: string } | { cancel: true };

interface DeviceInfo {
  id: string;
  emulator: boolean;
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
  link: Link | null;
  usbId: string | null;
  features: Record<string, unknown> | null;
  queue: Promise<unknown>;
  busy: boolean;
  prompt: Prompt | null;
  answer: ((answer: Answer) => void) | null;
  /** Mid-call and waiting on the device, which a Cancel message interrupts. */
  onDevice: boolean;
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

function newDevice(id: string, emulator: boolean, usbId: string | null): Device {
  return {
    id,
    emulator,
    link: null,
    usbId,
    features: null,
    queue: Promise.resolve(),
    busy: false,
    prompt: null,
    answer: null,
    onDevice: false,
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

function describe(device: Device): DeviceInfo {
  const f = device.features;
  const version = f && typeof f.major_version === 'number' ? `${f.major_version}.${f.minor_version}.${f.patch_version}` : null;
  const capabilities = Array.isArray(f?.capabilities) ? (f.capabilities as unknown[]) : [];
  const name = modelName(f);
  return {
    id: device.id,
    emulator: device.emulator,
    model: str(f?.internal_model) ?? str(f?.model) ?? 'unknown',
    name: device.emulator ? `${name} (emulator)` : name,
    label: str(f?.label),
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
  return { devices: [...devices.values()].map(describe), wallets: store.wallets, server: store.server };
}

function setPrompt(device: Device, prompt: Prompt | null): void {
  device.prompt = prompt;
  changed();
}

async function openLink(device: Device): Promise<Link> {
  if (device.link) return device.link;
  if (device.emulator) {
    const port = emulatorPort();
    if (!port) throw new Unplugged();
    device.link = new UdpLink(port);
  } else {
    if (!device.usbId) throw new Unplugged();
    await usb.request('open', device.usbId);
    device.link = usb.link(device.usbId);
  }
  return device.link;
}

async function exchange(device: Device, name: string, data: Record<string, unknown>): Promise<Message> {
  const link = await openLink(device);
  const { encode, decode } = await codec();
  const { messageType, message } = encode(name, data);
  await writeMessage(link, messageType, message);
  const { type, body } = await readMessage(link);
  return decode(type, body);
}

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
 * answer: buttons, the PIN, a passphrase, a recovery word, entropy. The
 * standard wallet's passphrase is the empty one, answered here.
 */
async function call(device: Device, name: string, data: Record<string, unknown> = {}): Promise<Message> {
  let response = await exchange(device, name, data);
  for (;;) {
    const m = response.message;
    switch (response.type) {
      case 'ButtonRequest': {
        setPrompt(device, { kind: 'button', code: str(m.code) ?? 'ButtonRequest_Other' });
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
          setPrompt(device, { kind: 'button', code: 'ButtonRequest_PassphraseEntry' });
          device.onDevice = true;
          try {
            response = await exchange(device, 'PassphraseAck', { on_device: true });
          } finally {
            device.onDevice = false;
          }
        } else if ('passphrase' in answer && typeof answer.passphrase === 'string' && answer.passphrase.length <= 50) {
          response = await exchange(device, 'PassphraseAck', { passphrase: answer.passphrase.normalize('NFKD') });
        } else response = await cancelExchange(device);
        continue;
      }
      case 'WordRequest': {
        const answer = await waitForAnswer(device, { kind: 'word' });
        if ('word' in answer && /^[a-z]{1,12}$/.test(answer.word.trim().toLowerCase())) {
          response = await exchange(device, 'WordAck', { word: answer.word.trim().toLowerCase() });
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
  void device.link?.close();
  device.link = null;
  device.features = null;
  resetSessions(device);
  device.answer?.({ cancel: true });
  device.prompt = null;
}

/**
 * Run `work` on the device when it's free, in `wallet`'s session (null for
 * what isn't about a wallet: settings, setup). One at a time per device.
 */
function run<T>(id: unknown, wallet: string | null, work: (device: Device) => Promise<T>): Promise<T> {
  if (typeof id !== 'string') return Promise.reject(new Error('Not a Trezor'));
  const device = devices.get(id);
  if (!device) return Promise.reject(new Error('That Trezor isn’t plugged in'));
  if (wallet !== null && wallet !== 'standard' && !device.sessions.has(wallet) && !/^hidden:\d+$/.test(wallet)) {
    return Promise.reject(new Error('That wallet isn’t open on the Trezor anymore; open it again'));
  }
  const turn = device.queue.then(async () => {
    device.busy = true;
    device.error = null;
    changed();
    try {
      if (!device.features || (wallet !== null && device.current !== wallet)) {
        const handle = wallet ?? device.current ?? 'standard';
        const sessionId = device.sessions.get(handle);
        const features = await call(device, 'Initialize', sessionId ? { session_id: sessionId } : {});
        device.features = features.message;
        device.current = handle;
        const id = str(features.message.session_id);
        if (id) device.sessions.set(handle, id);
      }
      return await work(device);
    } catch (error) {
      if (error instanceof Unplugged) forget(device);
      throw error;
    } finally {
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
  const features = await call(device, 'GetFeatures', {});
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
    const device = newDevice(EMULATOR_ID, true, null);
    devices.set(EMULATOR_ID, device);
    void run(EMULATOR_ID, null, async () => {}).catch(() => {});
  } else if (!alive && known && !known.busy) {
    forget(known);
    devices.delete(EMULATOR_ID);
  }
}

async function scanUsb(): Promise<void> {
  const list = await usb.list().catch(() => [] as UsbDevice[]);
  const present = new Set(list.map((d) => d.id));
  for (const device of devices.values()) {
    if (device.emulator || present.has(device.usbId ?? '')) continue;
    forget(device);
    devices.delete(device.id);
  }
  for (const d of list) {
    if ([...devices.values()].some((device) => device.usbId === d.id)) continue;
    const device = newDevice(d.id, false, d.id);
    devices.set(d.id, device);
    // Its features, so the list says what it is.
    void run(d.id, null, async () => {}).catch((error: unknown) => {
      device.error = error instanceof Error ? error.message : String(error);
      changed();
    });
  }
}

function scan(): Promise<void> {
  scanning ??= Promise.all([scanUsb(), scanEmulator()])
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
    const response = await call(device, 'GetPublicKey', {
      address_n: parsePath(request?.path),
      coin_name: 'Bitcoin',
      script_type: inputType(request?.scriptType),
      show_display: false,
      ignore_xpub_magic: true,
    });
    const node = (response.message.node ?? {}) as Record<string, unknown>;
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

async function readStore(): Promise<Store> {
  if (storeCache) return storeCache;
  try {
    const data = JSON.parse(await fsp.readFile(storeFile(), 'utf8')) as Partial<Store>;
    storeCache = {
      version: 1,
      server: typeof data.server === 'string' ? data.server : null,
      wallets: Array.isArray(data.wallets) ? data.wallets.flatMap((w) => (isWallet(w) ? [w] : [])) : [],
    };
  } catch {
    storeCache = { version: 1, server: null, wallets: [] };
  }
  return storeCache;
}

async function writeStore(next: Store): Promise<void> {
  storeCache = next;
  const file = storeFile();
  const temp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(temp, file);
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
    typeof w.addedAt === 'number'
  );
}

async function saveWallet(value: unknown): Promise<void> {
  if (!isWallet(value)) throw new Error('Not a wallet Din can keep');
  const store = await readStore();
  const wallets = store.wallets.filter((w) => w.key !== value.key);
  const at = store.wallets.findIndex((w) => w.key === value.key);
  wallets.splice(at === -1 ? wallets.length : at, 0, { ...value, labels: { ...value.labels } });
  await writeStore({ ...store, wallets });
}

async function removeWallet(key: unknown): Promise<void> {
  const store = await readStore();
  if (!store.wallets.some((w) => w.key === key)) throw new Error('There’s no such wallet');
  await writeStore({ ...store, wallets: store.wallets.filter((w) => w.key !== key) });
}

async function setLabel(key: unknown, target: unknown, label: unknown): Promise<void> {
  const store = await readStore();
  const wallet = store.wallets.find((w) => w.key === key);
  if (!wallet) throw new Error('There’s no such wallet');
  if (typeof target !== 'string' || !target || target.length > 128) throw new Error('Not something to label');
  const labels = { ...wallet.labels };
  if (typeof label === 'string' && label.trim()) labels[target] = label.trim().slice(0, 200);
  else delete labels[target];
  await writeStore({ ...store, wallets: store.wallets.map((w) => (w.key === key ? { ...w, labels } : w)) });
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
    const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
    if (parsed.protocol !== 'wss:' && !(parsed.protocol === 'ws:' && local)) throw new Error('A Blockbook server is wss:// (or ws:// on this computer)');
  }
  const store = await readStore();
  await writeStore({ ...store, server: url as string | null });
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
      return { address: String(response.message.address) };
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
        if (error instanceof TrezorFailure && error.code === 'Failure_DataError') return false;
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
        ...(o.check === true ? { type: 'RecoveryType_DryRun' } : { pin_protection: false, passphrase_protection: false }),
        ...(legacy ? { word_count: wordCount, input_method: 'ScrambledWords', enforce_wordlist: true } : {}),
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
      const { encode } = await codec();
      const { messageType, message } = encode('Cancel', {});
      await writeMessage(device.link, messageType, message);
    }
  });
  handle('saveWallet', (wallet) => saveWallet(wallet));
  handle('removeWallet', (key) => removeWallet(key));
  handle('setLabel', (key, target, label) => setLabel(key, target, label));
  handle('setServer', (url) => setServer(url));
}

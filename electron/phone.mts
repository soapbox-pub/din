// Phones (window.dinos.phone, and din.system.phone for Messages in
// src/apps/messages/): the user's text messages, read and answered from the
// computer, as Phone Link does on Windows.
//
// Phones are reached over Bluetooth (phone-map.mts): the Message Access
// Profile, through BlueZ's obexd on the session bus. iPhones offer it once
// "Show Notifications" is on for this computer in their Bluetooth settings,
// and Android phones once they're allowed to share messages; it's what
// Windows uses for iPhones too. Texts and replies; from phones that share
// MMS that way (Android's), pictures and group conversations too, and texts
// to several people go to those as one group text.
//
// The phones and their messages live here. Each phone's messages are kept in
// userData/phone/<id>.json, sealed (electron/sealing.mts: dindaemon's key on
// DinOS, the login keyring elsewhere) so they're unreadable off this
// computer, and never go anywhere else: an
// iPhone can't send them again. A backend reports messages and contacts as
// it gets them; this file merges them, works out the conversations and their
// names, and pushes `phone:changed` (the phones), `phone:messages` (which
// conversations changed) and `phone:incoming` (a new text, for the desktop's
// notification) to the shell and to apps granted `phone`.
//
// A new text with a verification code in it, from a phone with "Fill in
// verification codes" on, has its code offered in web pages' code fields
// for a few minutes (verification-codes.mts, passwords.mts).
//
// Files a phone shares over Bluetooth land in Downloads (phone-receive.mts),
// from phones here with "Receive files" on; `phone:receive` (the shell's
// alone) tells the desktop how each share is going. While one of them is
// connected, opening its share sheet makes this computer visible to its Quick
// Share too (quickshare.mts, connectedFilePhones), and what it shares that
// way over Bluetooth arrives without asking (fileSender).
//
// Calls are phone-calls.mts, which this gives the phones and their
// contacts' names; `phone:calls` (the shell's alone) tells the desktop how
// each is going.
//
// Types are src/lib/phone.ts. Runs as TypeScript directly via Node's native
// type stripping - erasable syntax only, like the rest of electron/.

import fs from 'node:fs';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import { needsReseal, seal, sealNow, unseal } from './sealing.mts';
import { bluetoothPhones, onBluetoothChanged } from './bluetooth.mts';
import { extractCode, forgetCodes, noteCode } from './verification-codes.mts';
import { groupThreadId, MapConnection } from './phone-map.mts';
import * as phoneCalls from './phone-calls.mts';
import { cancelReceive, startReceiving } from './phone-receive.mts';
import type {
  PhoneCandidate,
  PhoneContact,
  PhoneConversation,
  PhoneDevice,
  PhoneDialOptions,
  PhoneKind,
  PhoneMessage,
  PhoneState,
  PhoneStatus,
} from '../src/lib/phone.ts';

/** A message as a backend reports it; the hub adds the phone. */
export type BackendMessage = Omit<PhoneMessage, 'phoneId' | 'status'> & { status?: PhoneMessage['status'] };

export interface LiveStatus {
  status: PhoneStatus;
  error: string | null;
  battery: number | null;
  charging: boolean | null;
  /** Whether a text to several people goes as one group text (phone-map.mts). */
  groupTexts?: boolean;
}

/** What a backend tells the hub about one phone. */
export interface PhoneHooks {
  status(patch: Partial<LiveStatus>): void;
  messages(messages: BackendMessage[]): void;
  contacts(contacts: PhoneContact[]): void;
  /** The message with this id as this computer has it, if it does (in any conversation). */
  stored(id: string): BackendMessage | null;
  /** Whether older picture and group messages kept as texts are still to be read again (phone-map.mts, catchUp). */
  olderMmsPending(): boolean;
  olderMmsDone(): void;
  /**
   * Of the MMS kept here only as stand-ins (not read whole), forget those
   * whose ids aren't among these, every MMS the phone lists.
   */
  forgetStaleMms(listed: Set<string>): void;
}

/** One phone's connection, as the hub drives it. */
export interface PhoneConnection {
  stop(): void;
  send(addresses: string[], body: string): Promise<void>;
  /** Ask for what's new, connecting again if need be. */
  refresh(): void;
  /** Tell the phone these were read (phones that take it). */
  markRead?(ids: string[]): void;
  /** Something about Bluetooth's devices changed (the phone came in range, say). */
  bluetoothChanged?(): void;
}

interface StoredPhone {
  id: string;
  kind: PhoneKind;
  name: string;
  /** The Bluetooth address. */
  address: string;
  addedAt: number;
  lastSeen: number | null;
  /** Off only once turned off: files it shares are saved unless so. */
  receiveFiles?: boolean;
  /** Off only once turned off: codes in its texts are offered in web pages' code fields unless so. */
  fillCodes?: boolean;
  /** Whether it sent group texts as one, last time it connected. */
  groupTexts?: boolean;
  /**
   * Which pass at reading its older picture and group messages again into
   * their groups (kept as texts before) it has finished: OLDER_MMS_PASS
   * once it's done, the latest pass's number.
   */
  olderMmsPass?: number;
}

interface Thread {
  messages: PhoneMessage[];
  /** Incoming messages up to here count as read. */
  readUntil: number;
}

interface PhoneData {
  threads: Record<string, Thread>;
  /** Conversations deleted here, and up to when: older messages the phone sends again stay out. */
  hidden: Record<string, number>;
  contacts: PhoneContact[];
}

/** Messages kept per conversation, newest. */
const MAX_PER_THREAD = 1000;
/** A message counts as new (worth a notification) for this long after it was sent. */
const NEW_MS = 10 * 60_000;
/** How long a sent message waits to be matched by the phone's own copy. */
const ECHO_MS = 10 * 60_000;
const SAVE_DELAY_MS = 1000;
const EMIT_DELAY_MS = 100;
const MAX_BODY = 5000;
/**
 * The pass at reading older picture and group messages again that phones
 * should have finished (phone-map.mts, catchUp). 2: the first pass counted
 * itself done even when the phone wouldn't give some of them. 3: stand-ins
 * for MMS download notices, which the phone deletes, are forgotten.
 */
const OLDER_MMS_PASS = 3;

type Deps = {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
};

let deps: Deps;
let phones: StoredPhone[] = [];
const data = new Map<string, PhoneData>();
const live = new Map<string, LiveStatus>();
const connections = new Map<string, PhoneConnection>();
const saveTimers = new Map<string, NodeJS.Timeout>();
let bluetoothCandidates: PhoneCandidate[] = [];
let bluetoothAvailable = false;
let nextLocal = 1;

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

function dir(): string {
  return path.join(app.getPath('userData'), 'phone');
}

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadPhones(): void {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir(), 'phones.json'), 'utf8'));
    const list = (parsed as { phones?: unknown }).phones;
    phones = Array.isArray(list)
      ? list.filter((p): p is StoredPhone => typeof p?.id === 'string' && p.kind === 'bluetooth' && typeof p.address === 'string')
      : [];
  } catch {
    phones = [];
  }
}

function savePhones(): void {
  writeFile(path.join(dir(), 'phones.json'), JSON.stringify({ phones }, null, 2));
}

function dataFile(id: string): string {
  return path.join(dir(), `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
}

/**
 * A phone's messages and contacts. Every phone's are opened at startup
 * (loadData, which everything else waits for), so this only starts afresh
 * for a phone just added.
 */
function phoneData(id: string): PhoneData {
  let d = data.get(id);
  if (d) return d;
  d = { threads: {}, hidden: {}, contacts: [] };
  data.set(id, d);
  return d;
}

/** Open a phone's saved messages and contacts, which unsealing makes asynchronous. */
async function loadData(id: string): Promise<void> {
  let d: PhoneData = { threads: {}, hidden: {}, contacts: [] };
  let resealed = false;
  try {
    const sealed = await fs.promises.readFile(dataFile(id), 'utf8');
    const parsed = JSON.parse(await unseal(sealed)) as Partial<PhoneData>;
    d = { threads: parsed.threads ?? {}, hidden: parsed.hidden ?? {}, contacts: parsed.contacts ?? [] };
    resealed = needsReseal(sealed);
  } catch {
    // None yet, or sealed with a key that's gone.
  }
  data.set(id, d);
  // Saved before there was dindaemon or a keyring: sealed again with it.
  if (resealed) scheduleSave(id);
}

function scheduleSave(id: string): void {
  if (saveTimers.has(id)) return;
  saveTimers.set(id, setTimeout(() => flush(id), SAVE_DELAY_MS));
}

/** Each phone's last write, so they land in the order they were made. */
const writing = new Map<string, Promise<void>>();

function flush(id: string): void {
  clearTimeout(saveTimers.get(id));
  saveTimers.delete(id);
  const d = data.get(id);
  if (!d || !phones.some((p) => p.id === id)) return;
  const text = JSON.stringify(d);
  const write = (writing.get(id) ?? Promise.resolve())
    .then(() => seal(text))
    .then((sealed) => {
      // Forgotten while it was sealed: its file is gone, and stays gone.
      if (data.get(id) === d && phones.some((p) => p.id === id)) writeFile(dataFile(id), sealed);
    })
    .catch((error: unknown) => console.error('phone: saving messages failed', error));
  writing.set(id, write);
  void write.finally(() => {
    if (writing.get(id) === write) writing.delete(id);
  });
}

/**
 * Save what's waiting as Din quits, where nothing waits for a promise. Where
 * only the keyring seals (no dindaemon), the last second's changes are left
 * unsaved; the phone still has them, and they come back when it next syncs.
 */
function flushNow(id: string): void {
  clearTimeout(saveTimers.get(id));
  saveTimers.delete(id);
  const d = data.get(id);
  if (!d || !phones.some((p) => p.id === id)) return;
  try {
    const sealed = sealNow(JSON.stringify(d));
    if (sealed) writeFile(dataFile(id), sealed);
  } catch (error) {
    console.error('phone: saving messages failed', error);
  }
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let emitTimer: NodeJS.Timeout | null = null;
const phoneListeners = new Set<() => void>();

/** Hear when the phones, or whether they may send files, change (quickshare.mts). */
export function onPhonesChanged(listener: () => void): () => void {
  phoneListeners.add(listener);
  return () => phoneListeners.delete(listener);
}

function changed(): void {
  for (const listener of phoneListeners) listener();
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    deps.sendToShell('phone:changed', state());
  }, EMIT_DELAY_MS);
}

function unread(thread: Thread): number {
  return thread.messages.filter((m) => !m.outgoing && !m.read && m.time > thread.readUntil).length;
}

function state(): PhoneState {
  const added = new Set(phones.map((p) => p.id));
  const platforms = new Map(bluetoothCandidates.map((c) => [c.id, c.platform]));
  const devices: PhoneDevice[] = phones.map((p) => {
    const l = live.get(p.id);
    const d = phoneData(p.id);
    return {
      id: p.id,
      kind: p.kind,
      name: p.name,
      platform: platforms.get(p.id) ?? null,
      status: l?.status ?? 'offline',
      error: l?.error ?? null,
      battery: l?.battery ?? null,
      charging: l?.charging ?? null,
      unread: Object.values(d.threads).reduce((n, t) => n + unread(t), 0),
      lastSeen: p.lastSeen,
      receiveFiles: p.receiveFiles !== false,
      fillCodes: p.fillCodes !== false,
      groupTexts: l?.groupTexts ?? p.groupTexts === true,
      ...phoneCalls.callsReady(p),
    };
  });
  const candidates = bluetoothCandidates.filter((c) => !added.has(c.id));
  return {
    phones: devices,
    candidates,
    bluetooth: bluetoothAvailable,
  };
}

async function refreshBluetoothCandidates(): Promise<void> {
  const found = await bluetoothPhones().catch(() => null);
  bluetoothAvailable = found !== null;
  bluetoothCandidates = (found ?? []).map((p) => ({
    id: bluetoothId(p.address),
    kind: 'bluetooth',
    name: p.name,
    platform: p.platform,
  }));
  changed();
}

function bluetoothId(address: string): string {
  return `bt-${address.replace(/:/g, '').toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

function contactName(contacts: PhoneContact[], address: string): string | null {
  const digits = phoneDigits(address);
  if (!digits) return null;
  for (const c of contacts) if (c.numbers.some((n) => phoneDigits(n) === digits)) return c.name;
  return null;
}

function nameOf(d: PhoneData, address: string): string {
  return contactName(d.contacts, address) ?? address;
}

function conversationName(d: PhoneData, addresses: string[]): string {
  return addresses.length ? addresses.map((a) => nameOf(d, a)).join(', ') : 'Unknown';
}

function phoneDigits(address: string): string {
  const digits = address.replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** Whether a Bluetooth message id is an MMS's: Android's MAP handles carry the type in their top byte, 0x01 for MMS. */
function isMmsId(id: string): boolean {
  if (!/^bt:\d+$/.test(id)) return false;
  return BigInt(id.slice(3)) >> 56n === 1n;
}

function sameAddresses(a: string[], b: string[]): boolean {
  const key = (list: string[]) => list.map((x) => phoneDigits(x) || x.toLowerCase()).sort().join(',');
  return key(a) === key(b);
}

/** Merge what a backend reports; new texts from others are announced. */
function upsert(phoneId: string, incoming: BackendMessage[]): void {
  const d = phoneData(phoneId);
  const touched = new Set<string>();
  const announce: PhoneMessage[] = [];
  const fresh: PhoneMessage[] = [];
  const now = Date.now();
  for (const m of incoming) {
    if (m.time <= (d.hidden[m.threadId] ?? -1)) continue;
    const message: PhoneMessage = { ...m, phoneId, body: m.body.slice(0, MAX_BODY), status: m.status ?? (m.outgoing ? 'sent' : null) };
    const thread = (d.threads[m.threadId] ??= { messages: [], readUntil: 0 });
    const at = thread.messages.findIndex((x) => x.id === message.id);
    if (at >= 0) {
      const before = thread.messages[at];
      if (JSON.stringify(before) === JSON.stringify(message)) continue;
      thread.messages[at] = message;
    } else {
      // An MMS filed in another conversation before (a group message, as a text from one of them) moves here.
      for (const [threadId, t] of message.mms ? Object.entries(d.threads) : []) {
        if (threadId === m.threadId) continue;
        const was = t.messages.findIndex((x) => x.id === message.id);
        if (was < 0) continue;
        t.messages.splice(was, 1);
        touched.add(threadId);
        if (t.messages.length === 0) delete d.threads[threadId];
        break;
      }
      // The phone's own copy of a text sent from here replaces the one shown while it went.
      if (message.outgoing) {
        for (const [threadId, t] of Object.entries(d.threads)) {
          const echo = t.messages.findIndex(
            (x) => x.id.startsWith('local:') && x.body === message.body && sameAddresses(x.addresses, message.addresses) && Math.abs(x.time - message.time) < ECHO_MS,
          );
          if (echo < 0) continue;
          t.messages.splice(echo, 1);
          touched.add(threadId);
          if (t.messages.length === 0 && threadId !== m.threadId) delete d.threads[threadId];
          break;
        }
      }
      thread.messages.push(message);
      if (!message.outgoing && !message.read && now - message.time < NEW_MS && message.time > thread.readUntil) announce.push(message);
      // Read on the phone already or not: it's the code the user is waiting on.
      if (!message.outgoing && now - message.time < NEW_MS) fresh.push(message);
    }
    touched.add(m.threadId);
  }
  if (touched.size === 0) return;
  for (const threadId of touched) {
    const thread = d.threads[threadId];
    if (!thread) continue;
    thread.messages.sort((a, b) => a.time - b.time);
    if (thread.messages.length > MAX_PER_THREAD) thread.messages.splice(0, thread.messages.length - MAX_PER_THREAD);
  }
  scheduleSave(phoneId);
  deps.sendToShell('phone:messages', { phoneId, threadIds: [...touched] });
  changed();
  if (phones.find((p) => p.id === phoneId)?.fillCodes !== false) {
    for (const message of fresh) noteCode(`${phoneId}:${message.id}`, message.body, nameOf(d, message.sender ?? message.addresses[0] ?? ''), message.time);
  }
  for (const message of announce.slice(-5)) announceText(phoneId, message, false);
}

/** Texts announced lately, to name again when contacts arrive after them. */
const announced: { phoneId: string; message: PhoneMessage; name: string; from: string; at: number }[] = [];

function announceText(phoneId: string, message: PhoneMessage, update: boolean): void {
  const d = phoneData(phoneId);
  const addresses = d.threads[message.threadId]?.messages.at(-1)?.addresses ?? message.addresses;
  const name = conversationName(d, addresses);
  const from = message.sender ? nameOf(d, message.sender) : '';
  const now = Date.now();
  const at = announced.findIndex((a) => a.phoneId === phoneId && a.message.id === message.id);
  if (update) {
    const before = announced[at];
    if (!before || (before.name === name && before.from === from)) return;
    announced[at] = { ...before, name, from };
  } else {
    if (at >= 0) announced.splice(at, 1);
    announced.push({ phoneId, message, name, from, at: now });
  }
  while (announced.length && (announced.length > 20 || now - announced[0].at > NEW_MS)) announced.shift();
  deps.sendToShell('phone:incoming', { message, name, from, update, code: extractCode(message.body) });
}

function conversations(phoneId?: string): PhoneConversation[] {
  const list: PhoneConversation[] = [];
  for (const p of phones) {
    if (phoneId && p.id !== phoneId) continue;
    const d = phoneData(p.id);
    for (const [threadId, thread] of Object.entries(d.threads)) {
      const last = thread.messages.at(-1);
      if (!last) continue;
      const addresses = last.addresses;
      list.push({ phoneId: p.id, threadId, addresses, name: conversationName(d, addresses), last, unread: unread(thread) });
    }
  }
  return list.sort((a, b) => b.last.time - a.last.time);
}

function messages(phoneId: string, threadId: string): PhoneMessage[] {
  return phoneData(phoneId).threads[threadId]?.messages ?? [];
}

function markRead(phoneId: string, threadId: string): void {
  const d = phoneData(phoneId);
  const thread = d.threads[threadId];
  if (!thread) return;
  const ids = thread.messages.filter((m) => !m.outgoing && !m.read).map((m) => m.id);
  thread.readUntil = Math.max(thread.readUntil, thread.messages.at(-1)?.time ?? 0, Date.now());
  for (const m of thread.messages) if (!m.outgoing) m.read = true;
  if (ids.length) connections.get(phoneId)?.markRead?.(ids);
  scheduleSave(phoneId);
  deps.sendToShell('phone:messages', { phoneId, threadIds: [threadId] });
  changed();
}

function deleteConversation(phoneId: string, threadId: string): void {
  const d = phoneData(phoneId);
  const thread = d.threads[threadId];
  if (!thread) return;
  d.hidden[threadId] = thread.messages.at(-1)?.time ?? Date.now();
  delete d.threads[threadId];
  scheduleSave(phoneId);
  deps.sendToShell('phone:messages', { phoneId, threadIds: [threadId] });
  changed();
}

/** The conversation a text to these addresses goes in: one with exactly them, or a new one. */
function threadFor(phoneId: string, addresses: string[]): string {
  const d = phoneData(phoneId);
  for (const [threadId, thread] of Object.entries(d.threads)) {
    const last = thread.messages.at(-1);
    if (last && sameAddresses(last.addresses, addresses)) return threadId;
  }
  const p = phones.find((x) => x.id === phoneId);
  // Bluetooth phones' conversations are by number already, and groups by everyone's (phone-map.mts).
  if (p?.kind === 'bluetooth' && addresses.length === 1) return phoneDigits(addresses[0]) || addresses[0];
  if (p?.kind === 'bluetooth' && (live.get(phoneId)?.groupTexts ?? p.groupTexts)) return groupThreadId(addresses);
  return `new:${addresses.map((a) => phoneDigits(a) || a).sort().join(',')}`;
}

async function send(phoneId: string, addresses: string[], body: string): Promise<string> {
  const connection = connections.get(phoneId);
  if (!connection || live.get(phoneId)?.status !== 'connected') throw new Error('The phone isn’t connected.');
  const threadId = threadFor(phoneId, addresses);
  const id = `local:${Date.now()}:${nextLocal++}`;
  const base: BackendMessage = { id, threadId, addresses, sender: null, body, time: Date.now(), outgoing: true, read: true, images: [], status: 'sending' };
  upsert(phoneId, [base]);
  try {
    await connection.send(addresses, body);
    upsertIfThere(phoneId, { ...base, status: 'sent' });
  } catch (error) {
    upsertIfThere(phoneId, { ...base, status: 'failed' });
    throw error;
  }
  return threadId;
}

/** Update a sent message, unless the phone's copy replaced it meanwhile. */
function upsertIfThere(phoneId: string, message: BackendMessage): void {
  const thread = phoneData(phoneId).threads[message.threadId];
  if (thread?.messages.some((m) => m.id === message.id)) upsert(phoneId, [message]);
}

// ---------------------------------------------------------------------------
// Phones
// ---------------------------------------------------------------------------

function hooks(phoneId: string): PhoneHooks {
  return {
    status(patch) {
      const before = live.get(phoneId) ?? { status: 'offline', error: null, battery: null, charging: null };
      const next = { ...before, ...patch };
      live.set(phoneId, next);
      if (next.status === 'connected' && before.status !== 'connected') {
        const p = phones.find((x) => x.id === phoneId);
        if (p) {
          p.lastSeen = Date.now();
          if (next.groupTexts !== undefined) p.groupTexts = next.groupTexts;
          savePhones();
        }
        phoneCalls.checkPhones();
      }
      changed();
    },
    messages(list) {
      upsert(phoneId, list);
    },
    contacts(list) {
      const d = phoneData(phoneId);
      d.contacts = list;
      scheduleSave(phoneId);
      deps.sendToShell('phone:messages', { phoneId, threadIds: Object.keys(d.threads) });
      changed();
      // Notifications that went up with a number get the name.
      for (const a of announced.filter((x) => x.phoneId === phoneId)) announceText(phoneId, a.message, true);
    },
    olderMmsPending() {
      return (phones.find((x) => x.id === phoneId)?.olderMmsPass ?? 0) < OLDER_MMS_PASS;
    },
    olderMmsDone() {
      const p = phones.find((x) => x.id === phoneId);
      if (!p || (p.olderMmsPass ?? 0) >= OLDER_MMS_PASS) return;
      p.olderMmsPass = OLDER_MMS_PASS;
      delete (p as { olderMmsAt?: number }).olderMmsAt;
      savePhones();
    },
    forgetStaleMms(listed) {
      const d = phoneData(phoneId);
      const touched: string[] = [];
      for (const [threadId, t] of Object.entries(d.threads)) {
        const before = t.messages.length;
        t.messages = t.messages.filter((m) => m.mms || !isMmsId(m.id) || listed.has(m.id));
        if (t.messages.length === before) continue;
        touched.push(threadId);
        if (t.messages.length === 0) delete d.threads[threadId];
      }
      if (touched.length === 0) return;
      scheduleSave(phoneId);
      deps.sendToShell('phone:messages', { phoneId, threadIds: touched });
      changed();
    },
    stored(id) {
      for (const t of Object.values(phoneData(phoneId).threads)) {
        const m = t.messages.find((x) => x.id === id);
        if (m) return m;
      }
      return null;
    },
  };
}

function start(p: StoredPhone): void {
  if (connections.has(p.id)) return;
  connections.set(p.id, new MapConnection(p.address, hooks(p.id)));
}

function add(candidateId: string): void {
  if (phones.some((p) => p.id === candidateId)) return;
  const bt = bluetoothCandidates.find((c) => c.id === candidateId);
  if (!bt) throw new Error('Pair the phone in Bluetooth first.');
  const address = bt.id.slice(3).match(/../g)?.join(':').toUpperCase() ?? '';
  const p: StoredPhone = { id: bt.id, kind: 'bluetooth', name: bt.name, address, addedAt: Date.now(), lastSeen: null };
  phones.push(p);
  savePhones();
  start(p);
  changed();
}

/** Stop talking to a phone until it's asked to connect again (or Din starts again). */
function disconnect(phoneId: string): void {
  connections.get(phoneId)?.stop();
  connections.delete(phoneId);
  const before = live.get(phoneId);
  live.set(phoneId, { status: 'offline', error: null, battery: before?.battery ?? null, charging: before?.charging ?? null });
  changed();
}

/** Ask a phone for what's new, connecting again after a disconnect. */
function refresh(phoneId: string): void {
  phoneCalls.checkPhones();
  const connection = connections.get(phoneId);
  if (connection) return connection.refresh();
  const p = phones.find((x) => x.id === phoneId);
  if (p) start(p);
}

function setReceiveFiles(phoneId: string, on: boolean): void {
  const p = phones.find((x) => x.id === phoneId);
  if (!p) return;
  p.receiveFiles = on;
  savePhones();
  changed();
}

function setFillCodes(phoneId: string, on: boolean): void {
  const p = phones.find((x) => x.id === phoneId);
  if (!p) return;
  p.fillCodes = on;
  if (!on) forgetCodes(phoneId);
  savePhones();
  changed();
}

/**
 * The phone a file from this Bluetooth address comes from, if it may send
 * files: still paired, and receiving. Over OBEX (phone-receive.mts), and
 * Quick Share over Bluetooth (quickshare.mts).
 */
export async function fileSender(address: string): Promise<{ phoneId: string; name: string } | null> {
  const p = phones.find((x) => x.address.toUpperCase() === address.toUpperCase());
  if (!p || p.receiveFiles === false) return null;
  const paired = await bluetoothPhones().catch(() => null);
  if (!paired?.some((x) => x.address.toUpperCase() === p.address.toUpperCase())) return null;
  return { phoneId: p.id, name: p.name };
}

/**
 * The phones that may share files here and are connected over Bluetooth now:
 * Quick Share makes this computer visible to them when one of them opens its
 * share sheet (quickshare.mts).
 */
export async function connectedFilePhones(): Promise<{ phoneId: string; name: string }[]> {
  const paired = await bluetoothPhones().catch(() => null);
  if (!paired) return [];
  const connected = new Set(paired.filter((x) => x.connected).map((x) => x.address.toUpperCase()));
  return phones.filter((p) => p.receiveFiles !== false && connected.has(p.address.toUpperCase())).map((p) => ({ phoneId: p.id, name: p.name }));
}

function forget(phoneId: string): void {
  const p = phones.find((x) => x.id === phoneId);
  if (!p) return;
  connections.get(phoneId)?.stop();
  connections.delete(phoneId);
  phones = phones.filter((x) => x !== p);
  savePhones();
  clearTimeout(saveTimers.get(phoneId));
  saveTimers.delete(phoneId);
  data.delete(phoneId);
  live.delete(phoneId);
  forgetCodes(phoneId);
  fs.rmSync(dataFile(phoneId), { force: true });
  changed();
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function phoneArg(id: unknown): string {
  if (typeof id !== 'string' || !phones.some((p) => p.id === id)) throw new Error('No such phone.');
  return id;
}

function threadArg(id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 500) throw new Error('No such conversation.');
  return id;
}

function addressesArg(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 20) throw new Error('Who is it to?');
  return v.map((a) => {
    if (typeof a !== 'string' || !a.trim() || a.length > 100 || /[\r\n]/.test(a)) throw new Error('That isn’t a phone number.');
    return a.trim();
  });
}

/** A dial's options, each checked. */
function dialArg(v: unknown): PhoneDialOptions {
  const given = (v ?? {}) as Record<string, unknown>;
  const text = (name: string, max: number): string | undefined => {
    const value = given[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string' || value.length > max) throw new Error('That call can’t be made.');
    return value;
  };
  const realtime = given.realtime;
  if (realtime !== undefined && realtime !== null && typeof realtime !== 'boolean') throw new Error('That call can’t be made.');
  const liveVoice = text('liveVoice', 32);
  if (liveVoice !== undefined && !/^[a-z]+$/.test(liveVoice)) throw new Error('That call can’t be made.');
  return { goal: text('goal', 8000), voice: text('voice', 64), model: text('model', 200), realtime: realtime === true, liveVoice, listen: given.listen === true };
}

function callArg(id: unknown): string {
  if (typeof id !== 'string') throw new Error('No such call.');
  return id;
}

export function registerPhoneHandlers(options: Deps): void {
  deps = options;
  const { assertShellSender } = options;
  loadPhones();
  // Sealing is ready by now (main.mts waits for it); every phone's messages
  // are opened before anything else touches them.
  const loaded = Promise.all(phones.map((p) => loadData(p.id)));

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]) => {
      assertShellSender(event);
      await loaded;
      return fn(...args);
    });
  };

  handle('phone:state', async () => {
    await refreshBluetoothCandidates();
    return state();
  });
  handle('phone:conversations', (phoneId) => conversations(phoneId === undefined || phoneId === null ? undefined : phoneArg(phoneId)));
  handle('phone:messages', (phoneId, threadId) => messages(phoneArg(phoneId), threadArg(threadId)));
  handle('phone:contacts', (phoneId) => phoneData(phoneArg(phoneId)).contacts);
  handle('phone:send', (phoneId, addresses, body) => {
    if (typeof body !== 'string' || !body.trim()) throw new Error('Write something to send.');
    if (body.length > MAX_BODY) throw new Error('That’s too long for a text.');
    return send(phoneArg(phoneId), addressesArg(addresses), body);
  });
  handle('phone:markRead', (phoneId, threadId) => markRead(phoneArg(phoneId), threadArg(threadId)));
  handle('phone:deleteConversation', (phoneId, threadId) => deleteConversation(phoneArg(phoneId), threadArg(threadId)));
  handle('phone:refresh', (phoneId) => refresh(phoneArg(phoneId)));
  handle('phone:disconnect', (phoneId) => disconnect(phoneArg(phoneId)));
  handle('phone:add', (id) => {
    if (typeof id !== 'string') throw new Error('No such phone.');
    return add(id);
  });
  handle('phone:forget', (phoneId) => forget(phoneArg(phoneId)));
  handle('phone:setReceiveFiles', (phoneId, on) => setReceiveFiles(phoneArg(phoneId), on === true));
  handle('phone:setFillCodes', (phoneId, on) => setFillCodes(phoneArg(phoneId), on === true));
  handle('phone:cancelReceive', (id) => {
    if (typeof id !== 'string') throw new Error('No such transfer.');
    cancelReceive(id);
  });

  handle('phone:calls', () => phoneCalls.listCalls());
  handle('phone:dial', (phoneId, number, dialOptions) => {
    const id = phoneArg(phoneId);
    if (typeof number !== 'string' || number.length > 100) throw new Error('That isn’t a phone number.');
    return phoneCalls.dial(phones.find((p) => p.id === id)!, number, dialArg(dialOptions));
  });
  handle('phone:answer', (id) => phoneCalls.answer(callArg(id)));
  handle('phone:hangUp', (id) => phoneCalls.hangUp(callArg(id)));
  handle('phone:hold', (id) => phoneCalls.hold(callArg(id)));
  handle('phone:sendTones', (id, tones) => phoneCalls.sendTones(callArg(id), String(tones)));
  handle('phone:setMuted', (id, muted) => phoneCalls.setMuted(callArg(id), muted === true));
  handle('phone:setListening', (id, on) => phoneCalls.setListening(callArg(id), on === true));
  handle('phone:moveCall', (id, to) => phoneCalls.moveCall(callArg(id), to === 'phone' ? 'phone' : 'computer'));
  handle('phone:takeOver', (id) => phoneCalls.takeOver(callArg(id)));
  handle('phone:guide', (id, text) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw new Error('Write something to tell it.');
    phoneCalls.guide(callArg(id), text.trim());
  });

  void loaded.then(() => {
    phoneCalls.startCalls({
      phones: () => phones,
      connected: (id) => live.get(id)?.status === 'connected',
      nameFor: (id, number) => contactName(phoneData(id).contacts, number),
      readyChanged: changed,
      callsChanged: (calls) => deps.sendToShell('phone:calls', calls),
    });
    onBluetoothChanged(() => {
      void refreshBluetoothCandidates();
      for (const p of phones) connections.get(p.id)?.bluetoothChanged?.();
    });
    for (const p of phones) start(p);
    void refreshBluetoothCandidates();
    startReceiving({ sender: fileSender, emit: (update) => deps.sendToShell('phone:receive', update) });
  });

  app.on('will-quit', () => {
    for (const id of [...saveTimers.keys()]) flushNow(id);
    for (const c of connections.values()) c.stop();
    phoneCalls.stopCalls();
  });
}

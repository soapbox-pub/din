// Phones over Bluetooth, for Messages (phone.mts): the Message Access
// Profile, which iPhones offer to computers once "Show Notifications" is on
// for them, and most Android phones offer too.
//
// BlueZ's obexd does the protocol, on the session bus (D-Bus starts it on the
// first call). A MAP session to the paired phone lists its inbox (and sent
// folder, where there is one) every POLL_MS while it's up. That's only the
// floor: obexd registers for the phone's event reports, and each NewMessage
// it hears becomes a message object on the bus with no listing's details
// (InterfacesAdded with a Folder and no Timestamp), which lists that folder's
// newest few at once, so a text shows up as soon as the phone has it. A
// message's text is the listing's subject when
// that's all of it; a longer one is fetched whole only once it's read, since
// fetching reads it on an iPhone (which ignores setting it back to unread),
// so an unread one shows its first lines until it's opened. Sending
// pushes a bMessage to the outbox. Contacts come over the Phone Book Access
// Profile (the iPhone's "Sync Contacts"), in a session of their own.
//
// Picture and group messages (MMS) come from phones that list them, which
// Android phones do and iPhones don't (phone-mms.mts): each is fetched whole
// with its attachments as soon as it's listed (Android doesn't mark a message
// read for being fetched), for its pictures and for everyone it's to and
// from. A text to more than one number goes to such a phone as one MMS to all
// of them, a group text; to an iPhone, as a text to each. Pictures can't be
// sent: Android's MAP server can't read an MMS with parts in it.
//
// A session does one thing after another: while a message is being fetched,
// a listing waits behind it, and Bluetooth is slow (about 27 KB/s from a
// Pixel 9), so one 8 MB picture message holds up new texts for minutes. So
// texts are reported before any picture message is fetched, a fetch that
// takes too long is cancelled on the phone's side too (obexd carries on with
// one nobody waits for), a sync stops fetching after MMS_BUDGET_MS, and
// messages bigger than what came through in that time aren't asked for
// again for a while (mmsLimit). A session whose inbox listings go
// unanswered is replaced.
//
// Conversations are by the other person's number, or for a group by all of
// theirs, since MAP's conversation ids are only for clients that ask for
// listings in MAP 1.3's format, and obexd asks only phones that say so in a
// way Android's don't. Who's "everyone else" needs the phone's own number,
// which its texts' listings carry (the recipient of one received).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bluetoothPhones } from './bluetooth.mts';
import { DBusConnection, DBusError, unwrap, Variant, type Message } from './dbus.mts';
import { sessionBusAddress } from './native-display.mts';
import { bMessageGroup, parseMms } from './phone-mms.mts';
import { bMessage, bMessageText, parseVCards } from './phone-vcard.mts';
import type { BackendMessage, PhoneConnection, PhoneHooks } from './phone.mts';

const OBEX = 'org.bluez.obex';
const CLIENT = 'org.bluez.obex.Client1';
const MAP = 'org.bluez.obex.MessageAccess1';
const MESSAGE = 'org.bluez.obex.Message1';
const PBAP = 'org.bluez.obex.PhonebookAccess1';
const TRANSFER = 'org.bluez.obex.Transfer1';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';

const POLL_MS = 20_000;
const SESSION_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS = 60_000;
/** Waits between tries while the phone is away: 30 s, doubling to 5 minutes. */
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Bluetooth changes try again at most this often. */
const POKE_MS = 10_000;
const CONTACTS_MS = 12 * 60 * 60_000;
/** Contacts that couldn't be fetched are tried again this often. */
const CONTACTS_RETRY_MS = 5 * 60_000;
/** How long the first inbox read waits for contacts, so new texts come with names. */
const CONTACTS_WAIT_MS = 20_000;
/** How many of each folder's newest messages a listing asks for. */
const LIST_COUNT = 60;
/** A listing for the phone's new-message event: only the newest few, so it's quick. */
const PUSH_COUNT = 10;
/** Events that come together (a long text in parts, a message and its read state) wait this long to be one listing. */
const PUSH_DELAY_MS = 150;
/** Catching up on older MMS: a page of the listing, and at most this many pages and fetches a sync. */
const CATCH_UP_PAGE = 100;
const CATCH_UP_PAGES = 5;
const CATCH_UP_FETCHES = 10;
/** A picture message the phone won't give is asked for this many syncs running before it's shown as a placeholder. */
const MMS_TRIES = 4;
/** A sync starts no more picture message fetches after this long: the rest wait for the next, which lists new texts first. */
const MMS_BUDGET_MS = POLL_MS;
/** Picture messages up to this size are always asked for, however slow the phone was. */
const MMS_LIMIT_MIN = 1024 * 1024;
/** How much bigger a picture message is on its way than its listing says: its attachments go as base64, in lines. */
const MMS_ENCODING = 1.37;
/** How long a phone's speed, as a limit on picture messages' size, is gone by. */
const MMS_LIMIT_KEEP_MS = 12 * 60 * 60_000;
/** Inbox listings that go unanswered in a row before the session is given up for a new one. */
const LIST_TIMEOUTS = 2;

// ---------------------------------------------------------------------------
// The session bus, shared
// ---------------------------------------------------------------------------

let bus: DBusConnection | null = null;
let connecting: Promise<DBusConnection | null> | null = null;
let obexOwner: string | null = null;
/** Transfers that ended, in case one ends before anyone waits on it. */
const finished = new Map<string, string>();
const waiters = new Map<string, (status: string) => void>();
/** How many bytes each transfer being waited on has moved. */
const moved = new Map<string, number>();
/** Sessions that went away, to their connection. */
const sessionGone = new Map<string, () => void>();
/** Sessions the phone told of a change in a folder ('inbox' or 'sent'), to their connection. */
const sessionPushed = new Map<string, (folder: 'inbox' | 'sent') => void>();

/** The folder a phone's event names, as sync() lists it: "telecom/msg/INBOX", "/telecom/msg/sent", an outbox sending; one with none, the inbox. */
function eventFolder(folder: unknown): 'inbox' | 'sent' | null {
  const f = String(folder ?? '').toLowerCase();
  if (/sent|outbox/.test(f)) return 'sent';
  if (/deleted|draft/.test(f)) return null;
  return 'inbox';
}

/** The session a message object (…/session3/message123) is under. */
function sessionOf(objectPath: string): string | null {
  const at = objectPath.lastIndexOf('/message');
  return at > 0 ? objectPath.slice(0, at) : null;
}

/** Hear obexd come and go (phone-receive.mts registers its agent each time it comes). */
const obexdListeners = new Set<(bus: DBusConnection, owner: string | null) => void>();

export function onObexd(listener: (bus: DBusConnection, owner: string | null) => void): () => void {
  obexdListeners.add(listener);
  if (bus) listener(bus, obexOwner);
  return () => obexdListeners.delete(listener);
}

/** The session bus, with obexd started on it, or null if it can't be. */
export async function obex(): Promise<DBusConnection | null> {
  if (bus && obexOwner) return bus;
  connecting ??= (async () => {
    if (!bus) {
      const b = await DBusConnection.connect(await sessionBusAddress());
      if (!b) return null;
      b.onClose = () => {
        if (bus !== b) return;
        bus = null;
        obexOwner = null;
        unfollow = null;
        for (const gone of [...sessionGone.values()]) gone();
      };
      b.subscribe({ sender: 'org.freedesktop.DBus', interface: 'org.freedesktop.DBus', member: 'NameOwnerChanged' }, (message) => {
        if (message.body[0] !== OBEX) return;
        follow(b, (message.body[2] as string) || null);
        if (!obexOwner) for (const gone of [...sessionGone.values()]) gone();
      });
      bus = b;
    }
    // Starts obexd if it isn't running.
    await bus.bus('StartServiceByName', 'su', [OBEX, 0]).catch(() => {});
    const owner = await bus
      .bus('GetNameOwner', 's', [OBEX])
      .then(([name]) => name as string)
      .catch(() => null);
    if (owner !== obexOwner) follow(bus, owner);
    return obexOwner ? bus : null;
  })().finally(() => {
    connecting = null;
  });
  return connecting;
}

let unfollow: (() => void) | null = null;

/** Hear obexd's signals: transfers ending, sessions going away. */
function follow(b: DBusConnection, owner: string | null): void {
  unfollow?.();
  unfollow = null;
  obexOwner = owner;
  for (const listener of obexdListeners) listener(b, owner);
  if (!owner) return;
  const subscriptions = [
    b.subscribe({ sender: owner, interface: PROPERTIES, member: 'PropertiesChanged' }, (message: Message) => {
      if (!message.path) return;
      const status = unwrap((message.body[1] as Map<string, unknown>).get('Status'));
      if (message.body[0] === TRANSFER) {
        const bytes = unwrap((message.body[1] as Map<string, unknown>).get('Transferred'));
        if (bytes !== undefined && waiters.has(message.path)) moved.set(message.path, Number(bytes));
        if (status === 'complete' || status === 'error') transferEnded(message.path, status);
      } else if (message.body[0] === MESSAGE && (status === 'notification' || status === 'read-status-changed')) {
        // The phone's event about a message obexd already had: a new one in its place, or read on the phone.
        const session = sessionOf(message.path);
        if (session) sessionPushed.get(session)?.('inbox');
      }
    }),
    b.subscribe({ sender: owner, interface: OBJECT_MANAGER, member: 'InterfacesAdded' }, (message: Message) => {
      // A message obexd heard of from the phone's NewMessage event, not from a
      // listing of ours: those come with their listing's Timestamp, these with
      // only the folder the event named.
      const [objectPath, ifaces] = message.body as [string, Map<string, Map<string, unknown>>];
      const props = ifaces.get(MESSAGE);
      if (!props || props.has('Timestamp')) return;
      const session = sessionOf(objectPath);
      const folder = eventFolder(unwrap(props.get('Folder')));
      if (session && folder) sessionPushed.get(session)?.(folder);
    }),
    b.subscribe({ sender: owner, interface: OBJECT_MANAGER, member: 'InterfacesRemoved' }, (message: Message) => {
      const [objectPath, ifaces] = message.body as [string, string[]];
      if (ifaces.includes('org.bluez.obex.Session1')) sessionGone.get(objectPath)?.();
    }),
  ];
  unfollow = () => subscriptions.forEach((unsubscribe) => unsubscribe());
}

function transferEnded(transfer: string, status: string): void {
  finished.set(transfer, status);
  setTimeout(() => finished.delete(transfer), 60_000);
  waiters.get(transfer)?.(status);
}

/** A transfer given up on for taking too long, and how many bytes had come by then. */
class TransferTimeout extends Error {
  readonly bytes: number;
  constructor(bytes: number) {
    super('The phone took too long.');
    this.bytes = bytes;
  }
}

function waitTransfer(transfer: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (status: string) => {
      clearTimeout(timer);
      waiters.delete(transfer);
      const bytes = moved.get(transfer) ?? 0;
      moved.delete(transfer);
      if (status === 'complete') return resolve();
      if (status !== 'timeout') return reject(new Error('The phone didn’t take it.'));
      // obexd would carry on with it, everything else asked of the phone waiting behind it.
      void call('Cancel', transfer, TRANSFER).catch(() => {});
      reject(new TransferTimeout(bytes));
    };
    const timer = setTimeout(() => done('timeout'), TRANSFER_TIMEOUT_MS);
    const early = finished.get(transfer);
    if (early) return done(early);
    waiters.set(transfer, done);
  });
}

function call(member: string, objectPath: string, iface: string, signature = '', body: unknown[] = [], timeout?: number) {
  if (!bus || !obexOwner) return Promise.reject(new Error('Bluetooth messages aren’t running.'));
  return bus.call({ destination: OBEX, path: objectPath, interface: iface, member, signature, body, timeout });
}

function scratchFile(extension: string): string {
  return path.join(os.tmpdir(), `din-phone-${randomUUID()}.${extension}`);
}

/** What turns sharing on, for the kind of phone it is (bluetooth.mts can tell from its maker). */
const TURN_ON: Record<'iphone' | 'android' | 'unknown', string> = {
  iphone: 'Open Settings → Bluetooth on it, tap ⓘ beside this computer, and turn on Show Notifications.',
  android: 'Connect again, and choose Allow when it asks about messages.',
  unknown: 'On an iPhone, turn on Show Notifications for this computer in Settings → Bluetooth (ⓘ); on an Android phone, connect again and choose Allow.',
};

/** Friendlier words for why a session couldn't start. */
function explain(error: unknown, platform: 'iphone' | 'android' | null): string {
  const text = error instanceof Error ? error.message : String(error);
  const type = error instanceof DBusError ? error.type : '';
  const turnOn = TURN_ON[platform ?? 'unknown'];
  if (/service record|not supported|NotSupported|profile/i.test(text + type)) return `The phone isn’t sharing its messages. ${turnOn}`;
  if (/refused|denied|NotAuthorized|Rejected/i.test(text + type)) return `The phone turned it down. ${turnOn}`;
  // Service Unavailable: what Android answers while its message sharing
  // thinks it's still connected (ObexRejectServer), to an earlier session of
  // this computer's or to another device. Reconnecting doesn't clear that;
  // restarting the phone's Bluetooth does.
  if (/OBEX Connect failed with 0x53\b/.test(text)) {
    return 'The phone is still holding on to an earlier connection for its messages, or another device has it. Turn Bluetooth off and on again on the phone.';
  }
  if (/host is down|timed? ?out|unreachable|page|no route|connection reset|abort/i.test(text)) return 'The phone isn’t in range.';
  return `Bluetooth said: ${text}`;
}

/** MAP's timestamps: 20261101T153000, maybe with Z or an offset; local time without. */
function parseTimestamp(value: unknown): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z|[+-]\d{4})?$/.exec(String(value ?? ''));
  if (!m) return Date.now();
  const [, y, mo, d, h, mi, s, zone] = m;
  if (!zone) return new Date(+y, +mo - 1, +d, +h, +mi, +s).getTime();
  const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  if (zone === 'Z') return utc;
  const sign = zone[0] === '-' ? -1 : 1;
  return utc - sign * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3))) * 60_000;
}

function digits(address: string): string {
  const d = address.replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

/** A group conversation's id: everyone else's numbers, so the same people are the same conversation (phone.mts names one to send to the same way). */
export function groupThreadId(addresses: string[]): string {
  return `g:${[...new Set(addresses.map((a) => digits(a) || a.toLowerCase()))].sort().join(',')}`;
}

// ---------------------------------------------------------------------------
// A phone
// ---------------------------------------------------------------------------

interface Known {
  read: boolean;
  /** Only the listing's subject so far: the whole text waits until it's read. */
  partial: boolean;
  message: BackendMessage;
}

/** What a MAP listing says of a message, as obexd has it. */
type Listed = { objectPath: string; handle: string; props: Map<string, unknown>; type: string };

/** What a picture message's attachments that aren't pictures are called, in its text. */
function attachmentLabel(mime: string): string {
  if (mime.startsWith('video/')) return '[Video]';
  if (mime.startsWith('audio/')) return '[Audio]';
  if (/vcard/i.test(mime)) return '[Contact card]';
  if (/calendar/i.test(mime)) return '[Event]';
  if (mime.startsWith('image/')) return '[Picture]';
  return '[Attachment]';
}

export class MapConnection implements PhoneConnection {
  private address: string;
  private hooks: PhoneHooks;
  private session: string | null = null;
  private stopped = false;
  private trying = false;
  private syncing: Promise<void> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  /** Folders the phone said changed, listed once PUSH_DELAY_MS has passed and no sync is running. */
  private pushed = new Set<'inbox' | 'sent'>();
  private pushTimer: NodeJS.Timeout | null = null;
  private retryMs = RETRY_MIN_MS;
  private lastTry = 0;
  private contactsAt = 0;
  private contactsTried = 0;
  private contactsPulling: Promise<void> | null = null;
  /** What's been reported, by MAP handle. */
  private known = new Map<string, Known>();
  /** Whether the phone lists and sends MMS (its MAP record says so): Android's do, iPhones don't. */
  private mms = false;
  /** The phone's own numbers, as digits, learned from its listings: not one of the others in a group. */
  private own = new Set<string>();
  /** Where catching up on older picture and group messages has got to (catchUp), and whether any wouldn't come. */
  private catchUpAt = { folder: 0, offset: 0, failed: false, incomplete: false, listed: new Set<string>() };
  /** Picture messages the phone wouldn't give, and how many times it's been asked this connection. */
  private fetchFailures = new Map<string, number>();
  /** The biggest picture message worth asking for, from how much came of one that took too long. */
  private mmsLimit = { bytes: Infinity, at: 0 };
  /** Inbox listings unanswered in a row. */
  private listTimeouts = 0;

  constructor(address: string, hooks: PhoneHooks) {
    this.address = address;
    this.hooks = hooks;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.close();
  }

  /** The phone's event: something changed in `folder`. */
  private heard(folder: 'inbox' | 'sent'): void {
    this.pushed.add(folder);
    if (!this.pushTimer) this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      this.syncPushed();
    }, PUSH_DELAY_MS);
  }

  /** List what the phone said changed, unless a sync is running: its end does it then. */
  private syncPushed(): void {
    if (this.syncing || this.pushTimer || !this.pushed.size || !this.session) return;
    const folders = [...this.pushed];
    this.pushed.clear();
    void this.sync(folders);
  }

  private forgetSession(session: string): void {
    sessionGone.delete(session);
    sessionPushed.delete(session);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = null;
    this.pushed.clear();
  }

  refresh(): void {
    if (!this.session) return void this.connect();
    // One that's running may have listed the inbox already: again once it ends, which this hurries.
    if (this.syncing) for (const folder of ['inbox', 'sent'] as const) this.heard(folder);
    else void this.sync();
  }

  bluetoothChanged(): void {
    if (!this.session && !this.trying && Date.now() - this.lastTry > POKE_MS) void this.connect();
  }

  async send(addresses: string[], body: string): Promise<void> {
    if (!this.session) throw new Error('The phone isn’t connected.');
    // One MMS to all of them, where the phone sends MMS; a text to each where it doesn't.
    if (addresses.length > 1 && this.mms) return this.push(bMessageGroup(addresses, body));
    for (const address of addresses) await this.push(bMessage(address, body, this.mms ? 'lf' : 'crlf'));
  }

  private async push(bmessage: string): Promise<void> {
    const session = this.session;
    if (!session) throw new Error('The phone isn’t connected.');
    const file = scratchFile('bmsg');
    await fs.writeFile(file, bmessage, { mode: 0o600 });
    try {
      const args = new Map([
        ['Transparent', new Variant('b', false)],
        ['Retry', new Variant('b', true)],
        ['Charset', new Variant('s', 'utf8')],
      ]);
      const [transfer] = await call('PushMessage', session, MAP, 'ssa{sv}', [file, 'outbox', args]);
      await waitTransfer(transfer as string);
    } finally {
      void fs.rm(file, { force: true });
    }
  }

  markRead(ids: string[]): void {
    const session = this.session;
    if (!session) return;
    void (async () => {
      const whole: BackendMessage[] = [];
      for (const id of ids) {
        const handle = id.startsWith('bt:') ? id.slice(3) : null;
        if (!handle) continue;
        const objectPath = `${session}/message${handle}`;
        const known = this.known.get(handle);
        if (known?.partial) {
          // Fetching it is what reads it, on an iPhone.
          const body = await this.fetch(objectPath).catch(() => '');
          if (body) {
            known.partial = false;
            known.message = { ...known.message, body, read: true };
            whole.push(known.message);
          }
        } else {
          await call('Set', objectPath, PROPERTIES, 'ssv', [MESSAGE, 'Read', new Variant('b', true)]).catch(() => {});
        }
        if (known) known.read = true;
      }
      if (whole.length) this.hooks.messages(whole);
    })();
  }

  private close(): void {
    const session = this.session;
    this.session = null;
    if (!session) return;
    this.forgetSession(session);
    void call('RemoveSession', '/org/bluez/obex', CLIENT, 'o', [session]).catch(() => {});
  }

  private lost(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.session) this.forgetSession(this.session);
    this.session = null;
    if (this.stopped) return;
    this.hooks.status({ status: 'offline', error: null });
    this.retryMs = RETRY_MIN_MS;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.session || this.trying) return;
    this.trying = true;
    this.lastTry = Date.now();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.hooks.status({ status: 'connecting' });
    try {
      if (!(await obex())) throw new Error('Bluetooth messages aren’t available on this computer.');
      const [session] = await call('CreateSession', '/org/bluez/obex', CLIENT, 'sa{sv}', [this.address, new Map([['Target', new Variant('s', 'map')]])], SESSION_TIMEOUT_MS);
      if (this.stopped) {
        void call('RemoveSession', '/org/bluez/obex', CLIENT, 'o', [session]).catch(() => {});
        return;
      }
      this.session = session as string;
      sessionGone.set(this.session, () => this.lost());
      sessionPushed.set(this.session, (folder) => this.heard(folder));
      await this.enterMessages();
      this.mms = await this.supportsMms();
      // Picture messages the phone wouldn't give last time are asked for again.
      this.fetchFailures.clear();
      for (const [handle, k] of this.known) if (k.message.unfetched) this.known.delete(handle);
      this.catchUpAt = { folder: 0, offset: 0, failed: false, incomplete: false, listed: new Set() };
      this.listTimeouts = 0;
      this.retryMs = RETRY_MIN_MS;
      this.hooks.status({ status: 'connected', error: null, groupTexts: this.mms });
      // Contacts first, so texts announced on connecting come with names.
      await Promise.race([this.maybePullContacts(true), new Promise((resolve) => setTimeout(resolve, CONTACTS_WAIT_MS))]);
      await this.sync();
      // Lost, or stopped, during that first sync.
      if (!this.session) return;
      this.pollTimer = setInterval(() => {
        void this.sync();
        void this.maybePullContacts(false);
      }, POLL_MS);
    } catch (error) {
      const away = !this.session;
      this.close();
      const phone = (await bluetoothPhones().catch(() => null))?.find((p) => p.address.toUpperCase() === this.address.toUpperCase());
      const why = explain(error, phone?.platform ?? null);
      this.hooks.status({ status: 'offline', error: away && /in range/.test(why) ? null : why });
      this.scheduleRetry();
    } finally {
      this.trying = false;
    }
  }

  /** Whether the phone's MAP record lists MMS among its message types. */
  private async supportsMms(): Promise<boolean> {
    const session = this.session as string;
    const [types] = await call('Get', session, PROPERTIES, 'ss', [MAP, 'SupportedTypes']).catch(() => [null]);
    const list = unwrap(types);
    return Array.isArray(list) && list.some((t) => String(t).toUpperCase() === 'MMS');
  }

  /** Into telecom/msg, where the folders are. */
  private async enterMessages(): Promise<void> {
    const session = this.session as string;
    try {
      await call('SetFolder', session, MAP, 's', ['/telecom/msg']);
    } catch {
      await call('SetFolder', session, MAP, 's', ['/']).catch(() => {});
      await call('SetFolder', session, MAP, 's', ['telecom']);
      await call('SetFolder', session, MAP, 's', ['msg']);
    }
  }

  /**
   * List the folders for what's new or changed: both, deep enough to catch
   * up, on connecting and every POLL_MS; only what the phone's event named,
   * and only its newest few, when it tells of one. Texts are reported as each
   * folder is listed; picture messages are fetched after, while there's time.
   */
  private sync(pushed?: ('inbox' | 'sent')[]): Promise<void> {
    this.syncing ??= (async () => {
      try {
        const mms: { entry: Listed; outgoing: boolean }[] = [];
        for (const folder of pushed ?? ['inbox', 'sent']) {
          const listed = await this.list(folder, pushed ? PUSH_COUNT : LIST_COUNT).catch((error) => {
            // A phone without a sent folder (an iPhone) says so; anything else is the session.
            if (folder === 'inbox') throw error;
            return null;
          });
          if (folder === 'inbox') this.listTimeouts = 0;
          if (!listed) continue;
          if (listed.texts.length) this.hooks.messages(listed.texts);
          for (const entry of listed.mms) mms.push({ entry, outgoing: folder !== 'inbox' });
        }
        const until = Date.now() + MMS_BUDGET_MS;
        // Reported together: only so many of those that come at once are announced (phone.mts).
        const pictures: BackendMessage[] = [];
        try {
          for (const { entry, outgoing } of mms) {
            // The next sync lists what's left again, after any new texts.
            if (!this.session || this.pushed.size || Date.now() >= until) break;
            const message = await this.listedMms(entry, outgoing);
            if (message) pictures.push(message);
          }
        } finally {
          if (pictures.length) this.hooks.messages(pictures);
        }
        if (!pushed && !this.pushed.size && Date.now() < until && this.mms && this.catchUpAt.folder < 2 && this.hooks.olderMmsPending()) await this.catchUp(until);
      } catch (error) {
        if (!this.session) return;
        if (/not connected|disconnected|closed|reset|NotConnected|No such/i.test(String(error))) this.lost();
        else if (error instanceof DBusError && /Timeout|NoReply/.test(error.type) && ++this.listTimeouts >= LIST_TIMEOUTS) {
          // Its queue is stuck behind something: a new session starts with an empty one.
          console.warn('phone: the message session stopped answering, connecting again');
          this.close();
          this.lost();
        }
      } finally {
        this.syncing = null;
        // What the phone told of while this ran.
        this.syncPushed();
      }
    })();
    return this.syncing;
  }

  /** A folder's newest: its new or changed texts, and every picture message, for listedMms to go through. */
  private async list(folder: string, count = LIST_COUNT): Promise<{ texts: BackendMessage[]; mms: Listed[] }> {
    const session = this.session;
    if (!session) return { texts: [], mms: [] };
    const filter = new Map([
      ['MaxCount', new Variant('q', count)],
      ['SubjectLength', new Variant('y', 255)],
    ]);
    const [listing] = await call('ListMessages', session, MAP, 'sa{sv}', [folder, filter], SESSION_TIMEOUT_MS);
    const outgoing = folder !== 'inbox';
    const listed: Listed[] = [];
    for (const [objectPath, rawProps] of listing as Map<string, Map<string, unknown>>) {
      const props = new Map([...rawProps].map(([k, v]) => [k, unwrap(v)]));
      const type = String(props.get('Type') ?? '');
      if (type === 'email') continue;
      const handle = objectPath.slice(objectPath.lastIndexOf('/message') + '/message'.length);
      listed.push({ objectPath, handle, props, type });
      // A text's listing names the phone's own number: as the recipient of one received, the sender of one sent.
      if (type.startsWith('sms')) this.learnOwn(String((outgoing ? props.get('SenderAddress') : props.get('RecipientAddress')) ?? ''));
    }
    const texts: BackendMessage[] = [];
    for (const entry of listed) {
      if (entry.type === 'mms') continue;
      const message = await this.listedText(entry, outgoing);
      if (message) texts.push(message);
    }
    return { texts, mms: listed.filter((entry) => entry.type === 'mms') };
  }

  /** Whether a picture message is bigger than this phone gets across before it's given up on. */
  private tooBig(props: Map<string, unknown>): boolean {
    return Date.now() - this.mmsLimit.at < MMS_LIMIT_KEEP_MS && Number(props.get('Size') ?? 0) > this.mmsLimit.bytes;
  }

  /**
   * Older picture and group messages, which this computer kept as texts
   * (and stand-ins for ones it couldn't read: see the end)
   * before it read MMS whole, filed under whoever sent them: the newest
   * listing (LIST_COUNT) never reaches them again, so each folder's MMS are
   * paged through once, a few fetched each sync, and none started after
   * `until` (but the first) or once a listing is asked for, so new texts
   * aren't kept waiting, and every one this computer has from before is
   * read again (listedMms), which moves it into its group. Ones it never had
   * stay on the phone. Once both folders are through, the phone doesn't do
   * it again.
   */
  private async catchUp(until: number): Promise<void> {
    const session = this.session;
    if (!session) return;
    const folders = ['inbox', 'sent'];
    const outMessages: BackendMessage[] = [];
    let fetches = 0;
    let pages = 0;
    const enough = () => fetches >= CATCH_UP_FETCHES || !this.session || this.pushed.size > 0 || (fetches > 0 && Date.now() >= until);
    while (this.catchUpAt.folder < folders.length && !enough() && pages < CATCH_UP_PAGES) {
      const folder = folders[this.catchUpAt.folder];
      const filter = new Map([
        ['Offset', new Variant('q', this.catchUpAt.offset)],
        ['MaxCount', new Variant('q', CATCH_UP_PAGE)],
        ['SubjectLength', new Variant('y', 255)],
        // MAP's type filter names the types to leave out: everything but MMS.
        ['Types', new Variant('as', ['sms', 'email'])],
      ]);
      pages++;
      let listing: Map<string, Map<string, unknown>>;
      try {
        [listing] = (await call('ListMessages', session, MAP, 'sa{sv}', [folder, filter], SESSION_TIMEOUT_MS)) as [Map<string, Map<string, unknown>>];
      } catch (error) {
        // A folder the phone hasn't got: on to the next, though what it lists is then not all there is.
        if (/not connected|disconnected|closed|reset|NotConnected/i.test(String(error))) throw error;
        this.catchUpAt = { ...this.catchUpAt, folder: this.catchUpAt.folder + 1, offset: 0, incomplete: true };
        continue;
      }
      let seen = 0;
      let cut = false;
      for (const [objectPath, rawProps] of listing) {
        seen++;
        const props = new Map([...rawProps].map(([k, v]) => [k, unwrap(v)]));
        if (String(props.get('Type') ?? '') !== 'mms') continue;
        const handle = objectPath.slice(objectPath.lastIndexOf('/message') + '/message'.length);
        this.catchUpAt.listed.add(`bt:${handle}`);
        if (this.known.has(handle)) {
          // Given up on already, as one of the newest.
          if (this.fetchFailures.has(handle)) this.catchUpAt.failed = true;
          continue;
        }
        const kept = this.hooks.stored(`bt:${handle}`);
        if (!kept || kept.mms) continue;
        if (enough()) {
          cut = true;
          break;
        }
        fetches++;
        const message = await this.listedMms({ objectPath, handle, props, type: 'mms' }, folder !== 'inbox');
        if (message && !message.unfetched) outMessages.push(message);
        // Not marked done while any wouldn't come: the next connection goes through again for them.
        if (this.fetchFailures.has(handle)) this.catchUpAt.failed = true;
      }
      // Where the next sync picks up; a page cut short is read again, which skips what's done.
      if (cut) break;
      if (seen < CATCH_UP_PAGE) this.catchUpAt = { ...this.catchUpAt, folder: this.catchUpAt.folder + 1, offset: 0 };
      else this.catchUpAt.offset += CATCH_UP_PAGE;
    }
    if (outMessages.length) this.hooks.messages(outMessages);
    if (this.catchUpAt.folder < folders.length) return;
    // Every MMS the phone has is listed now: one kept here only as a stand-in
    // that it no longer lists was a download notice, which Android deletes
    // once it has the message and writes that under an id of its own.
    if (!this.catchUpAt.incomplete) this.hooks.forgetStaleMms(this.catchUpAt.listed);
    if (!this.catchUpAt.failed) this.hooks.olderMmsDone();
  }

  private learnOwn(address: string): void {
    const d = digits(address);
    if (d.length >= 7) this.own.add(d);
  }

  private async listedText({ objectPath, handle, props }: Listed, outgoing: boolean): Promise<BackendMessage | null> {
    const read = props.get('Read') === true;
    const known = this.known.get(handle);
    if (known && known.read === read && !(read && known.partial)) return null;
    const subject = String(props.get('Subject') ?? '');
    const size = Number(props.get('Size') ?? 0);
    // The listing's subject is the text, cut short (an iPhone's at 128
    // characters). Android's also leaves out its line breaks and emoji (its
    // listing drops control characters and surrogates) and gives the size in
    // UTF-16 units, so a subject one unit short of it is missing something:
    // taken for the text, a link before a line break ran into the next line.
    const cut = !known?.message.body && (this.mms ? size > subject.length : size > Buffer.byteLength(subject, 'utf8') + 2);
    let partial = known ? known.partial : cut;
    let body = known?.message.body ?? subject;
    // On an iPhone a whole text is fetched only once it's read: fetching
    // reads it there, and it can't be set back to unread. Android leaves it
    // unread.
    if (partial && (read || this.mms)) {
      const whole = await this.fetch(objectPath).catch(() => '');
      if (whole) {
        body = whole;
        partial = false;
      }
    }
    const other = String((outgoing ? props.get('RecipientAddress') ?? props.get('Recipient') : props.get('SenderAddress') ?? props.get('Sender')) ?? '');
    const message: BackendMessage = {
      id: `bt:${handle}`,
      threadId: digits(other) || other || 'unknown',
      addresses: other ? [other] : [],
      sender: outgoing ? null : other || null,
      body: partial && !body.endsWith('…') ? `${body}…` : body,
      time: parseTimestamp(props.get('Timestamp')),
      outgoing,
      read: outgoing || read,
      images: [],
    };
    this.known.set(handle, { read, partial, message });
    return message;
  }

  /**
   * A picture or group message: fetched whole, attachments and all, the
   * first time it's listed (or kept from before, if this computer has it
   * whole already), then only its read state followed.
   */
  private async listedMms({ objectPath, handle, props }: Listed, outgoing: boolean): Promise<BackendMessage | null> {
    const read = props.get('Read') === true;
    const id = `bt:${handle}`;
    const known = this.known.get(handle);
    if (known) {
      if (known.read === read) return null;
      known.read = read;
      known.message = { ...known.message, read: outgoing || read };
      return known.message;
    }
    const kept = this.hooks.stored(id);
    if (kept?.mms) {
      const message = { ...kept, read: outgoing || read };
      this.known.set(handle, { read, partial: false, message });
      return kept.read === message.read ? null : message;
    }
    let whole = '';
    const tooBig = this.tooBig(props);
    try {
      if (!tooBig) whole = await this.fetch(objectPath, true);
    } catch (error) {
      // One of which nothing came says nothing of the phone's speed: it waited behind something, or the phone went out of range.
      if (error instanceof TransferTimeout && error.bytes > 0) this.mmsLimit = { bytes: Math.max(MMS_LIMIT_MIN, error.bytes / MMS_ENCODING), at: Date.now() };
      console.warn('phone: fetching a picture message failed', error instanceof Error ? error.message : error);
    }
    const listedOther = String((outgoing ? props.get('RecipientAddress') ?? props.get('Recipient') : props.get('SenderAddress') ?? props.get('Sender')) ?? '');
    const time = parseTimestamp(props.get('Timestamp'));
    if (!whole) {
      // Android lists an MMS as it arrives, before it has downloaded it, and
      // won't give it until then: it's tried again each sync, and only after
      // a few tries shown, as a placeholder under whoever sent it, until the
      // next connection tries again. One too big to ask for waits as many
      // syncs: it may be Android's notice of one it's downloading, which goes
      // away once it has, the message coming under an id of its own.
      const tries = (this.fetchFailures.get(handle) ?? 0) + 1;
      this.fetchFailures.set(handle, tries);
      if (tries < MMS_TRIES) return null;
      const message: BackendMessage = {
        id,
        threadId: kept?.threadId ?? (digits(listedOther) || listedOther || 'unknown'),
        addresses: kept?.addresses ?? (listedOther ? [listedOther] : []),
        sender: outgoing ? null : kept?.sender ?? (listedOther || null),
        body: '',
        time,
        outgoing,
        read: outgoing || read,
        images: [],
        unfetched: true,
      };
      this.known.set(handle, { read, partial: false, message });
      return message;
    }
    this.fetchFailures.delete(handle);
    const mms = await parseMms(whole);
    const sender = outgoing ? null : mms.from[0]?.address || listedOther || null;
    // Received by the phone, and to one number: that number is the phone's own.
    if (!outgoing && mms.to.length === 1 && sender && digits(mms.to[0].address) !== digits(sender)) this.learnOwn(mms.to[0].address);
    const everyone = [...(outgoing ? [] : mms.from), ...mms.to, ...mms.cc].map((a) => a.address);
    const others: string[] = [];
    const seen = new Set<string>();
    for (const address of everyone) {
      const key = digits(address) || address.toLowerCase();
      if (seen.has(key) || this.own.has(key)) continue;
      seen.add(key);
      others.push(address);
    }
    if (others.length === 0 && listedOther) others.push(listedOther);
    const threadId = others.length > 1 ? groupThreadId(others) : digits(others[0] ?? '') || others[0] || 'unknown';
    const labels = mms.others.map(attachmentLabel);
    const message: BackendMessage = {
      id,
      threadId,
      addresses: others,
      sender,
      body: [mms.text, ...labels].filter(Boolean).join('\n'),
      time,
      outgoing,
      read: outgoing || read,
      images: mms.images,
      mms: true,
    };
    this.known.set(handle, { read, partial: false, message });
    return message;
  }

  /** A message's whole text, or with `attachments` the whole bMessage, its pictures in it. */
  private async fetch(objectPath: string, attachments = false): Promise<string> {
    const file = scratchFile('bmsg');
    try {
      const [transfer] = await call('Get', objectPath, MESSAGE, 'sb', [file, attachments], SESSION_TIMEOUT_MS);
      await waitTransfer(transfer as string);
      const text = await fs.readFile(file, 'utf8');
      return attachments ? text : bMessageText(text);
    } finally {
      void fs.rm(file, { force: true });
    }
  }

  /** Fetch contacts if they're stale, and failed ones again after a while. */
  private maybePullContacts(now: boolean): Promise<void> {
    if (this.contactsPulling) return this.contactsPulling;
    if (Date.now() - this.contactsAt < CONTACTS_MS) return Promise.resolve();
    if (!now && Date.now() - this.contactsTried < CONTACTS_RETRY_MS) return Promise.resolve();
    this.contactsTried = Date.now();
    this.contactsPulling = this.pullContacts().finally(() => {
      this.contactsPulling = null;
    });
    return this.contactsPulling;
  }

  private async pullContacts(): Promise<void> {
    if (!(await obex())) return;
    let session: string | null = null;
    const file = scratchFile('vcf');
    try {
      [session] = (await call('CreateSession', '/org/bluez/obex', CLIENT, 'sa{sv}', [this.address, new Map([['Target', new Variant('s', 'pbap')]])], SESSION_TIMEOUT_MS)) as [string];
      await call('Select', session, PBAP, 'ss', ['int', 'pb']);
      const filters = new Map([['Format', new Variant('s', 'vcard30')]]);
      const [transfer] = await call('PullAll', session, PBAP, 'sa{sv}', [file, filters], SESSION_TIMEOUT_MS);
      await waitTransfer(transfer as string);
      const contacts = parseVCards(await fs.readFile(file, 'utf8'));
      // None is what a phone with Sync Contacts off sends: ask again later.
      if (contacts.length) {
        this.contactsAt = Date.now();
        this.hooks.contacts(contacts);
      }
    } catch (error) {
      // Contacts are a nicety: the phone may not share them ("Sync Contacts" off).
      console.warn('phone: fetching contacts failed', error instanceof Error ? error.message : error);
    } finally {
      void fs.rm(file, { force: true });
      if (session) void call('RemoveSession', '/org/bluez/obex', CLIENT, 'o', [session]).catch(() => {});
    }
  }
}

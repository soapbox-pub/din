// New texts from a phone while its picture messages are too big for
// Bluetooth (electron/phone-map.mts), against a stand-in for obexd that does
// one thing at a time in a session, as obexd does.

import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendMessage, LiveStatus, PhoneHooks } from '../phone.mts';

const TRANSFER = 'org.bluez.obex.Transfer1';
/** What a Pixel 9 managed. */
const BYTES_PER_SECOND = 27_000;

type Op = { path: string; ms: number; done: () => void; bytes?: number; timers: NodeJS.Timeout[] };
type Item = { handle: string; type: string; size: number; time: string; sender: string; subject: string };

/** obexd with one phone: its requests queue, and go on when nobody waits for them any more. */
const phone = vi.hoisted(() => ({
  bus: null as unknown,
  inbox: [] as unknown[],
  sent: [] as unknown[],
  /** The inbox's older picture messages, which only catching up lists. */
  older: [] as unknown[],
  sessions: 0,
  fetched: [] as string[],
  cancelled: 0,
  stuck: false,
}));

// Files at once, so how busy the computer is doesn't matter to the clock below.
vi.mock('node:fs/promises', async () => {
  const sync = await vi.importActual<typeof import('node:fs')>('node:fs');
  const promises = {
    readFile: async (file: string) => sync.readFileSync(file, 'utf8'),
    writeFile: async (file: string, data: string, options: { mode: number }) => sync.writeFileSync(file, data, options),
    rm: async (file: string) => sync.rmSync(file, { force: true }),
  };
  return { ...promises, default: promises };
});
vi.mock('../bluetooth.mts', () => ({ bluetoothPhones: async () => [] }));
vi.mock('../native-display.mts', () => ({ sessionBusAddress: async () => 'fake' }));
vi.mock('../phone-mms.mts', () => ({
  bMessageGroup: () => '',
  parseMms: async () => ({ from: [{ name: '', address: '+15550002222' }], to: [], cc: [], text: 'picture', images: [], others: [] }),
}));
vi.mock('../dbus.mts', async (original) => {
  const real = await original<typeof import('../dbus.mts')>();
  return { ...real, DBusConnection: { connect: async () => phone.bus } };
});

const { DBusError, Variant } = await import('../dbus.mts');
const { MapConnection } = await import('../phone-map.mts');

class FakeObexd {
  private subscribers: { interface: string; callback: (message: unknown) => void }[] = [];
  private queue: Op[] = [];
  private running: Op | null = null;
  private next = 1;

  subscribe(match: { interface: string }, callback: (message: unknown) => void) {
    this.subscribers.push({ interface: match.interface, callback });
    return () => {};
  }

  async bus(member: string) {
    return member === 'GetNameOwner' ? [':1.1'] : [];
  }

  private changed(path: string, props: [string, unknown][]) {
    for (const s of this.subscribers) {
      if (s.interface === 'org.freedesktop.DBus.Properties') s.callback({ path, body: [TRANSFER, new Map(props), []] });
    }
  }

  private run() {
    if (this.running || phone.stuck) return;
    const op = this.queue.shift();
    if (!op) return;
    this.running = op;
    for (let ms = 1000; ms < op.ms && op.bytes; ms += 1000) {
      op.timers.push(setTimeout(() => this.changed(op.path, [['Transferred', new Variant('t', BigInt((ms / 1000) * BYTES_PER_SECOND))]]), ms));
    }
    op.timers.push(setTimeout(() => this.end(op, true), op.ms));
  }

  private end(op: Op, complete: boolean) {
    op.timers.forEach(clearTimeout);
    this.queue = this.queue.filter((x) => x !== op);
    if (this.running === op) this.running = null;
    if (complete) op.done();
    this.run();
  }

  private request(ms: number, done: () => void, bytes?: number): string {
    const path = `/transfer${this.next++}`;
    this.queue.push({ path, ms, done, bytes, timers: [] });
    this.run();
    return path;
  }

  call({ path, member, body = [], timeout = 25_000 }: { path: string; member: string; body?: unknown[]; timeout?: number }): Promise<unknown[]> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new DBusError('org.freedesktop.DBus.Error.Timeout', `${member} timed out`)), timeout);
      const reply = (...values: unknown[]) => {
        clearTimeout(timer);
        resolve(values);
      };
      if (member === 'CreateSession') {
        if ((body[1] as Map<string, { value: unknown }>).get('Target')?.value !== 'map') {
          clearTimeout(timer);
          return reject(new Error('no contacts here'));
        }
        return reply(`/session${++phone.sessions}`);
      }
      if (member === 'RemoveSession') {
        for (const op of [...this.queue, ...(this.running ? [this.running] : [])]) op.timers.forEach(clearTimeout);
        this.queue = [];
        this.running = null;
        phone.stuck = false;
        return reply();
      }
      if (member === 'Cancel') {
        phone.cancelled++;
        const op = [this.running, ...this.queue].find((x) => x?.path === path);
        if (op) this.end(op, false);
        return reply();
      }
      if (member === 'Get' && body[1] === 'SupportedTypes') return reply(new Variant('as', ['SMS_GSM', 'MMS']));
      if (member === 'ListMessages') {
        const [folder, filter] = body as [string, Map<string, unknown>];
        const items = () => (!filter.has('Types') ? phone[folder as 'inbox' | 'sent'] : folder === 'inbox' ? phone.older : []) as Item[];
        this.request(200, () => reply(new Map(items().map((m) => [
          `${path}/message${m.handle}`,
          new Map(Object.entries({ Type: m.type, Size: m.size, Timestamp: m.time, SenderAddress: m.sender, Subject: m.subject, Read: false })
            .map(([k, v]) => [k, new Variant(typeof v === 'string' ? 's' : typeof v === 'boolean' ? 'b' : 't', v)])),
        ]))));
        return;
      }
      if (member === 'Get') {
        const handle = path.slice(path.lastIndexOf('message') + 'message'.length);
        const item = ([...phone.inbox, ...phone.sent, ...phone.older] as Item[]).find((m) => m.handle === handle)!;
        const bytes = item.size * 1.37;
        phone.fetched.push(handle);
        const transfer = this.request((bytes / BYTES_PER_SECOND) * 1000, () => {
          fs.writeFileSync(body[0] as string, 'BEGIN:BMSG', { mode: 0o600 });
          this.changed(transfer, [['Status', new Variant('s', 'complete')]]);
        }, bytes);
        return reply(transfer, new Map());
      }
      reply();
    });
  }
}

const picture = (n: number, size: number): Item => ({ handle: `9${n}`, type: 'mms', size, time: '20260101T120000', sender: '+15550002222', subject: '' });
const text = (n: number, subject = 'Your code is 000000'): Item => ({ handle: `1${n}`, type: 'sms-gsm', size: subject.length, time: '20260102T090000', sender: '55555', subject });

/** Let `ms` go by. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 500) {
    await vi.advanceTimersByTimeAsync(Math.min(500, left));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe('MapConnection with picture messages too big for Bluetooth', () => {
  const got = new Map<string, BackendMessage>();
  let status: Partial<LiveStatus> = {};
  let connection: InstanceType<typeof MapConnection>;
  let olderPending = false;

  const hooks: PhoneHooks = {
    status: (patch) => { status = { ...status, ...patch }; },
    messages: (list) => { for (const m of list) got.set(m.id, m); },
    contacts: () => {},
    stored: (id) => got.get(id) ?? null,
    olderMmsPending: () => olderPending,
    olderMmsDone: () => { olderPending = false; },
    forgetStaleMms: () => {},
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    phone.bus ??= new FakeObexd();
    Object.assign(phone, { inbox: [], sent: [], older: [], sessions: 0, fetched: [], cancelled: 0, stuck: false });
    got.clear();
    status = {};
    olderPending = false;
  });

  afterEach(async () => {
    connection.stop();
    await pass(1000);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Ten photos sent to a group, 4 to 9.5 MB each.
  const photos = [8_000_000, 5_500_000, 9_500_000, 5_000_000, 6_000_000, 4_500_000, 4_000_000, 4_500_000, 5_000_000, 4_500_000].map((size, i) => picture(i, size));

  it('reports texts before fetching any picture message', async () => {
    phone.inbox = [text(1)];
    phone.sent = photos;
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(3000);
    expect(got.has('bt:11')).toBe(true);
  });

  it('has a text that comes while they are being fetched within a minute or so', async () => {
    phone.sent = photos;
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(20_000);
    phone.inbox = [text(2)];
    await pass(65_000);
    expect(got.has('bt:12')).toBe(true);
  });

  it('gives up on one that takes too long, and shows the rest without asking for them', async () => {
    phone.sent = photos;
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(5 * 60_000);
    expect(phone.fetched).toEqual(['90']);
    expect(phone.cancelled).toBe(1);
    expect([...got.values()].filter((m) => m.unfetched)).toHaveLength(10);
    // From then on a text is there at the next listing.
    phone.inbox = [text(3)];
    await pass(21_000);
    expect(got.has('bt:13')).toBe(true);
    expect(phone.sessions).toBe(1);
  });

  it('still fetches picture messages of an ordinary size', async () => {
    phone.sent = photos;
    phone.inbox = [picture(50, 600_000), picture(51, 900_000)];
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(5 * 60_000);
    expect(got.get('bt:950')?.mms).toBe(true);
    expect(got.get('bt:951')?.mms).toBe(true);
  });

  it('replaces a session that stops answering, and catches up', async () => {
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(3000);
    expect(status.status).toBe('connected');
    phone.stuck = true;
    phone.inbox = [text(4)];
    await pass(3 * 60_000);
    expect(phone.sessions).toBeGreaterThan(1);
    expect(status.status).toBe('connected');
    expect(got.has('bt:14')).toBe(true);
  });

  it('asks once for one that is listed as small enough, but too big once encoded', async () => {
    phone.inbox = [picture(1, 1_400_000)];
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(5 * 60_000);
    expect(phone.fetched).toEqual(['91']);
  });

  it('does not show the notice of one the phone is still downloading', async () => {
    phone.inbox = [picture(1, 8_000_000)];
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(3 * 60_000);
    phone.inbox = [picture(20, 2_000_000), picture(1, 8_000_000)];
    await pass(21_000);
    phone.inbox = [picture(21, 2_000_000), picture(1, 8_000_000)];
    await pass(3 * 60_000);
    expect(got.has('bt:920')).toBe(false);
    expect(got.get('bt:921')?.unfetched).toBe(true);
  });

  /** Older picture messages, kept here as texts from before. */
  function keepOlder(items: Item[]) {
    phone.older = items;
    olderPending = true;
    for (const { handle } of items) {
      got.set(`bt:${handle}`, { id: `bt:${handle}`, threadId: '5550002222', addresses: ['+15550002222'], sender: '+15550002222', body: '…', time: 1, outgoing: false, read: false, images: [] });
    }
  }

  it('is not done catching up while older ones are too big to ask for', async () => {
    phone.inbox = [picture(1, 8_000_000)];
    keepOlder([picture(70, 5_000_000), picture(71, 600_000)]);
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(10 * 60_000);
    expect(phone.fetched).toEqual(['91', '971']);
    expect(got.get('bt:971')?.mms).toBe(true);
    expect(olderPending).toBe(true);
  });

  it('has a text that comes while catching up, and catches up on the rest after', async () => {
    keepOlder(Array.from({ length: 10 }, (_, i) => picture(60 + i, 1_000_000)));
    connection = new MapConnection('00:00:00:00:00:01', hooks);
    await pass(5000);
    phone.inbox = [text(5)];
    connection.refresh();
    await pass(60_000);
    expect(got.has('bt:15')).toBe(true);
    await pass(20 * 60_000);
    expect(phone.fetched).toHaveLength(10);
    expect(olderPending).toBe(false);
  });
});

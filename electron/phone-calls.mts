// Phone calls on this computer (window.dinos.phone's calls), through the
// user's phone: this computer is a hands-free kit to it, as a car is.
//
// PipeWire speaks Bluetooth's Hands-Free Profile, and offers it on the
// session bus as org.pipewire.Telephony: the phones connected for calls
// ("audio gateways", /org/pipewire/Telephony/ag0) and the calls on each
// (…/ag0/call0), with methods to dial, answer, hold, press keys and hang up.
// WirePlumber turns it on with the hfp_hf role (os/configuration.nix). A
// phone connected for texts alone is asked to connect for calls too
// (connectService); one that was told not to share calls with this computer
// hangs up on that at once, and `error` says where to allow it.
//
// A call's sound stays on the phone unless the call was made or answered
// here: the phone is refused (RejectSCO) when it would send it, except
// while there's such a call. phone-audio.mts takes it from there.
//
// A call can be the Assistant's to make: the user watches, tells it things,
// can listen in on it, and can take it over. It talks through OpenAI's
// GPT-Live, which hears and speaks at once (phone-live.mts), when the user
// has connected OpenAI and wants real-time calls, or else on this computer
// (phone-agent.mts).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { randomUUID } from 'node:crypto';
import { connectService } from './bluetooth.mts';
import { DBusConnection, Variant, unwrap, type Message } from './dbus.mts';
import { agentMissing, PhoneAgent, type AgentHooks, type CallAgent } from './phone-agent.mts';
import { LiveAgent, liveKey } from './phone-live.mts';
import { CallAudio, releaseCallAudio, type CallAudioMode } from './phone-audio.mts';
import type { PhoneCall, PhoneCallState, PhoneDialOptions } from '../src/lib/phone.ts';

const SERVICE = 'org.pipewire.Telephony';
const ROOT = '/org/pipewire/Telephony';
const GATEWAY = 'org.pipewire.Telephony.AudioGateway1';
const TRANSPORT = 'org.pipewire.Telephony.AudioGatewayTransport1';
const CALL = 'org.pipewire.Telephony.Call1';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const PROPERTIES = 'org.freedesktop.DBus.Properties';
/** Hands-Free Audio Gateway: the phone's side of it. */
const HFP_AG_UUID = '0000111f-0000-1000-8000-00805f9b34fb';

/** How long a phone takes to be ready for calls after it's asked, or to hang up on being asked. */
const CONNECT_MS = 8000;
/** A phone that wouldn't is asked again after this (or when a call is wanted). */
const RETRY_MS = 10 * 60_000;
/** A call that hasn't shown up on the phone this long after dialing it isn't going to. */
const DIAL_MS = 20_000;
/** The phone moves a call's sound here by itself as it's made or answered; past this it's asked to. */
const SOUND_MS = 1500;
/** The Assistant lets it ring this long. */
const RING_MS = 75_000;
/** Ended calls kept. */
const MAX_ENDED = 20;

const EMERGENCY = new Set(['911', '112', '999', '000', '110', '119', '118', '111', '100', '101', '102', '108', '988', '990', '995', '997', '998']);

export interface CallPhone {
  id: string;
  name: string;
  address: string;
}

interface Deps {
  phones(): CallPhone[];
  /** Whether a phone is connected for its texts, so near enough for calls. */
  connected(phoneId: string): boolean;
  nameFor(phoneId: string, number: string): string | null;
  /** Whether a phone can make calls changed. */
  readyChanged(): void;
  callsChanged(calls: PhoneCall[]): void;
}

interface Gateway {
  path: string;
  address: string;
  /** The link the sound comes over: idle, pending, active or error. */
  sound: string;
}

/** A call as it's run: what the UI is told, and what runs it. */
interface Live {
  call: PhoneCall;
  gateway: string;
  /** The call's object, once the phone has it. */
  path: string | null;
  audio: CallAudio | null;
  agent: CallAgent | null;
  soundTimer: NodeJS.Timeout | null;
  ringTimer: NodeJS.Timeout | null;
}

let deps: Deps | null = null;
let bus: DBusConnection | null = null;
let owner: string | null = null;
let offOwner: (() => void)[] = [];
const gateways = new Map<string, Gateway>();
let calls: Live[] = [];
const attempts = new Map<string, { at: number; error: string | null; running: Promise<void> | null }>();
let emitTimer: NodeJS.Timeout | null = null;

const same = (a: string, b: string): boolean => a.toUpperCase() === b.toUpperCase();
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function emit(): void {
  if (emitTimer) return;
  emitTimer = setTimeout(() => {
    emitTimer = null;
    deps?.callsChanged(listCalls());
  }, 40);
}

export function listCalls(): PhoneCall[] {
  return calls.map((c) => c.call);
}

/** Whether calls can be made through a phone, and why not when it's connected and won't. */
export function callsReady(phone: CallPhone): { calls: boolean; callsError: string | null } {
  const ready = !!gatewayOf(phone.address);
  return { calls: ready, callsError: ready ? null : attempts.get(phone.id)?.error ?? null };
}

function gatewayOf(address: string): Gateway | undefined {
  return [...gateways.values()].find((g) => same(g.address, address));
}

// ---------------------------------------------------------------------------
// PipeWire's telephony service
// ---------------------------------------------------------------------------

function method(path: string, iface: string, member: string, signature = '', body: unknown[] = []): Promise<unknown[]> {
  if (!bus || !owner) return Promise.reject(new Error('Calls aren’t available: PipeWire isn’t offering them.'));
  return bus.call({ destination: SERVICE, path, interface: iface, member, signature, body, timeout: 15_000 });
}

function refuseSound(gateway: string, refuse: boolean): Promise<unknown> {
  return method(gateway, PROPERTIES, 'Set', 'ssv', [TRANSPORT, 'RejectSCO', new Variant('b', refuse)]);
}

type Props = Map<string, unknown>;

async function managed(path: string): Promise<Map<string, Map<string, Props>>> {
  const [objects] = await method(path, OBJECT_MANAGER, 'GetManagedObjects');
  return objects as Map<string, Map<string, Props>>;
}

async function connect(): Promise<void> {
  const b = await DBusConnection.connect(process.env.DBUS_SESSION_BUS_ADDRESS);
  if (!b) return;
  bus = b;
  b.onClose = () => {
    if (bus !== b) return;
    bus = null;
    gone();
    setTimeout(() => void connect(), 5000);
  };
  b.subscribe({ interface: 'org.freedesktop.DBus', member: 'NameOwnerChanged' }, (m) => {
    if (m.sender !== 'org.freedesktop.DBus' || m.body[0] !== SERVICE) return;
    const next = String(m.body[2] ?? '');
    gone();
    if (next) void appeared(next);
  });
  try {
    const [name] = await b.bus('GetNameOwner', 's', [SERVICE]);
    if (!owner) await appeared(String(name));
  } catch {
    // Not there (yet): PipeWire's elsewhere, or without it.
  }
}

async function appeared(name: string): Promise<void> {
  const b = bus;
  if (!b) return;
  owner = name;
  offOwner = [
    b.subscribe({ sender: name, interface: OBJECT_MANAGER, member: 'InterfacesAdded' }, (m) => {
      const [path, ifaces] = m.body as [string, Map<string, Props>];
      added(path, ifaces);
    }),
    b.subscribe({ sender: name, interface: OBJECT_MANAGER, member: 'InterfacesRemoved' }, (m) => {
      const [path, ifaces] = m.body as [string, string[]];
      if (ifaces.includes(CALL)) callGone(path);
      else if (ifaces.includes(GATEWAY)) gatewayGone(path);
    }),
    b.subscribe({ sender: name, interface: PROPERTIES, member: 'PropertiesChanged' }, propertiesChanged),
  ];
  try {
    for (const [path, ifaces] of await managed(ROOT)) added(path, ifaces);
  } catch (error) {
    console.error('phone: reading the phones that share calls failed', error);
  }
  checkPhones();
}

function gone(): void {
  for (const off of offOwner) off();
  offOwner = [];
  owner = null;
  for (const path of [...gateways.keys()]) gatewayGone(path);
}

function added(path: string, ifaces: Map<string, Props>): void {
  const gateway = ifaces.get(GATEWAY);
  const transport = ifaces.get(TRANSPORT);
  if (gateway || transport) {
    const known = gateways.get(path);
    const g = known ?? { path, address: '', sound: 'idle' };
    if (gateway) g.address = String(unwrap(gateway.get('Address')) ?? g.address);
    if (transport) g.sound = String(unwrap(transport.get('State')) ?? g.sound);
    gateways.set(path, g);
    if (known) return;
    void refuseSound(path, true).catch(() => {});
    void managed(path).then(
      (objects) => {
        for (const [callPath, callIfaces] of objects) added(callPath, callIfaces);
      },
      () => {},
    );
    deps?.readyChanged();
    return;
  }
  const call = ifaces.get(CALL);
  if (call) callChanged(path, call);
}

function gatewayGone(path: string): void {
  if (!gateways.delete(path)) return;
  for (const live of calls) if (live.gateway === path && live.call.state !== 'ended') ended(live, 'The phone disconnected.');
  deps?.readyChanged();
}

function propertiesChanged(m: Message): void {
  const [iface, changed] = m.body as [string, Props];
  const path = m.path ?? '';
  if (iface === CALL) return callChanged(path, changed);
  const g = gateways.get(path);
  if (!g) return;
  if (iface === GATEWAY && changed.has('Address')) {
    g.address = String(unwrap(changed.get('Address')) ?? '');
    deps?.readyChanged();
  }
  if (iface === TRANSPORT && changed.has('State')) {
    g.sound = String(unwrap(changed.get('State')) ?? '');
    soundChanged(g);
  }
}

// ---------------------------------------------------------------------------
// Connecting a phone for calls
// ---------------------------------------------------------------------------

/** Ask phones that are near and aren't sharing calls to. */
export function checkPhones(): void {
  if (!deps || !owner) return;
  for (const phone of deps.phones()) {
    if (gatewayOf(phone.address) || !deps.connected(phone.id)) continue;
    const last = attempts.get(phone.id);
    if (last && (last.running || Date.now() - last.at < RETRY_MS)) continue;
    void connectCalls(phone).catch(() => {});
  }
}

function connectCalls(phone: CallPhone): Promise<void> {
  const last = attempts.get(phone.id);
  if (last?.running) return last.running;
  const attempt: { at: number; error: string | null; running: Promise<void> | null } = { at: Date.now(), error: last?.error ?? null, running: null };
  attempts.set(phone.id, attempt);
  attempt.running = (async () => {
    // Its texts connect first, and some phones connect for calls by themselves then.
    await pause(last ? 0 : 3000);
    if (gatewayOf(phone.address)) return;
    let reached = true;
    await connectService(phone.address, HFP_AG_UUID).catch((error: unknown) => {
      reached = false;
      console.error(`phone: connecting ${phone.name} for calls failed`, error);
    });
    for (let waited = 0; reached && waited < CONNECT_MS; waited += 250) {
      if (gatewayOf(phone.address)) return;
      await pause(250);
    }
    if (gatewayOf(phone.address)) return;
    throw new Error(
      reached
        ? `${phone.name} isn’t sharing calls with this computer. In the phone’s Bluetooth settings, open this computer and turn on Phone calls. If it isn’t there, forget this computer on the phone and pair again.`
        : `Couldn’t connect to ${phone.name} for calls. Is it nearby?`,
    );
  })().then(
    () => {
      attempt.error = null;
    },
    (error: Error) => {
      attempt.error = error.message;
      throw error;
    },
  ).finally(() => {
    attempt.running = null;
    attempt.at = Date.now();
    deps?.readyChanged();
  });
  return attempt.running;
}

async function readyGateway(phone: CallPhone): Promise<Gateway> {
  if (!owner) throw new Error('Calls aren’t available here: this computer’s sound system isn’t offering them.');
  const g = gatewayOf(phone.address);
  if (g) return g;
  await connectCalls(phone);
  const after = gatewayOf(phone.address);
  if (!after) throw new Error(`Couldn’t connect to ${phone.name} for calls.`);
  return after;
}

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

const STATES: Record<string, PhoneCallState> = {
  dialing: 'dialing',
  alerting: 'ringing',
  incoming: 'incoming',
  waiting: 'incoming',
  active: 'active',
  held: 'held',
  disconnected: 'ended',
};

function current(callId: string): Live {
  const live = calls.find((c) => c.call.id === callId);
  if (!live || live.call.state === 'ended') throw new Error('That call is over.');
  return live;
}

const ongoing = (): Live[] => calls.filter((c) => c.call.state !== 'ended');

function add(call: Omit<PhoneCall, 'id' | 'startedAt' | 'answeredAt' | 'endedAt' | 'muted' | 'listening' | 'agent' | 'error'>, gateway: string, path: string | null): Live {
  const live: Live = {
    call: { ...call, id: randomUUID(), startedAt: Date.now(), answeredAt: null, endedAt: null, muted: false, listening: false, agent: null, error: null },
    gateway,
    path,
    audio: null,
    agent: null,
    soundTimer: null,
    ringTimer: null,
  };
  let past = 0;
  calls = [live, ...calls.filter((c) => c.call.state !== 'ended' || ++past < MAX_ENDED)];
  return live;
}

function nameOf(phoneId: string, number: string, given = ''): string {
  return (number && deps?.nameFor(phoneId, number)) || given || number || 'Unknown caller';
}

function callChanged(path: string, changed: Props): void {
  const text = (name: string): string => (changed.has(name) ? String(unwrap(changed.get(name)) ?? '') : '');
  const gateway = path.slice(0, path.lastIndexOf('/'));
  const raw = text('State');
  let live = calls.find((c) => c.path === path && c.call.state !== 'ended');
  if (!live) {
    const g = gateways.get(gateway);
    const phone = g && deps?.phones().find((p) => same(p.address, g.address));
    const state = STATES[raw || 'incoming'];
    if (!phone || !state || state === 'ended') return;
    // The one just dialed here, now that the phone has it.
    live = state === 'incoming' ? undefined : calls.find((c) => c.gateway === gateway && c.path === null && c.call.state !== 'ended');
    if (live) live.path = path;
    else {
      const number = text('LineIdentification');
      live = add(
        { phoneId: phone.id, phoneName: phone.name, number, name: nameOf(phone.id, number, text('Name')), state, outgoing: state === 'dialing' || state === 'ringing', here: false, audio: 'phone' },
        gateway,
        path,
      );
    }
  }
  const { call } = live;
  const number = text('LineIdentification');
  if (number && !call.number) call.number = number;
  if (number || text('Name')) call.name = nameOf(call.phoneId, call.number, text('Name') || (call.name === 'Unknown caller' ? '' : call.name));
  const state = STATES[raw];
  if (state === 'ended') return ended(live);
  if (state) {
    call.state = state;
    if (state === 'active' && call.answeredAt === null) {
      call.answeredAt = Date.now();
      if (live.ringTimer) clearTimeout(live.ringTimer);
      if (live.audio) startAgent(live);
    }
    if (live.call.here && (state === 'dialing' || state === 'ringing' || state === 'active')) wantSound(live);
  }
  emit();
}

function callGone(path: string): void {
  const live = calls.find((c) => c.path === path && c.call.state !== 'ended');
  if (live) ended(live);
}

function ended(live: Live, error: string | null = null): void {
  const { call } = live;
  if (call.state === 'ended') return;
  call.state = 'ended';
  call.endedAt = Date.now();
  call.listening = false;
  call.error ??= error;
  if (live.soundTimer) clearTimeout(live.soundTimer);
  if (live.ringTimer) clearTimeout(live.ringTimer);
  live.audio?.close();
  live.audio = null;
  if (!ongoing().some((c) => c.call.here && c.gateway === live.gateway) && gateways.has(live.gateway)) void refuseSound(live.gateway, true).catch(() => {});
  if (live.agent) {
    const takenOver = call.agent?.takenOver ?? false;
    live.agent.stop(takenOver);
    if (!takenOver) void live.agent.sumUp();
  }
  emit();
}

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

/** A call here should be heard here: ask for its sound if the phone hasn't sent it by itself. */
function wantSound(live: Live): void {
  const g = gateways.get(live.gateway);
  if (!g || live.audio) return;
  if (g.sound === 'active') return void openSound(live);
  if (live.soundTimer) return;
  live.soundTimer = setTimeout(() => {
    live.soundTimer = null;
    if (live.call.state === 'ended' || !live.call.here || live.audio) return;
    if (g.sound === 'active') return void openSound(live);
    method(live.gateway, TRANSPORT, 'Activate').catch((error: unknown) => {
      // Not before the other side is rung, on some phones; asked again as the call goes on.
      if (live.call.state === 'active' && !live.audio) soundFailed(live, error);
    });
  }, SOUND_MS);
}

function soundChanged(g: Gateway): void {
  const live = calls.find((c) => c.gateway === g.path && c.call.here && (c.call.state === 'active' || c.call.state === 'dialing' || c.call.state === 'ringing'));
  if (!live) return;
  if (g.sound === 'active') void openSound(live);
  else if (g.sound === 'idle' && live.audio) {
    // Moved on the phone itself (its speaker, another headset), or by moveCall.
    live.audio.close();
    live.audio = null;
    live.call.audio = 'phone';
    live.call.here = false;
    live.call.listening = false;
    if (live.agent && !live.call.agent?.takenOver) live.agent.stop(true);
    void refuseSound(live.gateway, true).catch(() => {});
    emit();
  }
}

async function openSound(live: Live): Promise<void> {
  if (live.audio || live.call.state === 'ended') return;
  const g = gateways.get(live.gateway);
  if (!g) return;
  const mode: CallAudioMode = live.agent && !live.call.agent?.takenOver ? 'agent' : 'user';
  const audio = new CallAudio(g.address, mode);
  live.audio = audio;
  void audio.setMuted(live.call.muted);
  audio.setListening(live.call.listening);
  audio.onListenLost = () => {
    live.call.listening = false;
    emit();
  };
  live.call.audio = 'moving';
  emit();
  try {
    await audio.open();
    if (live.audio !== audio) return;
    live.call.audio = 'computer';
    if (live.agent && !live.call.agent?.takenOver) live.agent.ready?.();
    startAgent(live);
    emit();
  } catch (error) {
    if (live.audio === audio) soundFailed(live, error);
  }
}

function soundFailed(live: Live, error: unknown): void {
  console.error('phone: a call’s sound failed', error);
  live.audio?.close();
  live.audio = null;
  live.call.audio = 'phone';
  live.call.error = 'The call’s sound couldn’t come to this computer. It’s on the phone.';
  // Nobody is there to talk on an Assistant's call.
  if (live.agent && !live.call.agent?.takenOver) void hangUp(live.call.id).catch(() => {});
  emit();
}

function startAgent(live: Live): void {
  if (live.agent && live.call.state === 'active' && live.call.audio === 'computer' && !live.call.agent?.takenOver) live.agent.start();
}

// ---------------------------------------------------------------------------
// What the user does
// ---------------------------------------------------------------------------

/** A number as it's dialed: digits, a leading +, * and #. */
export function dialable(number: string): string {
  const text = number.trim();
  if (!/^[+\d][\d\s().\-/*#]*$|^[*#][\d*#\s]+$/.test(text) || !/\d/.test(text)) throw new Error('That isn’t a phone number.');
  return text.replace(/[^\d+*#]/g, '');
}

export async function dial(phone: CallPhone, given: string, options: PhoneDialOptions = {}): Promise<string> {
  const number = dialable(given);
  const goal = options.goal?.trim();
  let key: string | null = null;
  if (goal) {
    if (EMERGENCY.has(number.replace(/^\+/, ''))) throw new Error('The Assistant doesn’t call emergency numbers. Call from here yourself, or from the phone.');
    if (/[*#]/.test(number)) throw new Error('The Assistant only calls phone numbers.');
    if (options.realtime) {
      // Never a call on this computer in its place: that's another voice, seconds behind.
      key = await liveKey().catch(() => null);
      if (!key) throw new Error('Calls in real time need OpenAI connected with an API key: Settings → Assistant → AI providers');
    }
    const missing = key ? null : agentMissing();
    if (missing) throw new Error(missing);
  }
  if (ongoing().length) throw new Error('There’s a call going on already.');
  const g = await readyGateway(phone);
  if (ongoing().length) throw new Error('There’s a call going on already.');
  const live = add({ phoneId: phone.id, phoneName: phone.name, number, name: nameOf(phone.id, number), state: 'dialing', outgoing: true, here: true, audio: 'moving' }, g.path, null);
  const { call } = live;
  if (goal) {
    const callee = call.name === number ? number : `${call.name} (${number})`;
    const hooks: AgentHooks = {
      changed: emit,
      press: async (keys) => {
        await tones(live, keys).catch((error: unknown) => console.error('phone: pressing keys failed', error));
      },
      hangUp: () => void hangUp(call.id).catch(() => {}),
    };
    live.agent = key
      ? new LiveAgent({ goal, callee, voice: options.liveVoice }, hooks, key)
      : new PhoneAgent({ goal, callee, voice: options.voice, model: options.model }, hooks);
    call.agent = live.agent.state;
    call.listening = options.listen === true;
    live.ringTimer = setTimeout(() => {
      if (call.state !== 'active') void hangUp(call.id).then(() => (call.error = 'Nobody answered.')).catch(() => {});
    }, RING_MS);
  }
  emit();
  try {
    await refuseSound(g.path, false);
    await method(g.path, GATEWAY, 'Dial', 's', [number]);
  } catch (error) {
    ended(live, `The phone couldn’t call: ${error instanceof Error ? error.message : String(error)}`);
    throw new Error(call.error ?? 'The phone couldn’t call.', { cause: error });
  }
  setTimeout(() => {
    if (live.path === null) ended(live, 'The phone didn’t make the call.');
  }, DIAL_MS);
  return call.id;
}

export async function answer(callId: string): Promise<void> {
  const live = current(callId);
  if (live.call.state !== 'incoming' || !live.path) throw new Error('That call isn’t ringing.');
  const other = ongoing().some((c) => c !== live && c.gateway === live.gateway && c.call.state === 'active');
  live.call.here = true;
  live.call.audio = 'moving';
  await refuseSound(live.gateway, false);
  if (other) {
    for (const c of ongoing()) {
      if (c === live || !c.audio) continue;
      // One link carries every call's sound: this one has it now.
      c.audio.setListening(false);
      c.call.listening = false;
      live.audio = c.audio;
      c.audio = null;
      live.call.audio = 'computer';
    }
    await method(live.gateway, GATEWAY, 'HoldAndAnswer');
  } else await method(live.path, CALL, 'Answer');
  emit();
}

export async function hangUp(callId: string): Promise<void> {
  const live = current(callId);
  if (live.path) await method(live.path, CALL, 'Hangup');
  else {
    await method(live.gateway, GATEWAY, 'HangupAll').catch(() => {});
    ended(live);
  }
}

export async function hold(callId: string): Promise<void> {
  await method(current(callId).gateway, GATEWAY, 'SwapCalls');
}

function tones(live: Live, keys: string): Promise<unknown> {
  return method(live.gateway, GATEWAY, 'SendTones', 's', [keys]);
}

export async function sendTones(callId: string, keys: string): Promise<void> {
  if (!/^[\d*#ABCD]{1,32}$/.test(keys)) throw new Error('Those aren’t keys on a phone.');
  await tones(current(callId), keys);
}

export async function setMuted(callId: string, muted: boolean): Promise<void> {
  const live = current(callId);
  live.call.muted = muted;
  await live.audio?.setMuted(muted);
  emit();
}

/** Hear the Assistant's call on the speakers, both sides of it, or stop. The other side can't hear the user. */
export function setListening(callId: string, listening: boolean): void {
  const live = current(callId);
  if (!live.agent || live.call.agent?.takenOver) throw new Error('The Assistant isn’t on that call.');
  live.call.listening = listening;
  live.audio?.setListening(listening);
  emit();
}

export async function moveCall(callId: string, to: 'phone' | 'computer'): Promise<void> {
  const live = current(callId);
  const g = gateways.get(live.gateway);
  if (!g) throw new Error('The phone isn’t connected.');
  if (to === 'computer') {
    if (live.audio) return;
    live.call.here = true;
    live.call.audio = 'moving';
    live.call.error = null;
    emit();
    await refuseSound(live.gateway, false);
    if (g.sound === 'active') await openSound(live);
    else {
      await method(live.gateway, TRANSPORT, 'Activate').catch((error: unknown) => {
        soundFailed(live, error);
        throw error;
      });
    }
    return;
  }
  // Whoever is on it now, it's the user with the phone in hand from here.
  if (live.agent && !live.call.agent?.takenOver) live.agent.stop(true);
  live.audio?.close();
  live.audio = null;
  live.call.here = false;
  live.call.listening = false;
  live.call.audio = 'phone';
  emit();
  await refuseSound(live.gateway, true);
  await releaseCallAudio(g.address);
}

/** The user takes a call the Assistant is on: it goes quiet, and they're heard. */
export async function takeOver(callId: string): Promise<void> {
  const live = current(callId);
  if (!live.agent || live.call.agent?.takenOver) return;
  if (live.ringTimer) clearTimeout(live.ringTimer);
  live.agent.stop(true);
  live.call.listening = false;
  if (live.audio) {
    live.audio.close();
    live.audio = null;
    await openSound(live);
  }
  emit();
}

export function guide(callId: string, text: string): void {
  const live = current(callId);
  if (!live.agent || live.call.agent?.status === 'done') throw new Error('The Assistant isn’t on that call.');
  live.agent.guide(text);
}

export function startCalls(options: Deps): void {
  deps = options;
  void connect();
}

/** Din is quitting: a call here goes back to the phone, except one nobody would be on. */
export function stopCalls(): void {
  for (const live of ongoing()) {
    if (live.agent && !live.call.agent?.takenOver && live.path) void method(live.path, CALL, 'Hangup').catch(() => {});
    live.agent?.stop();
    live.audio?.close();
  }
}

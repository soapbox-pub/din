// A phone call's sound on this computer, through PipeWire's own tools
// (pw-dump, pw-metadata, wpctl, pipewire, pw-loopback).
//
// While the phone sends a call's sound here, PipeWire has two Bluetooth
// streams for it, both with api.bluez5.profile = headset-audio-gateway: the
// caller's voice (Stream/Output/Audio), which plays on the speakers like any
// other stream, and the user's (Stream/Input/Audio), fed by the microphone.
// This moves the two where the call needs them:
//
// - For the user, onto an echo canceller (WebRTC's, a `pipewire` process of
//   its own for the call), so the caller doesn't hear themselves from the
//   speakers. The microphone is unmuted for the call if it was muted.
// - For the Assistant (phone-agent.mts), onto two virtual devices
//   (pw-loopback): it records the caller from one and speaks into the
//   other. Nothing plays on the speakers unless the user listens in
//   (setListening), and the microphone isn't used.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';

const PROFILE = 'headset-audio-gateway';
const EC_SINK = 'din-call.sink';
const EC_SOURCE = 'din-call.source';
const FAR_SINK = 'din-call-agent.far-sink';
const NEAR_SOURCE = 'din-call-agent.near';
/** What the Assistant records the caller from, and speaks into. */
export const AGENT_LISTEN = 'din-call-agent.far';
export const AGENT_SPEAK = 'din-call-agent.near-sink';

const FIND_EVERY_MS = 200;
const FIND_TRIES = 30;
/** Longer than PipeWire takes to let go of the link once the card is off. */
const RELEASE_MS = 1500;
const DEFAULT_SOURCE = '@DEFAULT_AUDIO_SOURCE@';

const EC_CONF = `
context.properties = { log.level = 1 }
context.spa-libs = {
    audio.convert.* = audioconvert/libspa-audioconvert
    support.*       = support/libspa-support
}
context.modules = [
    { name = libpipewire-module-rt args = { } flags = [ ifexists nofail ] }
    { name = libpipewire-module-protocol-native }
    { name = libpipewire-module-client-node }
    { name = libpipewire-module-adapter }
    { name = libpipewire-module-echo-cancel
        args = {
            library.name   = aec/libspa-aec-webrtc
            audio.channels = 1
            audio.position = [ MONO ]
            capture.props  = { node.name = "din-call.capture" node.description = "Phone call microphone" }
            source.props   = { node.name = "${EC_SOURCE}" node.description = "Phone call microphone" priority.session = 1 }
            sink.props     = { node.name = "${EC_SINK}" node.description = "Phone call" priority.session = 1 }
            playback.props = { node.name = "din-call.playback" node.description = "Phone call" }
        }
    }
]
`;

interface PwObject {
  id: number;
  type: string;
  info?: {
    props?: Record<string, unknown>;
    params?: Record<string, { name?: string; index?: number }[] | undefined>;
  } | null;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 5000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

async function dump(): Promise<PwObject[]> {
  try {
    const parsed: unknown = JSON.parse(await run('pw-dump', []));
    return Array.isArray(parsed) ? (parsed as PwObject[]) : [];
  } catch {
    return [];
  }
}

const props = (o: PwObject): Record<string, unknown> => o.info?.props ?? {};
const isNode = (o: PwObject): boolean => o.type === 'PipeWire:Interface:Node';
const sameAddress = (a: unknown, b: string): boolean => String(a ?? '').toUpperCase() === b.toUpperCase();
const byName = (objects: PwObject[], name: string): PwObject | undefined => objects.find((o) => isNode(o) && props(o)['node.name'] === name);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The call's two Bluetooth streams, those there are. */
function callStreams(objects: PwObject[], address: string): { voice?: PwObject; mic?: PwObject } {
  const found: { voice?: PwObject; mic?: PwObject } = {};
  for (const o of objects) {
    const p = props(o);
    if (!isNode(o) || p['api.bluez5.profile'] !== PROFILE) continue;
    if (p['api.bluez5.address'] !== undefined && !sameAddress(p['api.bluez5.address'], address)) continue;
    if (p['media.class'] === 'Stream/Output/Audio') found.voice = o;
    else if (p['media.class'] === 'Stream/Input/Audio') found.mic = o;
  }
  return found;
}

function target(stream: PwObject, node: PwObject): Promise<string> {
  const serial = String(props(node)['object.serial'] ?? node.id);
  return run('pw-metadata', ['-n', 'default', String(stream.id), 'target.object', serial, 'Spa:Id']);
}

export type CallAudioMode = 'user' | 'agent';

/** A call's sound, here: open() moves it to where `mode` has it, close() lets go. */
export class CallAudio {
  readonly mode: CallAudioMode;
  private address: string;
  private helpers: ChildProcess[] = [];
  private closed = false;
  private muted = false;
  private micId: number | null = null;
  private remute = false;
  private listening = false;
  /** The Assistant's devices are there to be listened to. */
  private connected = false;
  private listeners: ChildProcess[] = [];
  /** Listening stopped by itself. */
  onListenLost: (() => void) | null = null;

  constructor(address: string, mode: CallAudioMode) {
    this.address = address;
    this.mode = mode;
  }

  /** Resolves once the sound is where it goes; rejects when the call's streams never came. */
  async open(): Promise<void> {
    const names = this.mode === 'agent' ? [FAR_SINK, NEAR_SOURCE] : [EC_SINK, EC_SOURCE];
    this.startHelpers();
    if (this.mode === 'user') await this.unmuteMicrophone();
    let streams: { voice?: PwObject; mic?: PwObject } = {};
    for (let i = 0; i < FIND_TRIES && !this.closed; i++) {
      const objects = await dump();
      streams = callStreams(objects, this.address);
      const sink = byName(objects, names[0]);
      const source = byName(objects, names[1]);
      if (streams.voice && streams.mic && sink && source) {
        if (this.closed) return;
        this.micId = streams.mic.id;
        await Promise.all([target(streams.voice, sink), target(streams.mic, source)]);
        await this.setMuted(this.muted);
        this.connected = true;
        this.syncListening();
        return;
      }
      await pause(FIND_EVERY_MS);
    }
    if (this.closed) return;
    if (!streams.voice || !streams.mic) throw new Error('The call’s sound didn’t reach this computer.');
    this.micId = streams.mic.id;
    // The Assistant can't do without its devices; the user can without echo cancelling.
    if (this.mode === 'agent') throw new Error('Couldn’t connect the Assistant to the call.');
    console.error('phone: echo cancelling isn’t available; the call plays without it');
    await this.setMuted(this.muted);
  }

  async setMuted(muted: boolean): Promise<void> {
    this.muted = muted;
    if (this.micId !== null) await run('wpctl', ['set-mute', String(this.micId), muted ? '1' : '0']).catch(() => {});
  }

  /** Play both sides of the Assistant's call on the speakers, or stop; before open() is done, once it is. */
  setListening(listening: boolean): void {
    this.listening = listening;
    this.syncListening();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.syncListening();
    for (const child of this.helpers) child.kill('SIGTERM');
    this.helpers = [];
    if (this.remute) {
      this.remute = false;
      void run('wpctl', ['set-mute', DEFAULT_SOURCE, '1']).catch(() => {});
    }
  }

  private syncListening(): void {
    const on = this.mode === 'agent' && this.listening && this.connected && !this.closed;
    if (!on) {
      const children = this.listeners;
      this.listeners = [];
      for (const child of children) child.kill('SIGTERM');
      return;
    }
    if (this.listeners.length) return;
    // A stream whose device goes away is otherwise moved to the default one:
    // the microphone, played on the speakers.
    const only = '{ node.dont-fallback = true node.dont-reconnect = true }';
    const start = (name: string, source: string) => {
      const child = spawn('pw-loopback', [
        '-n', name, '-c', '1', '-m', '[ MONO ]', '-C', source, '-i', only,
        '-o', '{ node.description = "Listening to the Assistant’s call" }',
      ], { stdio: 'ignore' });
      const lost = () => {
        if (!this.listeners.includes(child)) return;
        console.error('phone: listening to the Assistant’s call stopped');
        this.setListening(false);
        this.onListenLost?.();
      };
      child.on('error', lost);
      child.on('exit', lost);
      this.listeners.push(child);
    };
    start('din-call-listen-far', AGENT_LISTEN);
    start('din-call-listen-near', NEAR_SOURCE);
  }

  private startHelpers(): void {
    const start = (file: string, args: string[]) => {
      const child = spawn(file, args, { stdio: 'ignore' });
      child.on('error', (error) => console.error(`phone: ${file} didn’t start`, error));
      this.helpers.push(child);
    };
    if (this.mode === 'user') {
      const file = path.join(process.env.XDG_RUNTIME_DIR ?? os.tmpdir(), 'din-call-echo-cancel.conf');
      fs.writeFileSync(file, EC_CONF, { mode: 0o600 });
      start('pipewire', ['-c', file]);
      return;
    }
    const loopback = (name: string, sink: string, source: string) =>
      start('pw-loopback', [
        '-n', name, '-c', '1', '-m', '[ MONO ]',
        '-i', `{ media.class = Audio/Sink node.name = ${sink} node.description = "Assistant’s call" priority.session = 0 }`,
        '-o', `{ media.class = Audio/Source node.name = ${source} node.description = "Assistant’s call" priority.session = 0 }`,
      ]);
    loopback('din-call-agent-far', FAR_SINK, AGENT_LISTEN);
    loopback('din-call-agent-near', AGENT_SPEAK, NEAR_SOURCE);
  }

  /** The user is about to talk: a muted microphone is unmuted, and muted again after. */
  private async unmuteMicrophone(): Promise<void> {
    try {
      if (!/MUTED/.test(await run('wpctl', ['get-volume', DEFAULT_SOURCE]))) return;
      if (this.closed) return;
      await run('wpctl', ['set-mute', DEFAULT_SOURCE, '0']);
      if (this.closed) await run('wpctl', ['set-mute', DEFAULT_SOURCE, '1']);
      else this.remute = true;
    } catch {
      // No microphone: the call can still be heard.
    }
  }
}

/**
 * Let go of a call's sound, so the phone takes it back: its card goes off
 * for a moment. The phone must already be kept from sending it again
 * (RejectSCO).
 */
export async function releaseCallAudio(address: string): Promise<void> {
  const card = (await dump()).find((o) => {
    const p = props(o);
    return o.type === 'PipeWire:Interface:Device' && p['device.api'] === 'bluez5' && sameAddress(p['api.bluez5.address'], address);
  });
  if (!card) throw new Error('Couldn’t move the call to the phone.');
  const profiles = new Map((card.info?.params?.EnumProfile ?? []).map((p) => [p.name, p.index]));
  const current = card.info?.params?.Profile?.[0]?.name;
  const back = current && current !== 'off' ? current : 'audio-gateway';
  const off = profiles.get('off');
  const on = profiles.get(back);
  if (off === undefined || on === undefined) throw new Error('Couldn’t move the call to the phone.');
  await run('wpctl', ['set-profile', String(card.id), String(off)]);
  await pause(RELEASE_MS);
  await run('wpctl', ['set-profile', String(card.id), String(on)]);
}

// The sound server's change events (sinks, sources, cards, streams coming,
// going and changing), as `pactl subscribe` prints them, heard on the
// server's own socket: PulseAudio's native protocol, which PipeWire's
// pipewire-pulse speaks too. As a process of its own, pactl cost 2 MB for
// as long as Din ran; the subscription costs a socket. Where there's no
// socket to connect to, `pactl subscribe` it is.
//
// The little of the protocol this needs: a packet is a 20-byte descriptor
// (length, channel, two offsets, flags; all big-endian) and a "tagstruct",
// each value a type byte and its bytes. Din says AUTH (version, cookie),
// SET_CLIENT_NAME (a property list), then SUBSCRIBE (a mask of what to
// hear), and the server sends SUBSCRIBE_EVENT (what happened, to which
// kind of thing, and its index) from then on.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { watchCommand } from './system.mts';

const COMMAND_ERROR = 0;
const COMMAND_REPLY = 2;
const COMMAND_AUTH = 8;
const COMMAND_SET_CLIENT_NAME = 9;
const COMMAND_SUBSCRIBE = 35;
const COMMAND_SUBSCRIBE_EVENT = 66;
/** Every kind of thing (PA_SUBSCRIPTION_MASK_ALL). */
const MASK_ALL = 0x2ff;
const PROTOCOL_VERSION = 32;
const CONTROL_CHANNEL = 0xffffffff;
const RECONNECT_MS = 5_000;

/** pactl's names for a facility (the event's low four bits) and an event type (bits 4-5). */
const FACILITIES = ['sink', 'source', 'sink-input', 'source-output', 'module', 'client', 'sample-cache', 'server', 'autoload', 'card'];
const TYPES = ['new', 'change', 'remove'];

/** Builds a tagstruct. */
class Tags {
  private parts: Buffer[] = [];

  u32(value: number): this {
    const b = Buffer.alloc(5);
    b[0] = 0x4c; // 'L'
    b.writeUInt32BE(value >>> 0, 1);
    this.parts.push(b);
    return this;
  }

  string(value: string): this {
    this.parts.push(Buffer.from('t'), Buffer.from(value, 'utf8'), Buffer.from([0]));
    return this;
  }

  arbitrary(value: Buffer): this {
    const head = Buffer.alloc(5);
    head[0] = 0x78; // 'x'
    head.writeUInt32BE(value.length, 1);
    this.parts.push(head, value);
    return this;
  }

  proplist(entries: Record<string, string>): this {
    this.parts.push(Buffer.from('P'));
    for (const [key, value] of Object.entries(entries)) {
      const bytes = Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]);
      this.string(key).u32(bytes.length).arbitrary(bytes);
    }
    this.parts.push(Buffer.from('N'));
    return this;
  }

  packet(): Buffer {
    const body = Buffer.concat(this.parts);
    const descriptor = Buffer.alloc(20);
    descriptor.writeUInt32BE(body.length, 0);
    descriptor.writeUInt32BE(CONTROL_CHANNEL, 4);
    return Buffer.concat([descriptor, body]);
  }
}

/** The leading u32 values of a tagstruct (as many as there are in a row). */
function readU32s(body: Buffer, count: number): number[] | null {
  const values: number[] = [];
  for (let at = 0; values.length < count; at += 5) {
    if (at + 5 > body.length || body[at] !== 0x4c) return null;
    values.push(body.readUInt32BE(at + 1));
  }
  return values;
}

/** Where the server listens: PULSE_SERVER's unix: path, else the runtime directory's. */
function socketPath(): string | null {
  const server = process.env.PULSE_SERVER;
  if (server) {
    const unix = server.split(/\s+/).find((s) => s.startsWith('unix:') || s.startsWith('/'));
    return unix ? unix.replace(/^unix:/, '') : null;
  }
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime ? path.join(runtime, 'pulse', 'native') : null;
}

/** The auth cookie, where there is one (pipewire-pulse checks none): zeros otherwise, as libpulse sends. */
function cookie(): Buffer {
  const home = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  for (const file of [process.env.PULSE_COOKIE, path.join(home, 'pulse', 'cookie'), path.join(os.homedir(), '.pulse-cookie')]) {
    if (!file) continue;
    try {
      const bytes = fs.readFileSync(file);
      if (bytes.length >= 256) return bytes.subarray(0, 256);
    } catch {
      // Not there.
    }
  }
  return Buffer.alloc(256);
}

/**
 * Call `onEvent` with each change the sound server reports, worded as
 * `pactl subscribe` words it ("Event 'change' on sink #45").
 */
export function watchSoundServer(onEvent: (line: string) => void): void {
  const file = socketPath();
  if (!file || !fs.existsSync(file)) {
    watchCommand('audio', 'pactl', ['subscribe'], onEvent);
    return;
  }
  /** Whether a connection has got as far as subscribing: until one has, a failure is pactl's to handle. */
  let subscribed = false;
  const connect = () => {
    const socket = net.connect(file);
    let buffered = Buffer.alloc(0);
    let tag = 0;
    let nameTag = -1;
    const send = (command: number, build: (t: Tags) => Tags) => socket.write(build(new Tags().u32(command).u32(tag++)).packet());
    socket.on('connect', () => {
      send(COMMAND_AUTH, (t) => t.u32(PROTOCOL_VERSION).arbitrary(cookie()));
      nameTag = tag;
      send(COMMAND_SET_CLIENT_NAME, (t) => t.proplist({ 'application.name': 'Din', 'application.process.binary': 'din' }));
    });
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 20) {
        const length = buffered.readUInt32BE(0);
        if (buffered.length < 20 + length) break;
        const body = buffered.subarray(20, 20 + length);
        buffered = buffered.subarray(20 + length);
        const [command] = readU32s(body, 1) ?? [];
        if (command === COMMAND_ERROR) socket.destroy();
        // Subscribed once the server has answered the handshake, as libpulse
        // does: asked any sooner, pipewire-pulse reports everything it has
        // as new, which pactl never heard.
        if (command === COMMAND_REPLY && readU32s(body, 2)?.[1] === nameTag) {
          subscribed = true;
          send(COMMAND_SUBSCRIBE, (t) => t.u32(MASK_ALL));
        }
        if (command !== COMMAND_SUBSCRIBE_EVENT) continue;
        const values = readU32s(body, 4);
        if (!values) continue;
        const [, , event, index] = values;
        const facility = FACILITIES[event & 0xf] ?? 'unknown';
        const type = TYPES[(event & 0x30) >> 4] ?? 'unknown';
        onEvent(`Event '${type}' on ${facility} #${index}`);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => {
      // Never got in (nothing listening, or the server refused Din): pactl, which retries on its own.
      if (!subscribed) watchCommand('audio', 'pactl', ['subscribe'], onEvent);
      // The server restarted, or went: again, once it's back.
      else setTimeout(connect, RECONNECT_MS).unref();
    });
  };
  connect();
}

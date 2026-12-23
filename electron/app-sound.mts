// What native apps are playing, for a share of the screen or of one of their
// windows (window-mirror.mts): PCM tapped from each of their streams at the
// sound server, which plays on through the speakers as it was.
//
// A stream is an app's by its process: the window's, or one it started. In a
// Flatpak the sound server is told the process id the app sees, so there it's
// matched by that and the program's name. Every app's, for the entire screen,
// leaves out Din's own streams: a call in a web page would hear itself. It
// also leaves out the Assistant's screen, which the user can't hear either.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AGENT_SCREEN_SINK } from './agent-screen.mts';

/** What's captured, as the page that plays it expects: interleaved stereo floats. */
const FORMAT = ['--raw', '--format=float32le', '--rate=48000', '--channels=2', '--latency-msec=20'];
/** Bytes of one stereo sample. */
const FRAME_BYTES = 8;
/** How often to look for streams that came or went. */
const POLL_MS = 1000;
/** More streams than this at once is an app gone wrong. */
const MAX_STREAMS = 16;

interface SinkInput {
  index: number;
  sink: number;
  properties?: Record<string, string>;
}

interface Process {
  pid: number;
  parent: number;
  /** Its id in its own namespace, as the app sees it. */
  inner: number;
}

/** The app whose window has this process, or every app but Din. */
export type SoundOf = number | 'apps';

function pactl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('pactl', args, { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function processes(): Promise<Process[]> {
  const pids = (await fs.readdir('/proc')).filter((name) => /^\d+$/.test(name));
  const read = await Promise.all(pids.map(async (name): Promise<Process | null> => {
    try {
      const status = await fs.readFile(`/proc/${name}/status`, 'utf8');
      const inner = /^NSpid:\s*(.*)$/m.exec(status)?.[1].trim().split(/\s+/).at(-1);
      return { pid: Number(name), parent: Number(/^PPid:\s*(\d+)/m.exec(status)?.[1] ?? 0), inner: Number(inner ?? name) };
    } catch {
      return null; // gone
    }
  }));
  return read.filter((p) => p !== null);
}

/** Process `root` and everything it started. */
function family(all: Process[], root: number): Map<number, Process> {
  const children = new Map<number, Process[]>();
  for (const p of all) {
    const siblings = children.get(p.parent);
    if (siblings) siblings.push(p);
    else children.set(p.parent, [p]);
  }
  const found = new Map<number, Process>();
  const own = all.find((p) => p.pid === root);
  const queue = own ? [own] : [];
  for (let p = queue.pop(); p; p = queue.pop()) {
    if (found.has(p.pid)) continue;
    found.set(p.pid, p);
    queue.push(...(children.get(p.pid) ?? []));
  }
  return found;
}

/** Whether a stream is played by one of `members`. */
async function playedBy(input: SinkInput, members: Map<number, Process>): Promise<boolean> {
  const pid = Number(input.properties?.['application.process.id']);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const direct = members.get(pid);
  if (direct && direct.inner === pid) return true;
  const binary = input.properties?.['application.process.binary'];
  if (!binary) return false;
  for (const p of members.values()) {
    if (p.inner !== pid || p.pid === pid) continue;
    const exe = await fs.readlink(`/proc/${p.pid}/exe`).catch(() => '');
    if (path.basename(exe) === binary) return true;
  }
  return false;
}

async function streamsOf(of: SoundOf): Promise<number[]> {
  const [listed, sinks, all] = await Promise.all([
    pactl(['-f', 'json', 'list', 'sink-inputs']),
    pactl(['list', 'short', 'sinks']),
    processes(),
  ]);
  const inputs = JSON.parse(listed) as SinkInput[];
  const members = family(all, of === 'apps' ? process.pid : of);
  const hidden = sinks.split('\n').map((line) => line.split('\t')).find(([, name]) => name === AGENT_SCREEN_SINK)?.[0];
  const found: number[] = [];
  for (const input of inputs) {
    if (of === 'apps' && hidden !== undefined && input.sink === Number(hidden)) continue;
    // Native apps can be Din's children: only Electron's own streams are Din's.
    const played = of === 'apps'
      ? !(input.properties?.['application.process.binary'] === path.basename(process.execPath) && await playedBy(input, members))
      : await playedBy(input, members);
    if (played) found.push(input.index);
  }
  return found.slice(0, MAX_STREAMS);
}

/**
 * Hear what `of` plays, each stream's samples as they come, streams that
 * start later too, until the function returned is called.
 */
export function tapSound(of: SoundOf, onSamples: (stream: number, samples: Uint8Array) => void): () => void {
  const taps = new Map<number, ChildProcess>();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tap = (index: number) => {
    const child = spawn('parec', ['--client-name=Din', '--stream-name=Screen sharing', `--monitor-stream=${index}`, ...FORMAT], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    taps.set(index, child);
    let rest: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      const data = rest.length > 0 ? Buffer.concat([rest, chunk]) : chunk;
      const whole = data.length - (data.length % FRAME_BYTES);
      rest = data.subarray(whole);
      // A copy of its own: a pooled buffer's would take the whole pool along.
      if (whole > 0 && !stopped) onSamples(index, new Uint8Array(data.subarray(0, whole)));
    });
    const gone = () => {
      if (taps.get(index) === child) taps.delete(index);
    };
    child.once('error', gone);
    child.once('exit', gone);
  };

  const look = async () => {
    try {
      const streams = await streamsOf(of);
      if (stopped) return;
      for (const index of streams) if (!taps.has(index)) tap(index);
      for (const [index, child] of taps) if (!streams.includes(index)) child.kill();
    } catch {
      // No sound server to ask, for now.
    }
    if (!stopped) timer = setTimeout(() => void look(), POLL_MS);
  };
  void look();

  return () => {
    stopped = true;
    clearTimeout(timer);
    for (const child of taps.values()) child.kill();
    taps.clear();
  };
}

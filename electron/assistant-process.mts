// Which processes are the Assistant's: the OpenCode server Din's Assistant
// talks to (electron/assistant.mts), and whatever it runs, below it.
//
// A process's name is no way to tell: anything of the user's can call
// itself `opencode`, or set OPENCODE_SESSION_ID to a conversation's id, and
// before this, either was enough to be shown as the Assistant, to have a
// sudo asked for inside a conversation, and to use that conversation's
// "Allow for this conversation" (askpass.mts, os/din-password.py), or its
// signing grants (nostrd-approval.mts). The server is the process listening
// on the port Din reaches it at, as the kernel has it (/proc/net/tcp), so a
// process is the Assistant's only if that process is above it.
//
// That still trusts whatever runs under the server: a command of one
// conversation can name another's id. Telling those apart takes OpenCode
// saying which process is whose, which it can't yet.
//
// Linux only (/proc); elsewhere nothing is the Assistant's.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type net from 'node:net';

/** A process, told from a later one with its pid by when it started. */
export interface ProcessId {
  pid: number;
  start: string;
}

const TCP_LISTEN = '0A';
const PEER_TIMEOUT_MS = 15_000;
/** Reads SO_PEERCRED off the socket handed to it as fd 3: "pid uid gid". */
const PEERCRED = [
  'import socket, struct',
  's = socket.socket(fileno=3)',
  'print(*struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)))',
  's.detach()',
].join('\n');

/** Where Din reaches the server, from assistant.mts (which imports this module's users). */
let serverUrl: () => string | null = () => null;
let cached: (ProcessId & { port: number }) | null = null;

export function registerAssistantServer(url: () => string | null): void {
  serverUrl = url;
}

/**
 * The process at a Unix socket's other end, as the kernel has it
 * (SO_PEERCRED, which Node can't read itself), or null.
 */
export function peerOf(socket: net.Socket): Promise<{ pid: number; uid: number } | null> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('python3', ['-I', '-c', PEERCRED], { stdio: ['ignore', 'pipe', 'ignore', socket] });
    const timer = setTimeout(() => child.kill(), PEER_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (out += chunk));
    child.on('error', () => resolve(null));
    child.on('close', (code) => {
      clearTimeout(timer);
      const [pid, uid] = out.trim().split(' ').map(Number);
      resolve(code === 0 && Number.isInteger(pid) && pid > 1 && Number.isInteger(uid) ? { pid, uid } : null);
    });
  });
}

function statOf(pid: number): string[] {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return [];
  }
}

export function parentOf(pid: number): number {
  return Number(statOf(pid)[1]) || 0;
}

export function startOf(pid: number): string {
  return statOf(pid)[19] ?? '';
}

function portOf(url: string | null): number | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return null;
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/** The inodes of the sockets listening on `port` on this machine. */
function listeners(port: number): Set<string> {
  const inodes = new Set<string>();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text: string;
    try {
      text = fs.readFileSync(table, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length < 10 || fields[3] !== TCP_LISTEN) continue;
      const local = fields[1].split(':');
      if (parseInt(local[local.length - 1], 16) === port) inodes.add(fields[9]);
    }
  }
  return inodes;
}

/** Whether `pid` holds one of these sockets (only the user's own processes can be read). */
function holds(pid: number, inodes: Set<string>): boolean {
  let fds: string[];
  try {
    fds = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return false;
  }
  for (const fd of fds) {
    try {
      const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      if (target.startsWith('socket:[') && inodes.has(target.slice(8, -1))) return true;
    } catch {
      // Closed meanwhile.
    }
  }
  return false;
}

/** The OpenCode server Din talks to, or null when there's none (or it isn't Linux). */
export function assistantServer(): ProcessId | null {
  const port = portOf(serverUrl());
  if (port === null) return null;
  const inodes = listeners(port);
  if (inodes.size === 0) return null;
  if (cached && cached.port === port && startOf(cached.pid) === cached.start && holds(cached.pid, inodes)) {
    return { pid: cached.pid, start: cached.start };
  }
  cached = null;
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || !holds(pid, inodes)) continue;
    const start = startOf(pid);
    if (!start) continue;
    cached = { pid, start, port };
    return { pid, start };
  }
  return null;
}

/**
 * The Assistant's server, if `pid` (a sudo, a program asking to sign, a
 * `din` command) is it or runs under it, or null if `pid` isn't the
 * Assistant's.
 */
export function assistantServerOf(pid: number): ProcessId | null {
  const server = assistantServer();
  if (!server) return null;
  for (let at = pid, steps = 0; at > 1 && steps < 64; at = parentOf(at), steps++) {
    if (at === server.pid) return startOf(at) === server.start ? server : null;
  }
  return null;
}

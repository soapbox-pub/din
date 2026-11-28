// The Servers bridge (window.dinos.servers for `din servers`, and
// din.system.servers for the Servers app): services that keep running on
// this computer. Types are src/lib/servers.ts.
//
// A server is a compose project in a folder of ~/Servers, named by the
// folder: its compose.yaml, its .env, its data/, and server.json, Din's
// description of it (its name, its way in, whether it starts with the
// computer and who can reach it). Din adds .din/override.yaml, which pins
// every port it publishes to 127.0.0.1 (its way in to 0.0.0.0 while it's on
// the network) whatever compose.yaml says, and publishes its way in if
// compose.yaml doesn't.
//
// It runs as the user, under the user's systemd, with rootless Podman:
// docker-compose talks to Podman's API on a socket of Din's
// (din-podman.socket, started when something connects to it), and each
// server is a unit (din-server-<id>.service) that brings the project up and
// takes it down, enabled when it should start with the computer. With
// lingering (on by default on DinOS) the user's systemd runs from boot to
// shutdown, so servers go on with nobody signed in and with Din closed or
// restarting; nothing here needs Din running.
//
// Before a server starts, its compose file is read as docker-compose reads
// it (`config`), and what a server doesn't get without the user's say-so is
// listed: a privileged container, added capabilities, the host's network or
// processes, devices, or a folder outside the server's own. The user's
// approval is of those as they are, kept in Din's state, not the server's
// folder; a change to them asks again. It guards against a mistake, not the
// user's own account, which can run Podman however it likes.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { trash } from './files.mts';
import { closePort, openPort } from './firewall.mts';
import { canInstall } from './system-packages.mts';
import { which } from './system.mts';
import type {
  NewServer,
  ServerConfig,
  ServerContainer,
  ServerEntry,
  ServerInfo,
  ServerLogOptions,
  ServerPort,
  ServersStatus,
  ServerState,
  ServerStats,
} from '../src/lib/servers.ts';

const HOME = os.homedir();
const SERVERS_DIR = path.join(HOME, 'Servers');
const STATE_HOME = process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state');
const STATE_DIR = path.join(STATE_HOME, 'din', 'servers');
const APPROVALS = path.join(STATE_DIR, 'approved.json');
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
const UNIT_DIR = path.join(CONFIG_HOME, 'systemd', 'user');
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '';
const SOCKET = RUNTIME_DIR ? path.join(RUNTIME_DIR, 'din-servers', 'podman.sock') : '';
const SOCKET_UNIT = 'din-podman.socket';
const API_UNIT = 'din-podman.service';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';

/** A server's folder name: what compose takes as a project name, short. */
const ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const MAX_COMPOSE = 256 * 1024;
const QUICK_MS = 30_000;
/** Pulling and building can take a long time on a slow connection. */
const LONG_MS = 60 * 60_000;
/** Ports Din picks for a way in that compose.yaml doesn't publish. */
const PICK_FROM = 8100;
const PICK_TO = 8999;

/** Capabilities a container has anyway, which adding again gives nothing. */
const DEFAULT_CAPS = new Set([
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
]);

type Json = Record<string, unknown>;

let sendToShell: (channel: string, payload?: unknown) => void = () => {};

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface Tools {
  podman: string | null;
  compose: string | null;
  systemctl: string | null;
  journalctl: string | null;
}

function existing(file: string | undefined): string | null {
  if (!file) return null;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return file;
  } catch {
    return null;
  }
}

function tools(): Tools {
  return {
    podman: existing(process.env.DIN_PODMAN) ?? which('podman'),
    compose:
      existing(process.env.DIN_DOCKER_COMPOSE) ??
      which('docker-compose') ??
      [
        path.join(HOME, '.docker', 'cli-plugins', 'docker-compose'),
        '/usr/libexec/docker/cli-plugins/docker-compose',
        '/usr/lib/docker/cli-plugins/docker-compose',
        '/usr/local/lib/docker/cli-plugins/docker-compose',
      ].map((f) => existing(f)).find(Boolean) ??
      null,
    systemctl: which('systemctl'),
    journalctl: which('journalctl'),
  };
}

function need(tool: string | null, name: string): string {
  if (!tool) throw new Error(`${name} isn’t installed.`);
  return tool;
}

interface RunResult {
  stdout: string;
  stderr: string;
}

class RunError extends Error {
  stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.stderr = stderr;
  }
}

/** Run a program, its error the last thing it said. */
function run(file: string, args: string[], options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd: options.cwd, timeout: options.timeout ?? QUICK_MS, env: options.env ?? process.env, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr });
        const said = stderr.trim().split('\n').filter((l) => l.trim()).slice(-3).join('\n');
        reject(new RunError(said || error.message, stderr));
      },
    );
  });
}

function systemctl(...args: string[]): Promise<RunResult> {
  return run(need(tools().systemctl, 'systemd'), ['--user', ...args]);
}

/** docker-compose's environment: Podman's API on Din's socket. */
function composeEnv(): NodeJS.ProcessEnv {
  return { ...process.env, DOCKER_HOST: `unix://${SOCKET}`, COMPOSE_STATUS_STDOUT: '1' };
}

let podmanWorks: { ok: true } | { ok: false; problem: string; at: number } | null = null;

/** Whether Podman runs: its storage can be broken (moved from another user's home) without its program being missing. */
async function podmanProblem(podman: string): Promise<string | null> {
  if (podmanWorks?.ok) return null;
  if (podmanWorks && Date.now() - podmanWorks.at < 10_000) return podmanWorks.problem;
  try {
    await run(podman, ['info', '--format', '{{.Host.Security.Rootless}}'], { timeout: QUICK_MS });
    podmanWorks = { ok: true };
    return null;
  } catch (error) {
    const problem = (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, '');
    podmanWorks = { ok: false, problem, at: Date.now() };
    return problem;
  }
}

function lingering(): boolean {
  try {
    return fs.existsSync(path.join('/var/lib/systemd/linger', os.userInfo().username));
  } catch {
    return false;
  }
}

async function status(): Promise<ServersStatus> {
  const t = tools();
  const missing: string[] = [];
  if (!t.podman) missing.push('Podman');
  if (!t.compose) missing.push('docker-compose');
  if (!t.systemctl || !RUNTIME_DIR) missing.push('systemd’s user manager');
  const problem = t.podman ? await podmanProblem(t.podman) : null;
  const available = missing.length === 0 && !problem;
  // Where they go, there for the Assistant to work in before there's one.
  if (available) await fsp.mkdir(SERVERS_DIR, { recursive: true }).catch(() => {});
  return {
    available,
    missing,
    optionalFeature: (!t.podman || !t.compose) && (Boolean(process.env.DIN_FEATURES) || canInstall('containers')),
    problem,
    dir: SERVERS_DIR,
    linger: lingering(),
  };
}

async function ready(): Promise<Tools & { podman: string; compose: string }> {
  const s = await status();
  if (s.problem) throw new Error(`Podman doesn’t work here: ${s.problem}`);
  if (!s.available) throw new Error(`Servers need ${s.missing.join(' and ')}.`);
  const t = tools();
  return { ...t, podman: t.podman!, compose: t.compose! };
}

// ---------------------------------------------------------------------------
// Servers on disk
// ---------------------------------------------------------------------------

function serverDir(id: string): string {
  return path.join(SERVERS_DIR, id);
}

function checkId(raw: unknown): string {
  if (typeof raw !== 'string' || !ID.test(raw)) throw new Error('Not a server');
  if (!composeFile(raw)) throw new Error(`There’s no server called “${raw}”.`);
  return raw;
}

function composeFile(id: string): string | null {
  const dir = serverDir(id);
  for (const name of COMPOSE_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function defaultConfig(id: string): ServerConfig {
  return { name: id, description: '', entry: null, autostart: true, network: 'local', created: Date.now() };
}

const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536;

/** A way in as server.json or a caller gives it, checked; null if it isn't one. */
function entryOf(raw: unknown): ServerEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Json;
  if (typeof e.service !== 'string' || !e.service || !isPort(e.port)) return null;
  if (e.hostPort !== undefined && e.hostPort !== null && !isPort(e.hostPort)) return null;
  if (e.path !== undefined && (typeof e.path !== 'string' || !e.path.startsWith('/') || e.path.length > 512)) return null;
  return {
    service: e.service,
    port: e.port,
    ...(isPort(e.hostPort) ? { hostPort: e.hostPort } : {}),
    web: e.web !== false,
    ...(typeof e.path === 'string' && e.path !== '/' ? { path: e.path } : {}),
  };
}

function readConfig(id: string): ServerConfig {
  const fallback = defaultConfig(id);
  let raw: Json;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(serverDir(id), 'server.json'), 'utf8')) as Json;
  } catch {
    return fallback;
  }
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 64) : fallback.name,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 500) : '',
    entry: entryOf(raw.entry),
    autostart: raw.autostart !== false,
    network: raw.network === 'lan' ? 'lan' : 'local',
    created: typeof raw.created === 'number' ? raw.created : fallback.created,
  };
}

async function writeConfig(id: string, config: ServerConfig): Promise<void> {
  const file = path.join(serverDir(id), 'server.json');
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`);
  await fsp.rename(tmp, file);
}

/** compose.yaml as docker-compose reads it, with its .env, cached until either changes. */
interface Resolved {
  key: string;
  project: Json | null;
  error: string | null;
}
const resolved = new Map<string, Resolved>();

function mtimeKey(id: string): string {
  const dir = serverDir(id);
  return [composeFile(id), path.join(dir, '.env')]
    .map((f) => {
      try {
        const s = f ? fs.statSync(f) : null;
        return s ? `${s.mtimeMs}:${s.size}` : '-';
      } catch {
        return '-';
      }
    })
    .join('|');
}

async function resolve(id: string, file = composeFile(id)): Promise<Resolved> {
  const key = mtimeKey(id);
  const cached = resolved.get(id);
  if (cached && cached.key === key && file === composeFile(id)) return cached;
  const compose = tools().compose;
  let result: Resolved;
  if (!compose || !file) {
    result = { key, project: null, error: compose ? 'It has no compose file.' : null };
  } else {
    try {
      const { stdout } = await run(compose, ['-p', id, '-f', path.basename(file), 'config', '--format', 'json'], { cwd: serverDir(id), env: composeEnv() });
      result = { key, project: JSON.parse(stdout) as Json, error: null };
    } catch (error) {
      result = { key, project: null, error: `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (file === composeFile(id)) resolved.set(id, result);
  return result;
}

function services(project: Json | null): [string, Json][] {
  const s = project?.services;
  return s && typeof s === 'object' ? Object.entries(s as Record<string, Json>) : [];
}

// ---------------------------------------------------------------------------
// What a compose file asks for that needs the user's say-so
// ---------------------------------------------------------------------------

function within(dir: string, target: string): boolean {
  let real = path.resolve(dir, target);
  try {
    real = fs.realpathSync(real);
  } catch {
    // Not there yet: compose makes it, where it says.
  }
  let base = dir;
  try {
    base = fs.realpathSync(dir);
  } catch {
    // The same.
  }
  return real === base || real.startsWith(base + path.sep);
}

const isRemote = (context: string) => /^(https?|git|ssh):\/\/|^git@|\.git(#.*)?$/.test(context);

function risks(id: string, project: Json | null): string[] {
  if (!project) return [];
  const dir = serverDir(id);
  const found: string[] = [];
  const outside = (what: string, p: string) => found.push(`${what} uses ${p}, outside its folder`);
  for (const [name, s] of services(project)) {
    const it = `“${name}”`;
    if (s.privileged === true) found.push(`${it} runs privileged, with every capability and device`);
    const netMode = typeof s.network_mode === 'string' ? s.network_mode : '';
    if (netMode === 'host') found.push(`${it} uses this computer’s network directly`);
    if (netMode.startsWith('container:')) found.push(`${it} joins another container’s network (${netMode.slice(10)})`);
    for (const key of ['pid', 'ipc', 'uts', 'userns_mode', 'cgroup'] as const) {
      if (s[key] === 'host') found.push(`${it} shares this computer’s ${key === 'pid' ? 'processes' : key === 'userns_mode' ? 'user namespace' : key}`);
    }
    if (typeof s.cgroup_parent === 'string' && s.cgroup_parent) found.push(`${it} picks its own cgroup (${s.cgroup_parent})`);
    const caps = (Array.isArray(s.cap_add) ? s.cap_add : []).map((c) => String(c).toUpperCase().replace(/^CAP_/, ''));
    const extra = caps.filter((c) => !DEFAULT_CAPS.has(c));
    if (extra.includes('ALL')) found.push(`${it} adds every capability`);
    else if (extra.length) found.push(`${it} adds the capabilities ${extra.join(', ')}`);
    if (Array.isArray(s.devices) && s.devices.length) {
      const devs = s.devices.map((d) => (typeof d === 'string' ? d.split(':')[0] : String((d as Json).source ?? '')));
      found.push(`${it} reaches the devices ${devs.join(', ')}`);
    }
    if (Array.isArray(s.device_cgroup_rules) && s.device_cgroup_rules.length) found.push(`${it} sets rules for devices`);
    for (const opt of Array.isArray(s.security_opt) ? s.security_opt.map(String) : []) {
      if (/unconfined|label[=:]disable|systempaths=unconfined/.test(opt)) found.push(`${it} turns off a protection (${opt})`);
    }
    for (const v of Array.isArray(s.volumes) ? (s.volumes as Json[]) : []) {
      if (v.type === 'bind' && typeof v.source === 'string' && !within(dir, v.source)) outside(it, v.source);
    }
    const build = s.build as Json | undefined;
    if (build && typeof build.context === 'string' && !isRemote(build.context) && !within(dir, build.context)) outside(`${it}’s build`, build.context);
    for (const e of Array.isArray(s.env_file) ? s.env_file : []) {
      const p = typeof e === 'string' ? e : String((e as Json).path ?? '');
      if (p && !within(dir, p)) outside(`${it}’s environment`, p);
    }
  }
  for (const [name, v] of Object.entries((project.volumes as Record<string, Json> | undefined) ?? {})) {
    const opts = (v?.driver_opts ?? {}) as Json;
    if (typeof opts.device === 'string' && !within(dir, opts.device)) outside(`The volume “${name}”`, opts.device);
  }
  for (const key of ['secrets', 'configs'] as const) {
    for (const [name, v] of Object.entries((project[key] as Record<string, Json> | undefined) ?? {})) {
      if (typeof v?.file === 'string' && !within(dir, v.file)) outside(`The ${key === 'secrets' ? 'secret' : 'config'} “${name}”`, v.file);
    }
  }
  return found;
}

function risksHash(list: string[]): string {
  return createHash('sha256').update(list.join('\n')).digest('hex');
}

function readApprovals(): Record<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(APPROVALS, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {};
  } catch {
    return {};
  }
}

async function writeApprovals(approvals: Record<string, string>): Promise<void> {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${APPROVALS}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(approvals, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, APPROVALS);
}

function isApproved(id: string, list: string[]): boolean {
  return list.length === 0 || readApprovals()[id] === risksHash(list);
}

// ---------------------------------------------------------------------------
// Ports: everything on 127.0.0.1, the way in where server.json says
// ---------------------------------------------------------------------------

interface PortSpec {
  target: number;
  published: string;
  protocol: 'tcp' | 'udp';
}

function portSpecs(service: Json): PortSpec[] {
  return (Array.isArray(service.ports) ? (service.ports as Json[]) : []).map((p) => ({
    target: Number(p.target),
    published: p.published === undefined || p.published === null ? '' : String(p.published),
    protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
  }));
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.once('error', () => done(true));
    probe.listen({ port, host: '0.0.0.0', exclusive: true }, () => probe.close(() => done(false)));
  });
}

/** A port for a way in that compose.yaml doesn't publish: one no other server has, free now. */
async function pickPort(id: string): Promise<number> {
  const taken = new Set<number>();
  for (const other of await serverIds()) {
    if (other === id) continue;
    const port = readConfig(other).entry?.hostPort;
    if (port) taken.add(port);
  }
  for (let port = PICK_FROM; port <= PICK_TO; port++) {
    if (!taken.has(port) && !(await portInUse(port))) return port;
  }
  throw new Error('There’s no free port for its way in.');
}

/** Where the way in is published on this computer, once the override is written. */
function entryHostPort(project: Json | null, entry: ServerEntry | null): number | null {
  if (!entry) return null;
  const service = services(project).find(([name]) => name === entry.service)?.[1];
  const spec = service && portSpecs(service).find((p) => p.target === entry.port && p.protocol === 'tcp' && /^\d+$/.test(p.published));
  return spec ? Number(spec.published) : (entry.hostPort ?? null);
}

/**
 * .din/override.yaml: each service's ports again (`!override`), published on
 * 127.0.0.1, the way in on 0.0.0.0 while the server's on the network, and
 * the way in published if compose.yaml doesn't.
 */
function overrideYaml(project: Json | null, config: ServerConfig): string {
  const lines = ['# Written by Din (electron/servers.mts) whenever the server starts. Change server.json, not this.', 'services:'];
  let any = false;
  const entry = config.entry;
  const lanIp = config.network === 'lan' ? '0.0.0.0' : '127.0.0.1';
  for (const [name, service] of services(project)) {
    const specs = portSpecs(service);
    const isEntryService = entry?.service === name;
    const out: string[] = [];
    let entryPublished = false;
    for (const p of specs) {
      const isWay = isEntryService && p.target === entry.port && p.protocol === 'tcp';
      const ip = isWay ? lanIp : '127.0.0.1';
      if (isWay && p.published) entryPublished = true;
      out.push(`${ip}:${p.published}:${p.target}/${p.protocol}`);
    }
    if (isEntryService && !entryPublished && entry.hostPort) {
      const at = out.findIndex((o) => o.endsWith(`::${entry.port}/tcp`));
      if (at >= 0) out.splice(at, 1);
      out.push(`${lanIp}:${entry.hostPort}:${entry.port}/tcp`);
    }
    if (!out.length) continue;
    any = true;
    lines.push(`  ${JSON.stringify(name)}:`, '    ports: !override');
    for (const o of out) lines.push(`      - ${JSON.stringify(o)}`);
  }
  return any ? `${lines.join('\n')}\n` : `${lines[0]}\n{}\n`;
}

async function writeOverride(id: string): Promise<void> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  let config = readConfig(id);
  // A way in compose.yaml doesn't publish gets a port of its own, kept.
  if (config.entry && !config.entry.hostPort) {
    const published = entryHostPort(project, { ...config.entry, hostPort: undefined });
    if (!published) {
      config = { ...config, entry: { ...config.entry, hostPort: await pickPort(id) } };
      await writeConfig(id, config);
    }
  }
  const dir = path.join(serverDir(id), '.din');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'override.yaml'), overrideYaml(project, config));
}

function composeArgs(id: string): string[] {
  return ['-p', id, '-f', path.basename(composeFile(id)!), '-f', path.join('.din', 'override.yaml')];
}

// ---------------------------------------------------------------------------
// systemd units
// ---------------------------------------------------------------------------

const unitName = (id: string) => `din-server-${id}.service`;

/** A value as systemd reads it in a unit: its specifiers escaped, quoted if it has spaces. */
function unitValue(value: string): string {
  const escaped = value.replace(/%/g, '%%');
  return /[\s"\\]/.test(escaped) ? `"${escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : escaped;
}

async function writeIfChanged(file: string, text: string): Promise<boolean> {
  const before = await fsp.readFile(file, 'utf8').catch(() => null);
  if (before === text) return false;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text);
  return true;
}

/**
 * What the units find programs on: Podman's and docker-compose's folders
 * (Podman finds its helpers itself), then the system's, with NixOS's setuid
 * wrappers (newuidmap, for rootless containers) first.
 */
function unitPath(t: { podman: string; compose?: string }): string {
  const dirs = [path.dirname(t.podman), t.compose ? path.dirname(t.compose) : '', '/run/wrappers/bin', '/run/current-system/sw/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set(dirs.filter(Boolean))].join(':');
}

let baseReady = false;

/** Podman's API on Din's socket, started by systemd when docker-compose connects to it. */
async function ensureBase(t: { podman: string }): Promise<void> {
  const socket = [
    '[Unit]',
    'Description=Podman’s API for Din’s servers',
    '',
    '[Socket]',
    'ListenStream=%t/din-servers/podman.sock',
    'SocketMode=0600',
    '',
    '[Install]',
    'WantedBy=sockets.target',
    '',
  ].join('\n');
  const service = [
    '[Unit]',
    'Description=Podman’s API for Din’s servers',
    `Requires=${SOCKET_UNIT}`,
    `After=${SOCKET_UNIT}`,
    '',
    '[Service]',
    'Type=exec',
    `Environment=${unitValue(`PATH=${unitPath(t)}`)}`,
    // The storage and configuration Din's own Podman commands use, where they're moved.
    ...Object.entries(process.env)
      .filter(([k, v]) => /^CONTAINERS_[A-Z_]+$/.test(k) && v)
      .map(([k, v]) => `Environment=${unitValue(`${k}=${v}`)}`),
    // It goes away a minute after the last call, and comes back with the next.
    `ExecStart=${unitValue(t.podman)} system service --time=60`,
    '',
  ].join('\n');
  const written = await Promise.all([
    writeIfChanged(path.join(UNIT_DIR, SOCKET_UNIT), socket),
    writeIfChanged(path.join(UNIT_DIR, API_UNIT), service),
  ]);
  const changed = written.some(Boolean);
  if (changed) await systemctl('daemon-reload');
  if (changed || !baseReady) await systemctl('enable', '--now', SOCKET_UNIT);
  baseReady = true;
  // So servers go on with nobody signed in; DinOS lingers anyway.
  if (!lingering()) {
    const loginctl = which('loginctl');
    if (loginctl) await run(loginctl, ['enable-linger']).catch(() => {});
  }
}

async function writeUnit(id: string, t: { podman: string; compose: string }): Promise<void> {
  await ensureBase(t);
  await writeOverride(id);
  const config = readConfig(id);
  const compose = [unitValue(t.compose), ...composeArgs(id).map(unitValue)].join(' ');
  const text = [
    '[Unit]',
    `Description=Din server: ${config.name.replace(/%/g, '%%')}`,
    `Requires=${SOCKET_UNIT}`,
    `After=${SOCKET_UNIT} network-online.target`,
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `WorkingDirectory=${serverDir(id).replace(/%/g, '%%')}`,
    'Environment=DOCKER_HOST=unix://%t/din-servers/podman.sock',
    `Environment=${unitValue(`PATH=${unitPath(t)}`)}`,
    `ExecStart=${compose} up -d --remove-orphans`,
    `ExecStop=${compose} stop`,
    'TimeoutStartSec=60min',
    'TimeoutStopSec=3min',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  if (await writeIfChanged(path.join(UNIT_DIR, unitName(id)), text)) await systemctl('daemon-reload');
  await systemctl(config.autostart ? 'enable' : 'disable', unitName(id)).catch(() => {});
}

interface UnitState {
  active: string;
  sub: string;
  result: string;
}

async function unitStates(ids: string[]): Promise<Map<string, UnitState>> {
  const states = new Map<string, UnitState>();
  if (!ids.length || !tools().systemctl) return states;
  const { stdout } = await systemctl('show', '-p', 'Id,ActiveState,SubState,Result', ...ids.map(unitName)).catch(() => ({ stdout: '' }));
  for (const block of stdout.split('\n\n')) {
    const fields = Object.fromEntries(
      block
        .split('\n')
        .map((l) => l.split('='))
        .filter((kv) => kv.length >= 2)
        .map(([k, ...v]) => [k, v.join('=')]),
    );
    const id = /^din-server-(.+)\.service$/.exec(fields.Id ?? '')?.[1];
    if (id) states.set(id, { active: fields.ActiveState ?? 'inactive', sub: fields.SubState ?? '', result: fields.Result ?? '' });
  }
  return states;
}

/** What went wrong bringing it up, from its unit's journal. */
async function unitError(id: string): Promise<string> {
  const journalctl = tools().journalctl;
  if (!journalctl) return 'It couldn’t be brought up.';
  const { stdout } = await run(journalctl, ['--user', '-u', unitName(id), '-n', '12', '-o', 'cat', '--no-pager']).catch(() => ({ stdout: '' }));
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(Starting|Stopping|Stopped|Started|din-server-.*: (Main process|Failed with|Consumed))|^Failed to start|^(Container|Network|Volume|Image) \S+ (Creat|Start|Stop|Remov|Pull|Wait|Download|Extract)/.test(l));
  // What docker-compose said went wrong, without its progress.
  const errors = lines.filter((l) => /error|denied|not found|failed|invalid|no such/i.test(l));
  const said = (errors.length ? errors : lines).slice(-3).map((l) => l.replace(/^Error response from daemon:\s*/, ''));
  return [...new Set(said)].join('\n') || 'It couldn’t be brought up.';
}

// ---------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------

function parseHealth(status: string): ServerContainer['health'] {
  const m = /\((healthy|unhealthy|starting|health: starting)\)/.exec(status);
  if (!m) return null;
  return m[1] === 'health: starting' ? 'starting' : (m[1] as ServerContainer['health']);
}

async function containers(): Promise<Map<string, ServerContainer[]>> {
  const byProject = new Map<string, ServerContainer[]>();
  const podman = tools().podman;
  if (!podman) return byProject;
  const { stdout } = await run(podman, ['ps', '-a', '--format', 'json', '--filter', `label=${PROJECT_LABEL}`]).catch(() => ({ stdout: '[]' }));
  let list: Json[];
  try {
    list = JSON.parse(stdout || '[]') as Json[];
  } catch {
    list = [];
  }
  for (const c of list) {
    const labels = (c.Labels ?? {}) as Record<string, string>;
    const project = labels[PROJECT_LABEL];
    if (!project) continue;
    const status = String(c.Status ?? '');
    const ports: ServerPort[] = (Array.isArray(c.Ports) ? (c.Ports as Json[]) : []).flatMap((p) => {
      const range = Number(p.range) || 1;
      return Array.from({ length: range }, (_, i) => ({
        hostIp: String(p.host_ip || '0.0.0.0'),
        hostPort: Number(p.host_port) + i,
        containerPort: Number(p.container_port) + i,
        protocol: p.protocol === 'udp' ? ('udp' as const) : ('tcp' as const),
      }));
    });
    const started = Number(c.StartedAt);
    const entry: ServerContainer = {
      id: String(c.Id ?? '').slice(0, 12),
      name: Array.isArray(c.Names) ? String(c.Names[0]) : String(c.Names ?? ''),
      service: labels[SERVICE_LABEL] ?? '',
      image: String(c.Image ?? ''),
      state: String(c.State ?? ''),
      status,
      health: parseHealth(status),
      ports,
      startedAt: started > 0 ? started * 1000 : null,
    };
    byProject.set(project, [...(byProject.get(project) ?? []), entry]);
  }
  for (const list of byProject.values()) list.sort((a, b) => a.service.localeCompare(b.service));
  return byProject;
}

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

async function serverIds(): Promise<string[]> {
  const entries = await fsp.readdir(SERVERS_DIR, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && ID.test(e.name) && composeFile(e.name)).map((e) => e.name).sort();
}

const busy = new Map<string, 'updating' | 'removing'>();
/** What went wrong with the last thing Din did to a server outside its unit (an update). */
const lastErrors = new Map<string, string>();

function stateOf(unit: UnitState | undefined, list: ServerContainer[]): { state: ServerState; containersStopped: boolean } {
  const up = list.filter((c) => c.state === 'running');
  const healthy = up.filter((c) => c.health !== 'unhealthy');
  const exitedBadly = list.some((c) => c.state === 'restarting' || (c.state === 'exited' && !/Exited \(0\)/.test(c.status)));
  const fromContainers = (): ServerState => {
    if (!list.length || !up.length) return list.length && exitedBadly ? 'failed' : 'stopped';
    return healthy.length === up.length && !exitedBadly ? 'running' : 'degraded';
  };
  switch (unit?.active) {
    case 'activating':
      return { state: 'starting', containersStopped: false };
    case 'deactivating':
      return { state: 'stopping', containersStopped: false };
    case 'failed':
      return { state: up.length ? fromContainers() : 'failed', containersStopped: false };
    case 'active': {
      const s = fromContainers();
      return { state: s === 'stopped' ? 'failed' : s, containersStopped: s === 'stopped' || s === 'failed' };
    }
    default:
      return { state: fromContainers(), containersStopped: false };
  }
}

function urlFor(config: ServerConfig, port: number | null, host: string): string | null {
  if (!config.entry || !port) return null;
  return config.entry.web ? `http://${host}:${port}${config.entry.path ?? '/'}` : `${host}:${port}`;
}

function lanAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('10.88.') && !a.address.startsWith('10.89.')) return a.address;
    }
  }
  return null;
}

async function infoFor(id: string, unit: UnitState | undefined, list: ServerContainer[]): Promise<ServerInfo> {
  const config = readConfig(id);
  const { project, error: configError } = await resolve(id);
  const found = risks(id, project);
  const { state, containersStopped } = stateOf(unit, list);
  let error: string | null = configError ?? lastErrors.get(id) ?? null;
  if (!error && state === 'failed') error = containersStopped ? 'Its containers stopped.' : await unitError(id);
  const running = list.find((c) => c.service === config.entry?.service && c.state === 'running');
  const published = running?.ports.find((p) => p.containerPort === config.entry?.port && p.protocol === 'tcp')?.hostPort ?? entryHostPort(project, config.entry);
  const lan = config.network === 'lan' ? lanAddress() : null;
  return {
    id,
    dir: serverDir(id),
    config,
    state,
    busy: busy.get(id) ?? null,
    containers: list,
    services: services(project).map(([name]) => name),
    url: urlFor(config, published, 'localhost'),
    lanUrl: lan ? urlFor(config, published, lan) : null,
    risks: found,
    approved: isApproved(id, found),
    error,
  };
}

async function list(): Promise<ServerInfo[]> {
  const ids = await serverIds();
  const [units, byProject] = await Promise.all([unitStates(ids), containers()]);
  return Promise.all(ids.map((id) => infoFor(id, units.get(id), byProject.get(id) ?? [])));
}

async function info(id: string): Promise<ServerInfo> {
  const [units, byProject] = await Promise.all([unitStates([id]), containers()]);
  return infoFor(id, units.get(id), byProject.get(id) ?? []);
}

// Pushed while something's changing (starting, stopping, updating), and for
// a few seconds after, for containers coming up behind their unit.
let watchTimer: ReturnType<typeof setTimeout> | null = null;
let watchUntil = 0;
let lastPushed = '';

async function tick(): Promise<void> {
  watchTimer = null;
  let moving = false;
  try {
    const servers = await list();
    const json = JSON.stringify(servers);
    if (json !== lastPushed) {
      lastPushed = json;
      sendToShell('servers:changed', servers);
    }
    moving = servers.some((s) => s.busy || s.state === 'starting' || s.state === 'stopping');
  } catch {
    // The next one.
  }
  if (moving) watchUntil = Math.max(watchUntil, Date.now() + 6_000);
  if (Date.now() < watchUntil) watchTimer = setTimeout(() => void tick(), moving ? 1_500 : 3_000);
}

/** Push the list soon, and keep at it while it changes. */
function changed(): void {
  watchUntil = Math.max(watchUntil, Date.now() + 6_000);
  if (!watchTimer) watchTimer = setTimeout(() => void tick(), 300);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

async function assertApproved(id: string): Promise<void> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  const found = risks(id, project);
  if (!isApproved(id, found)) throw new Error(`It needs your approval first: ${found.join('; ')}.`);
}

async function start(id: string): Promise<ServerInfo> {
  const t = await ready();
  await assertApproved(id);
  lastErrors.delete(id);
  await writeUnit(id, t);
  // Without waiting: pulling images can take a while, and the list shows it starting.
  await systemctl('start', '--no-block', unitName(id));
  changed();
  return info(id);
}

async function stop(id: string): Promise<ServerInfo> {
  await ready();
  lastErrors.delete(id);
  await systemctl('stop', '--no-block', unitName(id));
  // A failed unit stays failed after stopping; this server is stopped.
  await systemctl('reset-failed', unitName(id)).catch(() => {});
  // Containers brought up some other way (docker compose up by hand) stop too.
  const units = await unitStates([id]);
  if (units.get(id)?.active !== 'active' && units.get(id)?.active !== 'deactivating') {
    const t = await ready();
    if (fs.existsSync(path.join(serverDir(id), '.din', 'override.yaml'))) {
      void run(t.compose, [...composeArgs(id), 'stop'], { cwd: serverDir(id), env: composeEnv(), timeout: 5 * 60_000 }).catch(() => {}).finally(changed);
    }
  }
  changed();
  return info(id);
}

async function restart(id: string): Promise<ServerInfo> {
  const t = await ready();
  await assertApproved(id);
  lastErrors.delete(id);
  await writeUnit(id, t);
  await systemctl('restart', '--no-block', unitName(id));
  changed();
  return info(id);
}

/** Bring a running server up again with what changed (its ports, its compose file), recreating only that. */
async function reapply(id: string): Promise<void> {
  const units = await unitStates([id]);
  if (units.get(id)?.active !== 'active') return;
  const t = await ready();
  await writeUnit(id, t);
  await run(t.compose, [...composeArgs(id), 'up', '-d', '--remove-orphans'], { cwd: serverDir(id), env: composeEnv(), timeout: LONG_MS });
}

async function update(id: string): Promise<ServerInfo> {
  const t = await ready();
  await assertApproved(id);
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  busy.set(id, 'updating');
  lastErrors.delete(id);
  changed();
  void (async () => {
    try {
      await writeUnit(id, t);
      const { project } = await resolve(id);
      const env = { cwd: serverDir(id), env: composeEnv(), timeout: LONG_MS };
      await run(t.compose, [...composeArgs(id), 'pull', '--ignore-buildable'], env);
      if (services(project).some(([, s]) => s.build)) await run(t.compose, [...composeArgs(id), 'build', '--pull'], env);
      await reapply(id);
    } catch (error) {
      lastErrors.set(id, `Updating it failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      busy.delete(id);
      changed();
    }
  })();
  return info(id);
}

function cleanName(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('A server needs a name.');
  const name = raw.replace(/\s+/g, ' ').trim();
  if (name.length > 64) throw new Error('A name is at most 64 characters.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('A name can’t have control characters.');
  return name;
}

/** The firewall rule for a server's way in, while it's on the network. */
function firewallRule(config: ServerConfig, port: number | null) {
  return port ? { protocol: 'tcp' as const, from: port, to: port, name: `Server: ${config.name}`.slice(0, 64) } : null;
}

async function configure(id: string, raw: unknown): Promise<ServerInfo> {
  if (!raw || typeof raw !== 'object') throw new Error('Nothing to change');
  const patch = raw as Json;
  const before = readConfig(id);
  const next: ServerConfig = { ...before };
  if ('name' in patch) next.name = cleanName(patch.name);
  if ('description' in patch) {
    if (typeof patch.description !== 'string' || patch.description.length > 500) throw new Error('A description is at most 500 characters.');
    next.description = patch.description.trim();
  }
  if ('autostart' in patch) next.autostart = patch.autostart === true;
  if ('network' in patch) {
    if (patch.network !== 'local' && patch.network !== 'lan') throw new Error('The network is local or lan.');
    next.network = patch.network;
  }
  if ('entry' in patch) {
    if (patch.entry === null) next.entry = null;
    else if (entryOf(patch.entry)) next.entry = entryOf(patch.entry);
    else throw new Error('A way in is a service, the port it serves on, and whether it’s a web page.');
    const { project } = await resolve(id);
    if (next.entry && !services(project).some(([name]) => name === next.entry!.service)) throw new Error(`It has no service called “${next.entry.service}”.`);
  }
  if (next.network === 'lan' && !next.entry) throw new Error('Choose its way in before putting it on the network.');
  await writeConfig(id, next);

  const portsChanged = JSON.stringify(before.entry) !== JSON.stringify(next.entry) || before.network !== next.network;
  if (portsChanged) await writeOverride(id);
  const { project } = await resolve(id);
  const oldRule = before.network === 'lan' ? firewallRule(before, entryHostPort(project, before.entry)) : null;
  const newRule = next.network === 'lan' ? firewallRule(next, entryHostPort(project, readConfig(id).entry)) : null;
  if (JSON.stringify(oldRule) !== JSON.stringify(newRule)) {
    if (oldRule) await closePort(oldRule).catch(() => {});
    if (newRule) await openPort(newRule);
  }
  if (portsChanged) await reapply(id);
  else if (before.autostart !== next.autostart || before.name !== next.name) {
    const t = tools();
    if (fs.existsSync(path.join(UNIT_DIR, unitName(id))) && t.podman && t.compose) await writeUnit(id, { podman: t.podman, compose: t.compose });
  }
  changed();
  return info(id);
}

async function approve(id: string): Promise<ServerInfo> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  const found = risks(id, project);
  const approvals = readApprovals();
  if (found.length) approvals[id] = risksHash(found);
  else delete approvals[id];
  await writeApprovals(approvals);
  changed();
  return info(id);
}

async function composeText(id: string): Promise<string> {
  return fsp.readFile(composeFile(id)!, 'utf8');
}

async function saveCompose(id: string, text: unknown): Promise<ServerInfo> {
  if (typeof text !== 'string' || !text.trim()) throw new Error('A compose file can’t be empty.');
  if (text.length > MAX_COMPOSE) throw new Error('That compose file is too big.');
  const file = composeFile(id)!;
  // Checked as docker-compose reads it before it replaces the old one.
  const candidate = path.join(path.dirname(file), `.compose.${process.pid}.yaml`);
  await fsp.writeFile(candidate, text);
  try {
    const check = await resolve(id, candidate);
    if (check.error) throw new Error(check.error.split(candidate).join(path.basename(file)).split(path.basename(candidate)).join(path.basename(file)));
    await fsp.rename(candidate, file);
  } finally {
    await fsp.rm(candidate, { force: true });
  }
  resolved.delete(id);
  const { project } = await resolve(id);
  if (isApproved(id, risks(id, project))) await reapply(id);
  changed();
  return info(id);
}

async function secret(id: string, raw: unknown): Promise<boolean> {
  if (typeof raw !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(raw)) throw new Error('A secret’s name is letters, digits and _, like DB_PASSWORD.');
  const file = path.join(serverDir(id), '.env');
  const text = await fsp.readFile(file, 'utf8').catch(() => '');
  if (text.split('\n').some((line) => line.replace(/^\s*export\s+/, '').startsWith(`${raw}=`))) return false;
  const value = randomBytes(24).toString('base64url');
  await fsp.writeFile(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${raw}=${value}\n`, { mode: 0o600 });
  await fsp.chmod(file, 0o600);
  return true;
}

async function logs(id: string, raw: unknown): Promise<string> {
  const t = await ready();
  const options = (raw && typeof raw === 'object' ? raw : {}) as ServerLogOptions;
  const tail = Math.min(5000, Math.max(1, Number.isInteger(options.tail) ? options.tail! : 200));
  const args = [...composeArgs(id), 'logs', '--no-color', '--tail', String(tail)];
  if (options.service !== undefined) {
    const { project } = await resolve(id);
    if (typeof options.service !== 'string' || !services(project).some(([name]) => name === options.service)) throw new Error('It has no such service.');
    args.push(options.service);
  }
  await ensureBase(t);
  if (!fs.existsSync(path.join(serverDir(id), '.din', 'override.yaml'))) await writeOverride(id);
  const { stdout, stderr } = await run(t.compose, args, { cwd: serverDir(id), env: composeEnv(), timeout: QUICK_MS });
  const out = stdout || stderr;
  // What went wrong starting it, which its containers' logs don't have.
  const units = await unitStates([id]);
  if (units.get(id)?.active === 'failed' || units.get(id)?.active === 'activating') {
    const journalctl = t.journalctl;
    if (journalctl) {
      const { stdout: journal } = await run(journalctl, ['--user', '-u', unitName(id), '-n', String(Math.min(tail, 200)), '-o', 'short-iso', '--no-pager']).catch(() => ({ stdout: '' }));
      return [journal.trim(), out.trim()].filter(Boolean).join('\n\n');
    }
  }
  return out;
}

const SIZE_UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };

function parseSize(text: string): number {
  const m = /^([\d.]+)\s*([a-z]*)$/i.exec(text.trim());
  if (!m) return 0;
  return Math.round(Number(m[1]) * (SIZE_UNITS[m[2].toLowerCase() || 'b'] ?? 1));
}

async function stats(id: string): Promise<ServerStats[]> {
  const t = await ready();
  const list = ((await containers()).get(id) ?? []).filter((c) => c.state === 'running');
  if (!list.length) return [];
  const { stdout } = await run(t.podman, ['stats', '--no-stream', '--format', 'json', ...list.map((c) => c.id)]).catch(() => ({ stdout: '[]' }));
  let raw: Json[];
  try {
    raw = JSON.parse(stdout) as Json[];
  } catch {
    raw = [];
  }
  return raw.map((s) => {
    const c = list.find((x) => s.id && x.id.startsWith(String(s.id).slice(0, 12)));
    const [netIn, netOut] = String(s.net_io ?? '0B / 0B').split('/').map(parseSize);
    return {
      service: c?.service ?? '',
      name: String(s.name ?? c?.name ?? ''),
      cpuPercent: Number.parseFloat(String(s.cpu_percent ?? '0')) || 0,
      memoryBytes: parseSize(String(s.mem_usage ?? '0B').split('/')[0]),
      netInBytes: netIn ?? 0,
      netOutBytes: netOut ?? 0,
      pids: Number(s.pids) || 0,
    };
  });
}

async function remove(id: string): Promise<void> {
  const t = await ready();
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  busy.set(id, 'removing');
  changed();
  try {
    const config = readConfig(id);
    const { project } = await resolve(id);
    const unit = path.join(UNIT_DIR, unitName(id));
    await systemctl('disable', '--now', unitName(id)).catch(() => {});
    await systemctl('reset-failed', unitName(id)).catch(() => {});
    if (fs.existsSync(unit)) {
      await fsp.rm(unit, { force: true });
      await systemctl('daemon-reload').catch(() => {});
    }
    if (project) {
      await ensureBase(t);
      if (!fs.existsSync(path.join(serverDir(id), '.din', 'override.yaml'))) await writeOverride(id).catch(() => {});
      await run(t.compose, [...composeArgs(id), 'down', '--volumes', '--remove-orphans', '--rmi', 'local'], { cwd: serverDir(id), env: composeEnv(), timeout: 10 * 60_000 }).catch(() => {});
    }
    const rule = config.network === 'lan' ? firewallRule(config, entryHostPort(project, config.entry)) : null;
    if (rule) await closePort(rule).catch(() => {});
    await trash(serverDir(id));
    const approvals = readApprovals();
    if (approvals[id]) {
      delete approvals[id];
      await writeApprovals(approvals);
    }
    resolved.delete(id);
    lastErrors.delete(id);
  } finally {
    busy.delete(id);
    changed();
  }
}

// ---------------------------------------------------------------------------
// Making one
// ---------------------------------------------------------------------------

const IMAGE = /^[a-z0-9][a-z0-9._\-/:@]{0,254}$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function imageCompose(raw: Json): string {
  if (typeof raw.image !== 'string' || !IMAGE.test(raw.image)) throw new Error('That isn’t an image name, like docker.io/library/nginx or ghcr.io/owner/app:latest.');
  const lines = ['services:', '  app:', `    image: ${JSON.stringify(raw.image)}`, '    restart: unless-stopped'];
  const volumes = Array.isArray(raw.volumes) ? raw.volumes : [];
  if (volumes.length) {
    lines.push('    volumes:');
    for (const v of volumes) {
      if (typeof v !== 'string' || !v.startsWith('/') || v.includes(':') || v.length > 256) throw new Error('A kept folder is a path in the container, like /config.');
      const local = v.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]+/g, '-') || 'root';
      lines.push(`      - ${JSON.stringify(`./data/${local}:${v}`)}`);
    }
  }
  const env = raw.environment && typeof raw.environment === 'object' ? Object.entries(raw.environment as Json) : [];
  if (env.length) {
    lines.push('    environment:');
    for (const [k, v] of env) {
      if (!ENV_NAME.test(k) || typeof v !== 'string') throw new Error(`${k} isn’t a variable’s name and its value.`);
      lines.push(`      ${k}: ${JSON.stringify(v)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

async function freeId(name: string): Promise<string> {
  const base = (name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/, '')) || 'server';
  for (let n = 1; n < 100; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!fs.existsSync(serverDir(id))) return id;
  }
  throw new Error('There are too many servers by that name.');
}

async function create(raw: unknown): Promise<ServerInfo> {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid server');
  const input = raw as Json;
  await ready();
  const name = cleanName(input.name);
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 500) : '';
  let compose: string;
  let entry: ServerEntry | null = null;
  if (typeof input.compose === 'string') {
    if (!input.compose.trim()) throw new Error('A compose file can’t be empty.');
    if (input.compose.length > MAX_COMPOSE) throw new Error('That compose file is too big.');
    compose = input.compose.endsWith('\n') ? input.compose : `${input.compose}\n`;
    if (input.entry !== undefined && input.entry !== null) {
      entry = entryOf(input.entry);
      if (!entry) throw new Error('A way in is a service, the port it serves on, and whether it’s a web page.');
    }
  } else {
    compose = imageCompose(input);
    if (input.port !== undefined) {
      if (!Number.isInteger(input.port) || (input.port as number) < 1 || (input.port as number) > 65535) throw new Error('A port is a number from 1 to 65535.');
      entry = { service: 'app', port: input.port as number, web: input.web !== false };
    }
  }

  await fsp.mkdir(SERVERS_DIR, { recursive: true });
  const id = await freeId(name);
  const dir = serverDir(id);
  await fsp.mkdir(dir);
  try {
    await fsp.mkdir(path.join(dir, 'data'));
    await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
    const { project, error } = await resolve(id);
    if (error) throw new Error(error);
    // A way in when none was given: the first port compose.yaml publishes.
    if (!entry) {
      for (const [service, s] of services(project)) {
        const p = portSpecs(s).find((spec) => spec.protocol === 'tcp' && spec.target);
        if (p) {
          entry = { service, port: p.target, web: true };
          break;
        }
      }
    }
    if (entry && !services(project).some(([n]) => n === entry!.service)) throw new Error(`It has no service called “${entry.service}”.`);
    await writeConfig(id, { name, description, entry, autostart: input.autostart !== false, network: 'local', created: Date.now() });
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true });
    resolved.delete(id);
    throw error;
  }
  const { project } = await resolve(id);
  if (isApproved(id, risks(id, project))) return start(id);
  changed();
  return info(id);
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

export function registerServersHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  const { assertShellSender } = options;
  sendToShell = options.sendToShell;

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(`servers:${channel}`, (event, ...args: unknown[]) => {
      assertShellSender(event);
      return fn(...args);
    });

  handle('status', () => status());
  handle('list', async () => {
    const servers = await list();
    lastPushed = JSON.stringify(servers);
    return servers;
  });
  handle('create', (server) => create(server as NewServer));
  handle('start', (id) => start(checkId(id)));
  handle('stop', (id) => stop(checkId(id)));
  handle('restart', (id) => restart(checkId(id)));
  handle('update', (id) => update(checkId(id)));
  handle('configure', (id, patch) => configure(checkId(id), patch));
  handle('approve', (id) => approve(checkId(id)));
  handle('compose', (id) => composeText(checkId(id)));
  handle('saveCompose', (id, text) => saveCompose(checkId(id), text));
  handle('secret', (id, name) => secret(checkId(id), name));
  handle('logs', (id, opts) => logs(checkId(id), opts));
  handle('stats', (id) => stats(checkId(id)));
  handle('remove', (id) => remove(checkId(id)));
}

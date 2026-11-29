// The Servers bridge (window.dinos.servers for `din servers`, and
// din.system.servers for the Servers app): services that keep running on
// this computer. Types are src/lib/servers.ts.
//
// A server is a folder of ~/Servers with a compose file in it, and nothing
// else of Din's: the folder's name is its name, and its compose project's
// name is what Docker Compose makes of it (or compose.yaml's own `name`), so
// `docker compose` run in the folder works on the same containers. What it
// publishes in `ports:` is how it's reached; whether a port answers HTTP is
// asked of it. Din keeps what's this computer's to decide in its own state
// (~/.local/state/din/servers): whether other devices may reach the server,
// what's been allowed of its compose file, and the firewall ports it opened.
// Each start writes an override there, merged after compose.yaml, that
// publishes every port on 127.0.0.1, or on every address (and through the
// firewall) once the user puts the server on the network.
//
// It runs as the user, under the user's systemd, with rootless Podman:
// docker-compose talks to Podman's API on a socket of Din's
// (din-podman.socket, started when something connects to it), and each
// server is a unit (din-server-<project>.service) that brings the project up
// and takes it down; it starts with the computer when the unit is enabled,
// which is the setting. With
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
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { trash } from './files.mts';
import { closePort, openPort } from './firewall.mts';
import { canInstall } from './system-packages.mts';
import { which } from './system.mts';
import type {
  ContainerPort,
  NewServer,
  ServerContainer,
  ServerInfo,
  ServerLogOptions,
  ServerNetwork,
  ServerPort,
  ServersStatus,
  ServerState,
  ServerStats,
} from '../src/lib/servers.ts';

const HOME = os.homedir();
const SERVERS_DIR = path.join(HOME, 'Servers');
const STATE_HOME = process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state');
const STATE_DIR = path.join(STATE_HOME, 'din', 'servers');
/** Per server, by folder name: its network, what's been allowed of it, the ports opened for it. */
const KEPT = path.join(STATE_DIR, 'servers.json');
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
const UNIT_DIR = path.join(CONFIG_HOME, 'systemd', 'user');
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '';
const SOCKET = RUNTIME_DIR ? path.join(RUNTIME_DIR, 'din-servers', 'podman.sock') : '';
const SOCKET_UNIT = 'din-podman.socket';
const API_UNIT = 'din-podman.service';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';

const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const MAX_COMPOSE = 256 * 1024;
const QUICK_MS = 30_000;
/** Pulling and building can take a long time on a slow connection. */
const LONG_MS = 60 * 60_000;
/** Ports Din picks for a new server made from an image. */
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

/**
 * The compose project name Docker Compose makes of a folder's name (as
 * src/lib/servers.ts's composeProjectName, which electron/ can't import).
 */
function projectNameOf(folder: string): string {
  return folder
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[-_]+/, '');
}

/** Why a folder name can't be a server's, or null. */
function nameProblem(name: string): string | null {
  if (!name) return 'A server needs a name.';
  if (name.length > 64) return 'A name is at most 64 characters.';
  if (name.includes('/') || name.includes('\\')) return 'A name can’t have a slash in it.';
  if (name.startsWith('.')) return 'A name can’t start with a dot.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'A name can’t have control characters.';
  if (!projectNameOf(name)) return 'A name needs a letter or a digit in it.';
  return null;
}

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  const problem = nameProblem(name);
  if (problem) throw new Error(problem);
  return name;
}

function checkId(raw: unknown): string {
  if (typeof raw !== 'string' || nameProblem(raw)) throw new Error('Not a server');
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

/**
 * Read a compose file in the server's folder as docker-compose does, with no
 * project name given: compose.yaml's `name`, or the folder's, as Docker
 * Compose makes it, so `docker compose` run in the folder is the same project.
 */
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
      const { stdout } = await run(compose, ['-f', path.basename(file), 'config', '--format', 'json'], { cwd: serverDir(id), env: composeEnv() });
      result = { key, project: JSON.parse(stdout) as Json, error: null };
    } catch (error) {
      result = { key, project: null, error: `${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  if (file === composeFile(id)) resolved.set(id, result);
  return result;
}

/** Its compose project's name: what compose read, or what it would make of the folder's name. */
function projectOf(id: string, project: Json | null): string {
  return typeof project?.name === 'string' && project.name ? project.name : projectNameOf(id);
}

function services(project: Json | null): [string, Json][] {
  const s = project?.services;
  return s && typeof s === 'object' ? Object.entries(s as Record<string, Json>) : [];
}

// ---------------------------------------------------------------------------
// What this computer keeps of each server: whether other devices may reach
// it, what's been allowed of its compose file, and the firewall ports Din
// opened for it. By folder name, in Din's state, never the server's folder.
// ---------------------------------------------------------------------------

interface Kept {
  network?: ServerNetwork;
  /** The hash of the risks the user allowed. */
  approved?: string;
  /** The ports Din let through the firewall for it. */
  opened?: { protocol: 'tcp' | 'udp'; from: number; to: number }[];
}

function readKept(): Record<string, Kept> {
  try {
    const raw = JSON.parse(fs.readFileSync(KEPT, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, Kept>) : {};
  } catch {
    return {};
  }
}

async function writeKept(all: Record<string, Kept>): Promise<void> {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${KEPT}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  await fsp.rename(tmp, KEPT);
}

function kept(id: string): Kept {
  return readKept()[id] ?? {};
}

async function keep(id: string, change: Partial<Kept> | null): Promise<void> {
  const all = readKept();
  if (change === null) delete all[id];
  else all[id] = { ...all[id], ...change };
  await writeKept(all);
}

/**
 * What the first Servers kept in a server's own folder: server.json (its
 * network carried over; the rest is the compose file's or systemd's now) and
 * .din/, its old override.
 */
async function migrate(id: string): Promise<void> {
  const dir = serverDir(id);
  const old = path.join(dir, 'server.json');
  if (fs.existsSync(old)) {
    try {
      const raw = JSON.parse(await fsp.readFile(old, 'utf8')) as Json;
      if (raw.network === 'lan') await keep(id, { network: 'lan' });
    } catch {
      // Nothing worth keeping.
    }
    await fsp.rm(old, { force: true });
  }
  const oldOverride = path.join(dir, '.din');
  if (!fs.existsSync(oldOverride)) return;
  await fsp.rm(oldOverride, { recursive: true, force: true });
  // Its unit ran compose with that override: written again, with Din's.
  const t = tools();
  if (t.podman && t.compose && fs.existsSync(path.join(UNIT_DIR, unitName(projectOf(id, (await resolve(id)).project))))) {
    await writeUnit(id, { podman: t.podman, compose: t.compose }).catch(() => {});
  }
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

function isApproved(id: string, list: string[]): boolean {
  return list.length === 0 || kept(id).approved === risksHash(list);
}

// ---------------------------------------------------------------------------
// Ports: what compose.yaml publishes, kept to 127.0.0.1 unless the server's
// on the network
// ---------------------------------------------------------------------------

interface PortSpec {
  service: string;
  target: number;
  /** A port, a range (8000-8010), or empty for one Podman picks. */
  published: string;
  protocol: 'tcp' | 'udp';
}

function portSpecs(project: Json | null): PortSpec[] {
  return services(project).flatMap(([service, s]) =>
    (Array.isArray(s.ports) ? (s.ports as Json[]) : []).map((p) => ({
      service,
      target: Number(p.target),
      published: p.published === undefined || p.published === null ? '' : String(p.published),
      protocol: p.protocol === 'udp' ? ('udp' as const) : ('tcp' as const),
    })),
  );
}

/** The host ports a spec takes, when they're fixed. */
function fixedRange(spec: PortSpec): { from: number; to: number } | null {
  const m = /^(\d+)(?:-(\d+))?$/.exec(spec.published);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  return from > 0 && to >= from && to < 65536 ? { from, to } : null;
}

function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.once('error', () => done(true));
    probe.listen({ port, host: '0.0.0.0', exclusive: true }, () => probe.close(() => done(false)));
  });
}

/** A port for a new server's image: free now, and no other server's compose file publishes it. */
async function pickPort(): Promise<number> {
  const taken = new Set<number>();
  for (const other of await serverIds()) {
    for (const spec of portSpecs((await resolve(other)).project)) {
      const range = fixedRange(spec);
      if (range) for (let p = range.from; p <= range.to; p++) taken.add(p);
    }
  }
  for (let port = PICK_FROM; port <= PICK_TO; port++) {
    if (!taken.has(port) && !(await portInUse(port))) return port;
  }
  throw new Error('There’s no free port for it.');
}

function overridePath(project: string): string {
  return path.join(STATE_DIR, 'overrides', `${project}.yaml`);
}

/**
 * Its override: each service's ports again (`!override`), published on
 * 127.0.0.1, or on every address while the server's on the network, whatever
 * compose.yaml says. Merged after compose.yaml, so paths in compose.yaml are
 * still its folder's.
 */
async function writeOverride(id: string): Promise<string> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  const ip = kept(id).network === 'lan' ? '0.0.0.0' : '127.0.0.1';
  const lines = ['# Written by Din (electron/servers.mts) whenever the server starts.', 'services:'];
  const byService = new Map<string, string[]>();
  for (const spec of portSpecs(project)) {
    byService.set(spec.service, [...(byService.get(spec.service) ?? []), `${ip}:${spec.published}:${spec.target}/${spec.protocol}`]);
  }
  for (const [service, ports] of byService) {
    lines.push(`  ${JSON.stringify(service)}:`, '    ports: !override');
    for (const p of ports) lines.push(`      - ${JSON.stringify(p)}`);
  }
  if (!byService.size) lines[1] = 'services: {}';
  const file = overridePath(projectOf(id, project));
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fsp.writeFile(file, `${lines.join('\n')}\n`);
  return file;
}

async function composeArgs(id: string): Promise<string[]> {
  const file = composeFile(id);
  if (!file) throw new Error(`There’s no server called “${id}”.`);
  const { project } = await resolve(id);
  const override = overridePath(projectOf(id, project));
  if (!fs.existsSync(override)) await writeOverride(id);
  return ['-f', path.basename(file), '-f', override];
}

/** Let the server's fixed ports through the firewall while it's on the network, and close what Din opened for it otherwise. */
async function syncFirewall(id: string, closeAll = false): Promise<void> {
  const k = kept(id);
  const want = new Map<string, { protocol: 'tcp' | 'udp'; from: number; to: number }>();
  if (!closeAll && k.network === 'lan') {
    for (const spec of portSpecs((await resolve(id)).project)) {
      const range = fixedRange(spec);
      if (range) want.set(`${spec.protocol}:${range.from}-${range.to}`, { protocol: spec.protocol, ...range });
    }
  }
  const had = new Map((k.opened ?? []).map((r) => [`${r.protocol}:${r.from}-${r.to}`, r]));
  for (const [key, rule] of had) if (!want.has(key)) await closePort({ ...rule, name: '' }).catch(() => {});
  for (const [key, rule] of want) if (!had.has(key)) await openPort({ ...rule, name: `Server: ${id}`.slice(0, 64) });
  if (!closeAll) await keep(id, { opened: [...want.values()] });
}

/** Whether a port on this computer answers HTTP, asked again after half a minute. */
const webCache = new Map<number, { web: boolean; at: number }>();

function answersHttp(port: number): Promise<boolean> {
  const cached = webCache.get(port);
  if (cached && Date.now() - cached.at < 30_000) return Promise.resolve(cached.web);
  return new Promise((done) => {
    const finish = (web: boolean) => {
      webCache.set(port, { web, at: Date.now() });
      done(web);
    };
    const req = http.request({ host: '127.0.0.1', port, path: '/', method: 'GET', timeout: 1500 }, (res) => {
      res.resume();
      finish(true);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => finish(false));
    req.end();
  });
}

function lanAddress(): string | null {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('10.88.') && !a.address.startsWith('10.89.')) return a.address;
    }
  }
  return null;
}

/** The ports compose.yaml publishes, where each is on this computer, and whether it's a web page. */
async function publishedPorts(project: Json | null, list: ServerContainer[], network: ServerNetwork): Promise<ServerPort[]> {
  const lan = network === 'lan' ? lanAddress() : null;
  return Promise.all(
    portSpecs(project).map(async (spec) => {
      const container = list.find((c) => c.service === spec.service && c.state === 'running');
      const live = container?.ports.find((p) => p.containerPort === spec.target && p.protocol === spec.protocol);
      const hostPort = live?.hostPort ?? fixedRange(spec)?.from ?? null;
      const web = live && spec.protocol === 'tcp' ? await answersHttp(live.hostPort) : null;
      const at = (host: string) => (hostPort ? (web ? `http://${host}:${hostPort}/` : `${host}:${hostPort}`) : null);
      return {
        service: spec.service,
        containerPort: spec.target,
        hostPort,
        protocol: spec.protocol,
        web,
        url: at('localhost'),
        lanUrl: lan ? at(lan) : null,
      };
    }),
  );
}

// ---------------------------------------------------------------------------
// systemd units
// ---------------------------------------------------------------------------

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

/** Its unit's name, by its compose project's, which is all characters a unit's name takes. */
const unitName = (project: string) => `din-server-${project}.service`;

/**
 * Write its unit and override. A new unit is enabled unless `autostart` says
 * otherwise; an existing one stays as it was, which is the setting.
 */
async function writeUnit(id: string, t: { podman: string; compose: string }, autostart?: boolean): Promise<string> {
  await ensureBase(t);
  await writeOverride(id);
  const { project } = await resolve(id);
  const name = projectOf(id, project);
  const unitFile = path.join(UNIT_DIR, unitName(name));
  const isNew = !fs.existsSync(unitFile);
  const compose = [unitValue(t.compose), ...(await composeArgs(id)).map(unitValue)].join(' ');
  const text = [
    '[Unit]',
    `Description=Din server: ${id.replace(/%/g, '%%')}`,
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
  if (await writeIfChanged(unitFile, text)) await systemctl('daemon-reload');
  if (autostart !== undefined || isNew) await systemctl(autostart === false ? 'disable' : 'enable', unitName(name)).catch(() => {});
  return name;
}

interface UnitState {
  active: string;
  enabled: boolean;
}

/** Its units' states, by compose project. */
async function unitStates(projects: string[]): Promise<Map<string, UnitState>> {
  const states = new Map<string, UnitState>();
  if (!projects.length || !tools().systemctl) return states;
  const { stdout } = await systemctl('show', '-p', 'Id,ActiveState,UnitFileState', ...projects.map(unitName)).catch(() => ({ stdout: '' }));
  for (const block of stdout.split('\n\n')) {
    const fields = Object.fromEntries(
      block
        .split('\n')
        .map((l) => l.split('='))
        .filter((kv) => kv.length >= 2)
        .map(([k, ...v]) => [k, v.join('=')]),
    );
    const project = /^din-server-(.+)\.service$/.exec(fields.Id ?? '')?.[1];
    if (project) states.set(project, { active: fields.ActiveState ?? 'inactive', enabled: fields.UnitFileState === 'enabled' });
  }
  return states;
}

/** What went wrong bringing it up, from its unit's journal. */
async function unitError(project: string): Promise<string> {
  const journalctl = tools().journalctl;
  if (!journalctl) return 'It couldn’t be brought up.';
  const { stdout } = await run(journalctl, ['--user', '-u', unitName(project), '-n', '12', '-o', 'cat', '--no-pager']).catch(() => ({ stdout: '' }));
  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(Starting|Stopping|Stopped|Started|din-server-.*: (Main process|Failed with|Consumed))|^Failed to start|^(Container|Network|Volume|Image) \S+ (Creat|Start|Stop|Remov|Pull|Wait|Download|Extract)/.test(l));
  // What docker-compose said went wrong, without its progress.
  const errors = lines.filter((l) => /error|denied|not found|failed|invalid|no such/i.test(l));
  const said = (errors.length ? errors : lines).slice(-3).map((l) => l.replace(/^Error response from daemon:\s*/, ''));
  return [...new Set(said)].join('\n') || 'It couldn’t be brought up.';
}

async function unitOf(id: string): Promise<{ project: string; unit: UnitState | undefined }> {
  const project = projectOf(id, (await resolve(id)).project);
  return { project, unit: (await unitStates([project])).get(project) };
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
    const ports: ContainerPort[] = (Array.isArray(c.Ports) ? (c.Ports as Json[]) : []).flatMap((p) => {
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

// ---------------------------------------------------------------------------
// The list
// ---------------------------------------------------------------------------

async function serverIds(): Promise<string[]> {
  const entries = await fsp.readdir(SERVERS_DIR, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && !nameProblem(e.name) && composeFile(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

const busy = new Map<string, 'updating' | 'removing' | 'renaming'>();
/** What went wrong with the last thing Din did to a server outside its unit (an update). */
const lastErrors = new Map<string, string>();

async function infoFor(id: string, project: Json | null, configError: string | null, unit: UnitState | undefined, list: ServerContainer[], clash: string | null): Promise<ServerInfo> {
  const found = risks(id, project);
  const name = projectOf(id, project);
  const { state, containersStopped } = stateOf(unit, list);
  let error: string | null = configError ?? (clash ? `“${clash}” has the same compose project name (${name}): rename one, or give one a name: in its compose file.` : null) ?? lastErrors.get(id) ?? null;
  if (!error && state === 'failed') error = containersStopped ? 'Its containers stopped.' : await unitError(name);
  const network = kept(id).network === 'lan' ? 'lan' : 'local';
  return {
    id,
    dir: serverDir(id),
    project: name,
    state,
    busy: busy.get(id) ?? null,
    containers: list,
    services: services(project).map(([s]) => s),
    ports: await publishedPorts(project, list, network),
    network,
    autostart: unit?.enabled ?? false,
    risks: found,
    approved: isApproved(id, found),
    error,
  };
}

async function list(): Promise<ServerInfo[]> {
  const ids = await serverIds();
  await Promise.all(ids.map((id) => migrate(id)));
  const read = await Promise.all(ids.map(async (id) => ({ id, ...(await resolve(id)) })));
  const projects = read.map((r) => projectOf(r.id, r.project));
  const [units, byProject] = await Promise.all([unitStates([...new Set(projects)]), containers()]);
  return Promise.all(
    read.map((r, i) => {
      const clash = read.find((other, j) => j < i && projects[j] === projects[i])?.id ?? null;
      return infoFor(r.id, r.project, r.error, units.get(projects[i]), clash ? [] : (byProject.get(projects[i]) ?? []), clash);
    }),
  );
}

async function info(id: string): Promise<ServerInfo> {
  const found = (await list()).find((s) => s.id === id);
  if (!found) throw new Error(`There’s no server called “${id}”.`);
  return found;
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

async function assertRunnable(id: string): Promise<void> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  const name = projectOf(id, project);
  const clash = (await serverIds()).find((other) => other !== id && projectOf(other, resolved.get(other)?.project ?? null) === name);
  if (clash) throw new Error(`“${clash}” has the same compose project name (${name}): rename one, or give one a name: in its compose file.`);
  const found = risks(id, project);
  if (!isApproved(id, found)) throw new Error(`It needs your approval first: ${found.join('; ')}.`);
}

async function start(id: string, autostart?: boolean): Promise<ServerInfo> {
  const t = await ready();
  await assertRunnable(id);
  lastErrors.delete(id);
  const name = await writeUnit(id, t, autostart);
  await syncFirewall(id);
  // Without waiting: pulling images can take a while, and the list shows it starting.
  await systemctl('start', '--no-block', unitName(name));
  changed();
  return info(id);
}

async function stop(id: string): Promise<ServerInfo> {
  const t = await ready();
  lastErrors.delete(id);
  const { project, unit } = await unitOf(id);
  await systemctl('stop', '--no-block', unitName(project)).catch(() => {});
  // A failed unit stays failed after stopping; this server is stopped.
  await systemctl('reset-failed', unitName(project)).catch(() => {});
  // Containers brought up some other way (docker compose up by hand) stop too.
  if (unit?.active !== 'active' && unit?.active !== 'deactivating') {
    void composeArgs(id)
      .then((args) => run(t.compose, [...args, 'stop'], { cwd: serverDir(id), env: composeEnv(), timeout: 5 * 60_000 }))
      .catch(() => {})
      .finally(changed);
  }
  changed();
  return info(id);
}

async function restart(id: string): Promise<ServerInfo> {
  const t = await ready();
  await assertRunnable(id);
  lastErrors.delete(id);
  const name = await writeUnit(id, t);
  await syncFirewall(id);
  await systemctl('restart', '--no-block', unitName(name));
  changed();
  return info(id);
}

/** Bring a running server up again with what changed (its ports, its compose file), recreating only that. */
async function reapply(id: string): Promise<void> {
  const { unit } = await unitOf(id);
  await writeOverride(id);
  if (unit?.active !== 'active') return;
  const t = await ready();
  await writeUnit(id, t);
  await run(t.compose, [...(await composeArgs(id)), 'up', '-d', '--remove-orphans'], { cwd: serverDir(id), env: composeEnv(), timeout: LONG_MS });
}

async function update(id: string): Promise<ServerInfo> {
  const t = await ready();
  await assertRunnable(id);
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  busy.set(id, 'updating');
  lastErrors.delete(id);
  changed();
  void (async () => {
    try {
      await writeUnit(id, t);
      const { project } = await resolve(id);
      const args = await composeArgs(id);
      const env = { cwd: serverDir(id), env: composeEnv(), timeout: LONG_MS };
      await run(t.compose, [...args, 'pull', '--ignore-buildable'], env);
      if (services(project).some(([, s]) => s.build)) await run(t.compose, [...args, 'build', '--pull'], env);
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

/**
 * Rename a server: its folder. Its compose project is named after the folder
 * unless compose.yaml names it, so its containers are taken down under the
 * old name and brought up under the new; named volumes would be left behind
 * under the old one, so a server with them keeps its project's name by
 * saying so in compose.yaml first.
 */
async function rename(id: string, to: string): Promise<string> {
  if (to === id) return id;
  if (fs.existsSync(serverDir(to)) && to.toLowerCase() !== id.toLowerCase()) throw new Error(`There’s already a server called “${to}”.`);
  const t = await ready();
  const { project: model } = await resolve(id);
  const before = projectOf(id, model);
  const explicit = typeof model?.name === 'string' && model.name !== projectNameOf(id);
  const after = explicit ? before : projectNameOf(to);
  const volumes = Object.values((model?.volumes as Record<string, Json> | undefined) ?? {}).filter((v) => v?.external !== true);
  if (after !== before && volumes.length) {
    throw new Error(`Its volumes are named after its compose project (${before}). Add “name: ${before}” at the top of its compose file to keep them, then rename it.`);
  }
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  busy.set(id, 'renaming');
  changed();
  try {
    const { unit } = await unitOf(id);
    const wasUp = unit?.active === 'active' || unit?.active === 'activating';
    const wasEnabled = unit?.enabled ?? false;
    const unitFile = path.join(UNIT_DIR, unitName(before));
    if (after !== before) {
      await systemctl('disable', '--now', unitName(before)).catch(() => {});
      await systemctl('reset-failed', unitName(before)).catch(() => {});
      await run(t.compose, [...(await composeArgs(id)), 'down', '--remove-orphans'], { cwd: serverDir(id), env: composeEnv(), timeout: 10 * 60_000 }).catch(() => {});
      await fsp.rm(overridePath(before), { force: true });
    } else {
      await systemctl('disable', unitName(before)).catch(() => {});
    }
    if (fs.existsSync(unitFile)) {
      await fsp.rm(unitFile, { force: true });
      await systemctl('daemon-reload').catch(() => {});
    }
    // Through a name of its own, so a change of case renames on any filesystem.
    const step = path.join(SERVERS_DIR, `.renaming-${process.pid}-${Date.now()}`);
    await fsp.rename(serverDir(id), step);
    await fsp.rename(step, serverDir(to));
    const all = readKept();
    if (all[id]) {
      all[to] = all[id];
      delete all[id];
      await writeKept(all);
    }
    resolved.delete(id);
    lastErrors.delete(id);
    await syncFirewall(to, true);
    await keep(to, { opened: [] });
    if (wasEnabled || wasUp) {
      const name = await writeUnit(to, t, wasEnabled);
      await syncFirewall(to);
      if (wasUp) await systemctl('start', '--no-block', unitName(name));
    }
    return to;
  } finally {
    busy.delete(id);
    changed();
  }
}

async function configure(id: string, raw: unknown): Promise<ServerInfo> {
  if (!raw || typeof raw !== 'object') throw new Error('Nothing to change');
  const patch = raw as Json;
  if ('network' in patch && patch.network !== 'local' && patch.network !== 'lan') throw new Error('The network is local or lan.');
  if ('autostart' in patch && typeof patch.autostart !== 'boolean') throw new Error('Starting with the computer is on or off.');
  let current = id;
  if ('name' in patch) current = await rename(id, cleanName(patch.name));
  if ('network' in patch && patch.network !== (kept(current).network ?? 'local')) {
    await keep(current, { network: patch.network as ServerNetwork });
    await reapply(current);
    await syncFirewall(current);
  }
  if ('autostart' in patch) {
    const t = await ready();
    await writeUnit(current, t, patch.autostart === true);
  }
  changed();
  return info(current);
}

async function approve(id: string): Promise<ServerInfo> {
  const { project, error } = await resolve(id);
  if (error) throw new Error(error);
  const found = risks(id, project);
  await keep(id, { approved: found.length ? risksHash(found) : undefined });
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
    const { unit } = await unitOf(id);
    if (unit && unit.active !== 'inactive' && unit.active !== 'failed' && projectOf(id, check.project) !== projectOf(id, (await resolve(id)).project)) {
      throw new Error('That changes its compose project’s name: stop it first.');
    }
    await fsp.rename(candidate, file);
  } finally {
    await fsp.rm(candidate, { force: true });
  }
  resolved.delete(id);
  const { project } = await resolve(id);
  if (isApproved(id, risks(id, project))) {
    await reapply(id);
    await syncFirewall(id);
  }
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
  await ensureBase(t);
  const args = [...(await composeArgs(id)), 'logs', '--no-color', '--tail', String(tail)];
  if (options.service !== undefined) {
    const { project } = await resolve(id);
    if (typeof options.service !== 'string' || !services(project).some(([name]) => name === options.service)) throw new Error('It has no such service.');
    args.push(options.service);
  }
  const { stdout, stderr } = await run(t.compose, args, { cwd: serverDir(id), env: composeEnv(), timeout: QUICK_MS });
  const out = stdout || stderr;
  // What went wrong starting it, which its containers' logs don't have.
  const { project, unit } = await unitOf(id);
  if (unit?.active === 'failed' || unit?.active === 'activating') {
    const journalctl = t.journalctl;
    if (journalctl) {
      const { stdout: journal } = await run(journalctl, ['--user', '-u', unitName(project), '-n', String(Math.min(tail, 200)), '-o', 'short-iso', '--no-pager']).catch(() => ({ stdout: '' }));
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
  const project = projectOf(id, (await resolve(id)).project);
  const list = ((await containers()).get(project) ?? []).filter((c) => c.state === 'running');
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
    const { project: model } = await resolve(id);
    const project = projectOf(id, model);
    const unit = path.join(UNIT_DIR, unitName(project));
    await systemctl('disable', '--now', unitName(project)).catch(() => {});
    await systemctl('reset-failed', unitName(project)).catch(() => {});
    if (fs.existsSync(unit)) {
      await fsp.rm(unit, { force: true });
      await systemctl('daemon-reload').catch(() => {});
    }
    if (model) {
      await ensureBase(t);
      await run(t.compose, [...(await composeArgs(id)), 'down', '--volumes', '--remove-orphans', '--rmi', 'local'], { cwd: serverDir(id), env: composeEnv(), timeout: 10 * 60_000 }).catch(() => {});
    }
    await syncFirewall(id, true);
    await fsp.rm(overridePath(project), { force: true });
    await trash(serverDir(id));
    await keep(id, null);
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

async function imageCompose(raw: Json): Promise<string> {
  if (typeof raw.image !== 'string' || !IMAGE.test(raw.image)) throw new Error('That isn’t an image name, like docker.io/library/nginx or ghcr.io/owner/app:latest.');
  const lines = ['services:', '  app:', `    image: ${JSON.stringify(raw.image)}`, '    restart: unless-stopped'];
  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || (raw.port as number) < 1 || (raw.port as number) > 65535) throw new Error('A port is a number from 1 to 65535.');
    lines.push('    ports:', `      - ${JSON.stringify(`${await pickPort()}:${raw.port as number}`)}`);
  }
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

async function create(raw: unknown): Promise<ServerInfo> {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid server');
  const input = raw as Json;
  await ready();
  const id = cleanName(input.name);
  if (fs.existsSync(serverDir(id))) throw new Error(`There’s already a server called “${id}”.`);
  const clash = (await serverIds()).find((other) => projectNameOf(other) === projectNameOf(id));
  if (clash) throw new Error(`“${clash}” would have the same compose project name (${projectNameOf(id)}): choose another name.`);
  let compose: string;
  if (typeof input.compose === 'string') {
    if (!input.compose.trim()) throw new Error('A compose file can’t be empty.');
    if (input.compose.length > MAX_COMPOSE) throw new Error('That compose file is too big.');
    compose = input.compose.endsWith('\n') ? input.compose : `${input.compose}\n`;
  } else {
    compose = await imageCompose(input);
  }

  await fsp.mkdir(SERVERS_DIR, { recursive: true });
  const dir = serverDir(id);
  await fsp.mkdir(dir);
  try {
    await fsp.mkdir(path.join(dir, 'data'));
    await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
    const { error } = await resolve(id);
    if (error) throw new Error(error);
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true });
    resolved.delete(id);
    throw error;
  }
  const { project } = await resolve(id);
  if (isApproved(id, risks(id, project))) return start(id, input.autostart !== false);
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

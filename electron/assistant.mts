// The assistant bridge (window.dinos.assistant, for the Assistant app, its menu-bar
// item, the Super+A prompt and Settings → Assistant): Din's connection to
// OpenCode, the coding agent, running as the user's background server.
//
// OpenCode v2 keeps one server per user (`opencode serve --service`) that
// every client shares: the TUI in a Terminal, `opencode run`, and Din. The
// first client to need it starts it, and it writes where it listens and a
// generated password to ~/.local/state/opencode/service.json. Din starts it
// at login while the assistant is on (the shell says so, from its config),
// so the agent is there to be asked from anywhere; a Terminal's `opencode`
// then finds it running and attaches.
//
// OpenCode itself is the user's install in ~/.opencode, which updates
// itself, rather than a copy pinned into DinOS: it moves faster than DinOS
// releases. DinOS's disk image comes with it there (os/flake.nix); where
// it's missing, turning the assistant on runs OpenCode's v2 installer.
// DIN_OPENCODE names another binary. As OpenCode's TUI does, Din asks
// OpenCode's update service now and then whether there's a newer release,
// and says so; updating runs `opencode upgrade` and restarts the server on
// the new binary. Claude Code, for the Claude provider, is simply kept up
// to date, since updating it stops nothing (checkClaude).
//
// DinOS gives every session its plugins from /etc/opencode/plugins (Din's
// `preview`, `ask_secret`, secrets and the CPU share; os/configuration.nix).
// A system update points that at a new copy, and a server that saw it change
// may stop loading them for good: from then on, every folder it opens gets
// its sessions without them (OpenCode 2.4.5). So while connected, Din asks
// the server now and then which plugins it has, and where any of the
// system's is missing, restarts it once nothing is running; once for each
// copy of the plugins, so one that never loads doesn't restart it again.
//
// The server's API is HTTP with Basic auth, and that password is as good as
// a shell as this user: the agent runs commands. It stays in this process.
// The shell sends requests here (paths under /api/ only) and gets the
// answers back; this side adds the credentials. That's no more than the
// shell already holds - window.dinos.pty is a shell - and nothing reaches the
// <webview>s, which have no preload for it. One event stream (/api/event)
// is held open here and passed to the shell, slimmed to what it acts on,
// reopened when the server restarts.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, ipcMain } from 'electron';
import { sessionBusAddress } from './native-display.mts';
import { revokeSudoGrant } from './askpass.mts';
import { registerAssistantServer } from './assistant-process.mts';
import { revokeSignerSession } from './nostrd-approval.mts';
import { assistantGit } from './assistant-git.mts';
import { changeSkills, skillProject, skillSettings } from './assistant-skills.mts';
import {
  cancelClaudeLogin,
  claudeStatus,
  claudeUsage,
  findClaude,
  installClaude,
  sendClaudeLoginCode,
  startClaudeLogin,
  updateClaude,
} from './claude-code.mts';

const INSTALL_DIR = path.join(os.homedir(), '.opencode/bin');
const STATE_DIR = path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'opencode');
const SERVICE_FILE = path.join(STATE_DIR, 'service.json');
const MODEL_FILE = path.join(STATE_DIR, 'model.json');
const INSTALLER_URL = 'https://opencode.ai/v2/install';
/** What the TUI asks: the newest release on its channel. */
const UPDATE_URL = 'https://opencode.ai/update/api/latest/cli/npm';

const COMMAND_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const UPDATE_CHECK_MS = 6 * 60 * 60_000;
/** DinOS's plugins for every session (os/configuration.nix). */
const SYSTEM_PLUGINS_DIR = '/etc/opencode/plugins';
const PLUGIN_CHECK_MS = 5 * 60_000;
/** OpenCode's Claude provider (src/lib/claudeProvider.ts), and how it connects. */
const CLAUDE_PROVIDER = 'claude-agent';
const CLAUDE_METHOD = 'claude-login';
const REQUEST_TIMEOUT_MS = 60_000;
const RECONNECT_MS = 3_000;
const MAX_RECONNECT_MS = 60_000;
/** Request bodies the shell may send: prompts with pasted pictures fit. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const API_PATH = /^\/api\/[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/;

/** Events whose data the shell reads; for the rest the session is enough. */
const DATA_EVENTS = /^(permission|form)\.|^session\.(created|deleted|updated|renamed|moved|archived|unarchived|execution\.|step\.failed)/;

export interface AssistantStatus {
  /** The shell wants it on. */
  enabled: boolean;
  /** Where OpenCode is, or null where it isn't installed. */
  binary: string | null;
  /** Its version ("2.1.3"), when known. */
  version: string | null;
  /** The server answers. */
  running: boolean;
  /** The event stream is open. */
  connected: boolean;
  /** The installer is running. */
  installing: boolean;
  /** A newer release than the one installed ("2.2.6"), or null. */
  update: string | null;
  /** `opencode upgrade` is running, or the server restarting after it. */
  updating: boolean;
  /** The last thing that went wrong, for Settings to say. */
  error: string | null;
}

interface Service {
  url: string;
  password: string;
}

type Reply = { ok: true; status: number; data: unknown } | { ok: false; status: number; message: string };

let status: AssistantStatus = {
  enabled: false,
  binary: null,
  version: null,
  running: false,
  connected: false,
  installing: false,
  update: null,
  updating: false,
  error: null,
};
let emitStatus: (status: AssistantStatus) => void = () => {};
let emitEvent: (event: unknown) => void = () => {};
let service: Service | null = null;
// Which processes are the Assistant's: the ones under the server Din talks
// to, or would (assistant-process.mts).
registerAssistantServer(() => (service ?? readService())?.url ?? null);
let starting: Promise<Service> | null = null;
let installing: Promise<void> | null = null;
/** Installing on its own is tried once; after a failure, Settings' button. */
let autoInstallTried = false;
let updating: Promise<void> | null = null;
let lastUpdateCheck = 0;
let updateTimer: ReturnType<typeof setInterval> | null = null;
let stream: AbortController | null = null;
let pluginTimer: ReturnType<typeof setInterval> | null = null;
let checkingPlugins = false;
/** The copy of the system's plugins the server was last restarted to load. */
let pluginsRestartedFor: string | null = null;
let checkingClaude = false;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function update(patch: Partial<AssistantStatus>): void {
  const next = { ...status, ...patch };
  if (Object.keys(next).every((key) => next[key as keyof AssistantStatus] === status[key as keyof AssistantStatus])) return;
  status = next;
  emitStatus(status);
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** OpenCode's binary: DIN_OPENCODE, else the user's install, else one on PATH. */
function findBinary(): string | null {
  const named = process.env.DIN_OPENCODE;
  if (named) return isExecutable(named) ? named : null;
  const installed = path.join(INSTALL_DIR, 'opencode');
  if (isExecutable(installed)) return installed;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, 'opencode');
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * What OpenCode and the agent's commands run with: Din's own environment,
 * minus the displays. Under din-shell, a window opened on Din's display takes
 * its place, fullscreen; the server outlives the embedded display apps get,
 * so it gets neither. A program of the agent's that opens windows is run
 * with `din screen run`, which says each time whether on the Assistant's own
 * screen or the user's (agent-screen.mts). Chromium's own edits come out too (see
 * native-display.mts's launchEnvironment), and the session bus goes back.
 *
 * DISPLAY names an X display that isn't there instead, though: with no
 * terminal, sudo only turns to its askpass helper - which asks for the
 * password in the conversation (electron/askpass.mts) - when it's set, and X
 * clients just fail to connect, as they would without it. An environment
 * variable reaches every command the agent runs, through the shells that
 * rebuild PATH.
 */
async function serverEnvironment(): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    'WAYLAND_DISPLAY',
    'DISPLAY',
    'XAUTHORITY',
    'GDK_BACKEND',
    'NO_AT_BRIDGE',
    'CHROME_DESKTOP',
    'ELECTRON_RUN_AS_NODE',
    'NODE_OPTIONS',
  ]) {
    delete env[name];
  }
  const bus = await sessionBusAddress().catch(() => undefined);
  if (bus) env.DBUS_SESSION_BUS_ADDRESS = bus;
  else delete env.DBUS_SESSION_BUS_ADDRESS;
  env.DISPLAY = ':din-none';
  env.PATH = [INSTALL_DIR, env.PATH].filter(Boolean).join(path.delimiter);
  // OpenCode's Claude provider looks for `claude` on PATH, and Claude Code's
  // own install (claude-code.mts) is in ~/.local/bin, which may not be on it.
  const claude = findClaude();
  if (claude) env.OPENCODE_CLAUDE_PATH = claude;
  return env;
}

function run(file: string, args: string[], timeout = COMMAND_TIMEOUT_MS): Promise<string> {
  return serverEnvironment().then(
    (env) =>
      new Promise((resolve, reject) => {
        execFile(file, args, { env, timeout, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) reject(new Error(stderr.trim().split('\n').pop() || error.message));
          else resolve(stdout);
        });
      }),
  );
}

async function readVersion(binary: string): Promise<string | null> {
  try {
    const out = await run(binary, ['--version'], 10_000);
    return /(\d+\.\d+\.\d+[\w.-]*)/.exec(out)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Only v2 has the server and API this speaks. */
function isSupported(version: string | null): boolean {
  return version !== null && Number(version.split('.')[0]) >= 2;
}

async function locate(): Promise<string | null> {
  const binary = findBinary();
  const version = binary ? await readVersion(binary) : null;
  update({ binary: binary && isSupported(version) ? binary : null, version });
  if (status.update && (!version || !isNewer(status.update, version))) update({ update: null });
  return status.binary;
}

/** A version's numbers, and whether it's a prerelease. */
function parseVersion(version: string): { core: number[]; pre: boolean } | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?/.exec(version.trim());
  return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: Boolean(match[4]) } : null;
}

function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i];
  }
  return b.pre && !a.pre;
}

/**
 * Ask OpenCode's update service for its newest release, at most hourly
 * unless `force`d. OPENCODE_DISABLE_AUTOUPDATE turns it off, as for the TUI.
 */
async function checkForUpdate(force = false): Promise<string | null> {
  if (process.env.OPENCODE_DISABLE_AUTOUPDATE) return null;
  if (!force && Date.now() - lastUpdateCheck < 60 * 60_000) return status.update;
  const current = status.version;
  if (!status.binary || !current) return null;
  lastUpdateCheck = Date.now();
  const response = await fetch(`${UPDATE_URL}?current=${encodeURIComponent(current)}`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`OpenCode’s update service answered ${response.status}`);
  const { version } = (await response.json()) as { version?: unknown };
  if (typeof version !== 'string' || !parseVersion(version)) throw new Error('OpenCode’s update service didn’t say which version is newest');
  update({ update: isNewer(version, current) ? version.replace(/^v/, '') : null });
  return status.update;
}

/**
 * Update OpenCode to its newest release with its own `opencode upgrade`,
 * then restart the server on it. That stops whatever the agent is doing,
 * in Din and in Terminals; its conversations stay.
 */
function upgrade(): Promise<void> {
  updating ??= (async () => {
    update({ updating: true, error: null });
    try {
      const binary = status.binary ?? (await locate());
      if (!binary) throw new Error('OpenCode isn’t installed');
      const target = status.update ?? (await checkForUpdate(true));
      await run(binary, target ? ['upgrade', target] : ['upgrade'], INSTALL_TIMEOUT_MS);
      const after = await locate();
      if (!after) throw new Error('OpenCode was updated but can’t be found');
      if (target && status.version && isNewer(target, status.version)) throw new Error(`OpenCode is still ${status.version}`);
      update({ update: null });
      if (status.running || readService()) {
        service = null;
        update({ running: false });
        await run(after, ['service', 'restart']);
        await ensureService();
      }
    } finally {
      update({ updating: false });
      updating = null;
    }
  })();
  return updating;
}

/** Run OpenCode's v2 installer into ~/.opencode/bin. */
function install(): Promise<void> {
  installing ??= (async () => {
    update({ installing: true, error: null });
    try {
      const env = await serverEnvironment();
      await new Promise<void>((resolve, reject) => {
        // The installer edits shell profiles to put itself on PATH unless
        // asked not to; DinOS's own profile has it there already.
        const child = spawn('bash', ['-c', `curl -fsSL ${INSTALLER_URL} | bash -s -- --no-modify-path`], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let tail = '';
        const keep = (chunk: Buffer) => {
          tail = (tail + chunk.toString()).slice(-2000);
        };
        child.stdout.on('data', keep);
        child.stderr.on('data', keep);
        const timer = setTimeout(() => child.kill('SIGTERM'), INSTALL_TIMEOUT_MS);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          // eslint-disable-next-line no-control-regex
          else reject(new Error(tail.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop() || `The installer failed (${code})`));
        });
      });
      if (!(await locate())) throw new Error('OpenCode was installed but can’t be found');
    } finally {
      update({ installing: false });
      installing = null;
    }
  })();
  return installing;
}

function readService(): Service | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(SERVICE_FILE, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { url, password } = parsed as Record<string, unknown>;
    if (typeof url !== 'string' || typeof password !== 'string') return null;
    // Only ever a server on this machine.
    const host = new URL(url).hostname;
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]') return null;
    return { url: url.replace(/\/$/, ''), password };
  } catch {
    return null;
  }
}

function authHeader(s: Service): string {
  return `Basic ${Buffer.from(`opencode:${s.password}`).toString('base64')}`;
}

async function answers(s: Service): Promise<boolean> {
  try {
    const response = await fetch(`${s.url}/api/info`, {
      headers: { authorization: authHeader(s) },
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * The running server: the one service.json names if it answers, else one
 * started now. Installs OpenCode first where it's missing.
 */
function ensureService(): Promise<Service> {
  starting ??= (async () => {
    try {
      const known = readService();
      if (known && (await answers(known))) {
        service = known;
        update({ running: true });
        if (!status.version) void locate();
        return known;
      }
      service = null;
      update({ running: false });
      let binary = status.binary ?? (await locate());
      if (!binary && !autoInstallTried) {
        autoInstallTried = true;
        await install();
        binary = status.binary;
      }
      if (!binary) throw new Error('OpenCode isn’t installed');
      await run(binary, ['service', 'start']);
      const started = readService();
      if (!started || !(await answers(started))) throw new Error('OpenCode’s server didn’t start');
      service = started;
      update({ running: true, error: null });
      return started;
    } catch (error) {
      update({ running: false, error: messageOf(error) });
      throw error;
    } finally {
      starting = null;
    }
  })();
  return starting;
}

async function send(s: Service, method: string, apiPath: string, body: string | undefined): Promise<Reply> {
  const response = await fetch(`${s.url}${apiPath}`, {
    method,
    headers: {
      authorization: authHeader(s),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (response.ok) return { ok: true, status: response.status, data };
  const message =
    typeof data === 'object' && data !== null && typeof (data as { message?: unknown }).message === 'string'
      ? (data as { message: string }).message
      : `OpenCode answered ${response.status}`;
  return { ok: false, status: response.status, message };
}

async function request(method: string, apiPath: string, body: string | undefined): Promise<Reply> {
  let s: Service;
  try {
    s = service ?? (await ensureService());
  } catch (error) {
    return { ok: false, status: 0, message: messageOf(error) };
  }
  try {
    return await send(s, method, apiPath, body);
  } catch {
    // The server restarted (a new port and password) or went away: once more,
    // with whatever is running now.
    service = null;
    try {
      return await send(await ensureService(), method, apiPath, body);
    } catch (error) {
      return { ok: false, status: 0, message: messageOf(error) };
    }
  }
}

/** Ask OpenCode's API for main itself (phone-agent.mts), starting it if need be. */
export function askOpenCode(method: 'GET' | 'POST', apiPath: string, body?: unknown): Promise<Reply> {
  return request(method, apiPath, body === undefined ? undefined : JSON.stringify(body));
}

/** The parts of an event the shell acts on. */
function slim(event: Record<string, unknown>): unknown {
  const type = typeof event.type === 'string' ? event.type : '';
  const data = typeof event.data === 'object' && event.data !== null ? (event.data as Record<string, unknown>) : {};
  const sessionID = sessionOf(data);
  return DATA_EVENTS.test(type) ? { type, sessionID, data } : { type, sessionID };
}

/**
 * The session an event is about. Most say so at the top; some carry the
 * thing they announce whole and the session is in that (form.created has
 * it in data.form).
 */
function sessionOf(data: Record<string, unknown>): string | undefined {
  if (typeof data.sessionID === 'string') return data.sessionID;
  for (const value of Object.values(data)) {
    if (typeof value === 'object' && value !== null && typeof (value as { sessionID?: unknown }).sessionID === 'string') {
      return (value as { sessionID: string }).sessionID;
    }
  }
  return undefined;
}

/** Hold the event stream open while the assistant is on. */
async function watch(controller: AbortController): Promise<void> {
  let delay = RECONNECT_MS;
  while (!controller.signal.aborted) {
    try {
      const s = await ensureService();
      const response = await fetch(`${s.url}/api/event`, {
        headers: { authorization: authHeader(s), accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) throw new Error(`OpenCode answered ${response.status}`);
      delay = RECONNECT_MS;
      update({ connected: true, running: true });
      emitEvent({ type: 'din.connected' });
      void checkPlugins();
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk as Uint8Array, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          if (!data) continue;
          try {
            const event = slim(JSON.parse(data) as Record<string, unknown>) as { type: string; sessionID?: string };
            if (event.type === 'session.deleted' && event.sessionID) {
              revokeSudoGrant(event.sessionID);
              revokeSignerSession(event.sessionID);
            }
            emitEvent(event);
          } catch {
            // Not JSON: nothing to pass on.
          }
        }
      }
    } catch {
      // Gone, or never there; try again below.
    }
    if (status.connected) {
      update({ connected: false });
      emitEvent({ type: 'din.disconnected' });
    }
    service = null;
    if (controller.signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    // A server that keeps failing to start is asked less and less often.
    delay = Math.min(delay * 2, MAX_RECONNECT_MS);
  }
}

/** The system's plugins (their folders' names) and the copy they're in, or null off DinOS. */
function systemPlugins(): { names: string[]; copy: string } | null {
  try {
    const names = fs
      .readdirSync(SYSTEM_PLUGINS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name);
    return names.length ? { names, copy: fs.realpathSync(SYSTEM_PLUGINS_DIR) } : null;
  } catch {
    return null;
  }
}

/** Whether the server's plugins include one from the system's folder `name`. */
function hasPlugin(list: unknown, name: string): boolean {
  if (!Array.isArray(list)) return false;
  // Its id is the folder (/etc/opencode/plugins/din), its path the file in
  // whichever copy it was loaded from (/nix/store/…-plugins/din/index.ts).
  const here = new RegExp(`[/-]plugins/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|$)`);
  return list.some((plugin) => {
    if (typeof plugin !== 'object' || plugin === null) return false;
    const { id, source } = plugin as { id?: unknown; source?: { path?: unknown } };
    return [id, source?.path].some((value) => typeof value === 'string' && here.test(value));
  });
}

/**
 * Restart the server when it's lost the system's plugins, once nothing is
 * running in it (see the top of this file).
 */
async function checkPlugins(): Promise<void> {
  if (checkingPlugins || updating || !service) return;
  const system = systemPlugins();
  if (!system || pluginsRestartedFor === system.copy) return;
  checkingPlugins = true;
  try {
    const plugins = await request('GET', '/api/plugin', undefined);
    if (!plugins.ok) return;
    const { data } = plugins.data as { data?: unknown };
    const missing = system.names.filter((name) => !hasPlugin(data, name));
    if (missing.length === 0) return;
    const active = await request('GET', '/api/session/active', undefined);
    if (!active.ok) return;
    const running = (active.data as { data?: unknown }).data;
    if (typeof running !== 'object' || running === null || Object.keys(running).length > 0) return;
    const binary = status.binary ?? (await locate());
    if (!binary) return;
    pluginsRestartedFor = system.copy;
    console.warn(`[assistant] OpenCode's server is missing ${missing.join(', ')} from ${SYSTEM_PLUGINS_DIR}; restarting it`);
    service = null;
    update({ running: false });
    await run(binary, ['service', 'restart']);
    await ensureService();
  } catch (error) {
    console.warn('[assistant] checking OpenCode’s plugins:', messageOf(error));
  } finally {
    checkingPlugins = false;
  }
}

/** The Claude Code version OpenCode was last had ask for its models (refreshClaudeModels). */
function claudeModelsFile(): string {
  return path.join(app.getPath('userData'), 'claude-models.json');
}

function claudeModelsVersion(): string | null {
  try {
    const { version } = JSON.parse(fs.readFileSync(claudeModelsFile(), 'utf8')) as { version?: unknown };
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** The Claude provider's credentials, id and label, or null where OpenCode didn't say. */
async function claudeCredentials(): Promise<{ id: string; label: string | undefined }[] | null> {
  const reply = await request('GET', `/api/integration/${CLAUDE_PROVIDER}`, undefined);
  if (!reply.ok) return null;
  const connections = (reply.data as { data?: { connections?: unknown } }).data?.connections;
  if (!Array.isArray(connections)) return null;
  return connections.flatMap((c) => {
    if (typeof c !== 'object' || c === null) return [];
    const { type, id, label } = c as { type?: unknown; id?: unknown; label?: unknown };
    return type === 'credential' && typeof id === 'string' ? [{ id, label: typeof label === 'string' ? label : undefined }] : [];
  });
}

/**
 * Keep Claude Code up to date (claude-code.mts' updateClaude), and once its
 * version has changed, by Din's update or its own, have OpenCode ask it
 * for its models again: OpenCode asks only when the provider's connection
 * changes, so a new model (Opus 5.6 under Claude Code 2.1.357) didn't show
 * until Claude was connected again. It's connected again here the gentle
 * way: a new connection first, then the old one removed and its name given
 * to the new, so the provider is never without one, nor a conversation on
 * it interrupted.
 */
async function checkClaude(): Promise<void> {
  if (checkingClaude) return;
  checkingClaude = true;
  try {
    const version = await updateClaude(await serverEnvironment());
    if (!version || version === claudeModelsVersion()) return;
    const before = await claudeCredentials();
    if (before === null) return;
    if (before.length > 0) {
      const connected = await request('POST', `/api/integration/${CLAUDE_PROVIDER}/connect/external`, JSON.stringify({ methodID: CLAUDE_METHOD }));
      if (!connected.ok) throw new Error(connected.message);
      const after = (await claudeCredentials()) ?? [];
      const added = after.find((c) => !before.some((old) => old.id === c.id));
      if (!added) throw new Error('OpenCode didn’t make a new connection to Claude Code');
      for (const old of before) await request('DELETE', `/api/credential/${encodeURIComponent(old.id)}`, undefined);
      const label = before[0].label;
      if (label && label !== added.label) {
        await request('PATCH', `/api/credential/${encodeURIComponent(added.id)}`, JSON.stringify({ label }));
      }
      console.log(`[assistant] Claude Code is ${version}; OpenCode asked it for its models again`);
    }
    // Not connected: OpenCode asks for them when it's connected.
    fs.writeFileSync(claudeModelsFile(), JSON.stringify({ version }));
  } catch (error) {
    console.warn('[assistant] keeping Claude Code up to date:', messageOf(error));
  } finally {
    checkingClaude = false;
  }
}

function setEnabled(enabled: boolean): void {
  update({ enabled });
  if (enabled && !stream) {
    stream = new AbortController();
    void watch(stream);
  } else if (!enabled && stream) {
    stream.abort();
    stream = null;
    update({ connected: false });
  }
  if (enabled && !updateTimer) {
    const check = () => {
      void (status.binary ? Promise.resolve(status.binary) : locate()).then(() => checkForUpdate()).catch(() => {});
      void checkClaude();
    };
    check();
    updateTimer = setInterval(check, UPDATE_CHECK_MS);
  } else if (!enabled && updateTimer) {
    clearInterval(updateTimer);
    updateTimer = null;
  }
  if (enabled && !pluginTimer) {
    pluginTimer = setInterval(() => void checkPlugins(), PLUGIN_CHECK_MS);
  } else if (!enabled && pluginTimer) {
    clearInterval(pluginTimer);
    pluginTimer = null;
  }
}

/** The models the TUI used last, newest first, so Din starts on the same one. */
function recentModels(): { providerID: string; modelID: string }[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8')) as { recent?: unknown };
    if (!Array.isArray(parsed.recent)) return [];
    return parsed.recent
      .filter(
        (m): m is { providerID: string; modelID: string } =>
          typeof m === 'object' && m !== null && typeof m.providerID === 'string' && typeof m.modelID === 'string',
      )
      .slice(0, 10)
      .map(({ providerID, modelID }) => ({ providerID, modelID }));
  } catch {
    return [];
  }
}

export function registerAssistantHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  const { assertShellSender, sendToShell } = options;
  emitStatus = (next) => sendToShell('assistant:status', next);
  emitEvent = (event) => sendToShell('assistant:event', event);

  ipcMain.handle('assistant:status', async (event) => {
    assertShellSender(event);
    if (!status.binary && !status.installing) await locate();
    return status;
  });

  ipcMain.handle('assistant:setEnabled', (event, enabled: unknown) => {
    assertShellSender(event);
    setEnabled(enabled === true);
    return status;
  });

  ipcMain.handle('assistant:install', async (event) => {
    assertShellSender(event);
    try {
      await install();
      if (status.enabled) {
        // Start it now rather than at the stream's next try.
        stream?.abort();
        stream = new AbortController();
        void watch(stream);
      }
    } catch (error) {
      update({ error: messageOf(error) });
      throw error;
    }
  });

  ipcMain.handle('assistant:restart', async (event) => {
    assertShellSender(event);
    const binary = status.binary ?? (await locate());
    if (!binary) throw new Error('OpenCode isn’t installed');
    service = null;
    update({ running: false });
    await run(binary, ['service', 'restart']);
    await ensureService();
  });

  ipcMain.handle('assistant:checkUpdate', async (event) => {
    assertShellSender(event);
    if (!status.binary) await locate();
    return checkForUpdate(true);
  });

  ipcMain.handle('assistant:upgrade', async (event) => {
    assertShellSender(event);
    try {
      await upgrade();
    } catch (error) {
      update({ error: messageOf(error) });
      throw error;
    }
  });

  ipcMain.handle('assistant:recentModels', (event) => {
    assertShellSender(event);
    return recentModels();
  });

  // Claude Code, for the Claude provider (claude-code.mts). Only the Assistant
  // app and the desktop reach these (din-apps.mts).
  ipcMain.handle('assistant:claude', async (event) => {
    assertShellSender(event);
    return claudeStatus(await serverEnvironment());
  });

  ipcMain.handle('assistant:claudeInstall', async (event) => {
    assertShellSender(event);
    await installClaude(await serverEnvironment());
  });

  ipcMain.handle('assistant:claudeLogin', async (event) => {
    assertShellSender(event);
    return startClaudeLogin(await serverEnvironment());
  });

  ipcMain.handle('assistant:claudeCode', (event, code: unknown) => {
    assertShellSender(event);
    if (typeof code !== 'string') throw new Error('That isn’t a sign-in code');
    sendClaudeLoginCode(code);
  });

  ipcMain.handle('assistant:claudeCancel', (event) => {
    assertShellSender(event);
    cancelClaudeLogin();
  });

  ipcMain.handle('assistant:claudeUsage', (event, fresh: unknown) => {
    assertShellSender(event);
    return claudeUsage(fresh === true);
  });

  // Git for the Assistant's side panel (assistant-git.mts). Only the Assistant
  // app and the desktop reach it (din-apps.mts).
  ipcMain.handle('assistant:git', async (event, op: unknown, directory: unknown, arg: unknown) => {
    assertShellSender(event);
    return assistantGit(await serverEnvironment(), op, directory, arg);
  });

  // Skills: the folders OpenCode finds them in and which are on, both in its
  // config file (assistant-skills.mts), globally or for a project folder.
  // Settings' and `din assistant`'s; no app reaches these (din-apps.mts).
  ipcMain.handle('assistant:skills', (event, directory: unknown) => {
    assertShellSender(event);
    const project = skillProject(directory);
    return skillSettings(apiPath => request('GET', apiPath, undefined), project);
  });

  ipcMain.handle('assistant:skillsChange', (event, change: unknown, directory: unknown) => {
    assertShellSender(event);
    const project = skillProject(directory);
    // Settings hears of it, whoever made the change (`din assistant` too).
    return changeSkills(apiPath => request('GET', apiPath, undefined), change, project).finally(() => emitEvent({ type: 'din.skills' }));
  });

  ipcMain.handle('assistant:request', (event, method: unknown, apiPath: unknown, body: unknown) => {
    assertShellSender(event);
    if (typeof method !== 'string' || !METHODS.has(method)) {
      return { ok: false, status: 0, message: 'Unsupported method' } satisfies Reply;
    }
    if (typeof apiPath !== 'string' || !API_PATH.test(apiPath) || apiPath.includes('..')) {
      return { ok: false, status: 0, message: 'Not an OpenCode API path' } satisfies Reply;
    }
    let json: string | undefined;
    if (body !== undefined) {
      json = JSON.stringify(body);
      if (json.length > MAX_BODY_BYTES) return { ok: false, status: 0, message: 'Request too large' } satisfies Reply;
    }
    return request(method, apiPath, json);
  });
}

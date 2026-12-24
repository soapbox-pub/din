// The Servers bridge (window.dinos.servers for `din servers`, and
// din.system.servers for the Servers app): services that keep running on
// this computer. Types are src/lib/servers.ts.
//
// A server is one of two things: a plain compose file (server-compose.mts),
// published on Nostr as a NIP-82 app or a folder of the user's, or an Umbrel
// app (umbrel-app.yml, docker-compose.yml, and what else the app brings:
// exports.sh, hooks/, *.template files, data/), from an Umbrel app store or
// a folder of the user's, so what runs on an Umbrel runs here. Each server is
// a folder of its own in ~/.local/share/din/servers/:
//
//   <id>/server.json      Din's record of it: where it came from (a store's
//                         app, with the files it brought and their hash, or a
//                         NIP-82 release, with its file's hash), its name, its
//                         ports, its settings, what's been approved of it
//   <id>/app/             the app: a store's app's files (an Umbrel app's
//                         $APP_DATA_DIR, data/ and all), a published compose
//                         file, or a link to a folder of the user's, run in place
//   <id>/volumes/<name>/  a compose file's named volumes
//   <id>/secrets/<VAR>    the secrets Din made for a compose file
//   .umbrel/              what Umbrel's apps find in $UMBREL_ROOT: the seed
//                         (db/umbrel-seed/seed) APP_SEED and APP_PASSWORD come
//                         from, app-data/<id> (links to the Umbrel servers'
//                         app/), the user's Downloads and home
//
// The stores are a list in ~/.config/din/server-stores.json, Umbrel's alone
// until the user changes it; any of them, Umbrel's too, can be removed.
// Their shallow clones (git repos, over https or nostr:// through
// git-remote-nostr) are in ~/.cache/din/servers/stores/. Apps on Nostr have
// no stores: the Servers app finds them on relays, as the App Store finds
// Linux apps, and hands main the release to install, whose file main fetches
// and checks against the hash its publisher signed. What Din generates to run
// a server (its compose file as it's run, its environment) is in
// ~/.local/state/din/servers/<id>/.
//
// Installing copies the app's folder from its store's clone. A copy stays
// linked to the store: when the store's version of the app differs from the
// one installed, it has an update, which copies the store's files over it
// again (never data/), after asking if its files were changed since. It can
// be detached from the store, after which only the user changes it. An app
// can be installed more than once (each copy a server of its own, its id the
// app's with -2, -3…) unless it can't share this computer with itself: fixed
// IP addresses, the host's network, or exports.sh, which other apps read by
// the app's id.
//
// A compose file runs as compose runs it, by server-compose.mts's
// conventions: its settings and the secrets Din makes it are its
// environment, its ports on 127.0.0.1 at ports Din keeps, its named volumes
// folders of its own. An Umbrel app runs as Umbrel runs it, written for Din: its environment (the
// variables Umbrel gives every app, its dependencies' and its own exports.sh,
// APP_SEED and APP_PASSWORD from the seed), its *.template files filled in,
// and its compose file as Umbrel patches it: every container named
// <id>_<service>_1, on the umbrel_main_network network at 10.21.0.0/16, the
// app_proxy service taken out and its APP_HOST:APP_PORT published at the
// app's port instead. Unlike Umbrel, everything it publishes is on
// 127.0.0.1: servers are this computer's alone for now. Each runs under the
// user's systemd as din-server-<id>.service, which runs its hooks around
// docker-compose, so it starts with the computer and goes on with Din closed;
// docker-compose talks to rootless Podman's API on a socket of Din's
// (din-podman.socket). Containers see the user as uid 1000, as Umbrel's see
// its umbrel user (keep-id), so files they write in the folder are the user's.
//
// An app's own scripts (its hooks and exports.sh) never run on this computer
// as the user: server-hooks.mts runs each in a sandbox that sees only the
// server's folder, its Docker API limited to the server's own containers.
// Off DinOS there's no sandbox, and an app with scripts can't be installed.
//
// Before a server starts, its compose file is read as docker-compose reads
// it, and what a server doesn't get without the user's say-so is listed: a
// privileged container, added capabilities, the host's network or processes,
// devices, or a folder outside the server's own. The user's approval is of
// those as they are, kept in servers.json; a change to them asks again.
//
// Umbrel's code is under a noncommercial license; none of it is here. This
// follows the format its apps are written to (getumbrel/umbrel-apps).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { trash } from './files.mts';
import { canInstall } from './system-packages.mts';
import { which } from './system.mts';
import {
  envFileText,
  GATEWAY_IP,
  HOOKS,
  networkCreateArgs,
  NETWORK,
  parseEnvFile,
  runExportsSandboxed,
  runHookSandboxed,
  sandboxConfig,
  saveSandboxConfig,
  within,
} from './server-hooks.mts';
import type { Hook, SandboxConfig } from './server-hooks.mts';
import {
  bindVolumes,
  composeCopies,
  composeMetadata,
  composeVariables,
  secretVariables,
  MAX_COMPOSE_BYTES,
  NOSTR_COMPOSE_FILE,
  portKey,
  publishedPort,
  readPort,
  standalone,
  unpinned,
  webPort,
} from './server-compose.mts';
import type { ComposePort, ComposeVariable } from './server-compose.mts';
import { upCommand } from './server-up.mts';
import type {
  AddFileRequest,
  PublishablePicture,
  PublishableServer,
  CatalogApp,
  ContainerPort,
  InstallRequest,
  NostrServerRelease,
  ServerSetting,
  ServerContainer,
  ServerInfo,
  ServerLogOptions,
  ServerPatch,
  ServersCatalog,
  ServerSource,
  ServersStatus,
  ServerState,
  ServerStats,
  ServerUpdateOptions,
  StoreInfo,
} from '../src/lib/servers.ts';

const HOME = os.homedir();
const DATA_HOME = process.env.XDG_DATA_HOME || path.join(HOME, '.local', 'share');
const CONFIG_HOME = process.env.XDG_CONFIG_HOME || path.join(HOME, '.config');
const STATE_HOME = process.env.XDG_STATE_HOME || path.join(HOME, '.local', 'state');
const CACHE_HOME = process.env.XDG_CACHE_HOME || path.join(HOME, '.cache');
/** Where the servers are, a folder each. */
const ROOT = path.join(DATA_HOME, 'din', 'servers');
/** Umbrel's $UMBREL_ROOT, as its apps find it. */
const UMBREL_ROOT = path.join(ROOT, '.umbrel');
/** Links to the Umbrel servers' folders, by id, as Umbrel's app-data is. */
const UMBREL_APP_DATA = path.join(UMBREL_ROOT, 'app-data');
const STORES_DIR = path.join(CACHE_HOME, 'din', 'servers', 'stores');
const SEED_FILE = path.join(UMBREL_ROOT, 'db', 'umbrel-seed', 'seed');
const RECORD_FILE = 'server.json';
const STORES_FILE = path.join(CONFIG_HOME, 'din', 'server-stores.json');
const STATE_DIR = path.join(STATE_HOME, 'din', 'servers');
const UNIT_DIR = path.join(CONFIG_HOME, 'systemd', 'user');
const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || '';
const SOCKET = RUNTIME_DIR ? path.join(RUNTIME_DIR, 'din-servers', 'podman.sock') : '';
const SOCKET_UNIT = 'din-podman.socket';
const API_UNIT = 'din-podman.service';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';

/** Umbrel's store: the list of stores until the user changes it. */
const UMBREL_STORE = 'https://github.com/getumbrel/umbrel-apps.git';
const DEFAULT_STORES = [UMBREL_STORE];

/**
 * What a store would say of itself, where it doesn't: Umbrel's has no
 * umbrel-app-store.yml, names its apps without a prefix, and keeps their
 * icons and screenshots in a gallery of its own. It's a store like any
 * other, removed and added again like any other.
 */
interface StoreFacts {
  id: string;
  name: string;
  /** Where its apps' icons and screenshots are, by app id. */
  gallery: string | null;
}

const KNOWN_STORES: Record<string, StoreFacts> = {
  'https://github.com/getumbrel/umbrel-apps': { id: 'umbrel-app-store', name: 'Umbrel App Store', gallery: 'https://getumbrel.github.io/umbrel-apps-gallery' },
};

/** What Din knows of a store at this address, however it's written (with .git or not, any case). */
function knownStore(url: string): StoreFacts | null {
  return KNOWN_STORES[url.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '')] ?? null;
}
/** How long a store's clone is current before it's asked again. */
const STORE_FRESH_MS = 15 * 60_000;

/** Umbrel's network (server-hooks.mts has its name and subnet), which apps' fixed addresses and allow-lists are in. */
const NETWORK_IP = '10.21.0.0';
const TOR_PROXY_IP = '10.21.21.11';
const TOR_PROXY_PORT = '9050';

// The Compose spec's names, in the order compose looks for them: compose.yaml
// first, and Docker's older docker-compose.yml last.
const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
const MANIFEST = 'umbrel-app.yml';
const ID = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const QUICK_MS = 30_000;
/** Pulling and building can take a long time on a slow connection. */
const LONG_MS = 60 * 60_000;
/** Ports Din picks for a server whose app's port is taken. */
const PICK_FROM = 8100;
const PICK_TO = 8999;

/** Capabilities a container has anyway, which adding again gives nothing. */
const DEFAULT_CAPS = new Set([
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
]);

type Json = Record<string, unknown>;

let sendToShell: (channel: string, payload?: unknown) => void = () => {};

// The YAML library, loaded when a manifest is first read, not with Din.
let yamlLib: typeof import('yaml') | null = null;
async function yaml(): Promise<typeof import('yaml')> {
  yamlLib ??= await import('yaml');
  return yamlLib;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface Tools {
  podman: string | null;
  compose: string | null;
  systemctl: string | null;
  journalctl: string | null;
  git: string | null;
  bash: string | null;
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
    git: which('git'),
    bash: which('bash'),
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
        reject(new Error(said || error.message));
      },
    );
  });
}

function systemctl(...args: string[]): Promise<RunResult> {
  return run(need(tools().systemctl, 'systemd'), ['--user', ...args], { timeout: LONG_MS });
}

/** docker-compose's environment: Podman's API on Din's socket, and the server's own. */
function composeEnv(env: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...env, DOCKER_HOST: `unix://${SOCKET}`, COMPOSE_STATUS_STDOUT: '1' };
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

/**
 * The sandbox apps' scripts (hooks, exports.sh) run in (server-hooks.mts),
 * or null where there's none: off DinOS, which names the programs it has.
 */
function sandbox(): SandboxConfig | null {
  return sandboxConfig({ podman: tools().podman, api: SOCKET, root: UMBREL_ROOT, state: STATE_DIR });
}

const NO_SANDBOX = 'It runs scripts of its own (hooks or exports.sh), which Din runs only in a sandbox of DinOS’s, and this computer has none.';

/** Whether an app brings scripts of its own: hooks, or exports.sh. */
function hasScripts(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'exports.sh')) || HOOKS.some((h) => fs.existsSync(path.join(dir, 'hooks', h)));
}

async function status(): Promise<ServersStatus> {
  const t = tools();
  const missing: string[] = [];
  if (!t.podman) missing.push('Podman');
  if (!t.compose) missing.push('docker-compose');
  if (!t.systemctl || !RUNTIME_DIR) missing.push('systemd’s user manager');
  if (!t.git) missing.push('git');
  if (!t.bash) missing.push('bash');
  const problem = t.podman ? await podmanProblem(t.podman) : null;
  return {
    available: missing.length === 0 && !problem,
    missing,
    optionalFeature: (!t.podman || !t.compose) && (Boolean(process.env.DIN_FEATURES) || canInstall('containers')),
    problem,
    dir: ROOT,
    linger: lingering(),
    platform: `linux-${process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : process.arch}`,
  };
}

async function ready(): Promise<Tools & { podman: string; compose: string; bash: string }> {
  const s = await status();
  if (s.problem) throw new Error(`Podman doesn’t work here: ${s.problem}`);
  if (!s.available) throw new Error(`Servers need ${s.missing.join(' and ')}.`);
  const t = tools();
  return { ...t, podman: t.podman!, compose: t.compose!, bash: t.bash! };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => str(x)).filter((x): x is string => !!x) : []);
const httpsUrl = (v: unknown): string | null => {
  const s = str(v);
  return s && /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : null;
};

async function writeFileAtomic(file: string, text: string, mode = 0o644): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmp, text, { mode });
  await fsp.rename(tmp, file);
}

async function writeIfChanged(file: string, text: string, mode = 0o644): Promise<boolean> {
  const before = await fsp.readFile(file, 'utf8').catch(() => null);
  if (before === text) return false;
  await writeFileAtomic(file, text, mode);
  return true;
}

function statKey(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '-';
  }
}

/** `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `$VAR` and `$$`, as compose and envsubst read them. */
function interpolate(text: string, env: Record<string, string>, keepUnknown = false): string {
  return text.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, braced, op, fallback, bare) => {
    if (whole === '$$') return keepUnknown ? '$$' : '$';
    const name = (braced ?? bare) as string;
    const value = env[name];
    if (op === ':-' && !value) return fallback as string;
    if (op === '-' && value === undefined) return fallback as string;
    if (value === undefined) return keepUnknown ? whole : '';
    return value;
  });
}

/** An image as Podman needs it: with its registry, which Docker takes to be docker.io. */
function qualifiedImage(image: string): string {
  if (image.includes('$')) return image;
  const first = image.split('/')[0];
  if (image.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost')) return image;
  return image.includes('/') ? `docker.io/${image}` : `docker.io/library/${image}`;
}

// ---------------------------------------------------------------------------
// Manifests
// ---------------------------------------------------------------------------

/** What Din reads of umbrel-app.yml. */
interface Manifest {
  id: string;
  name: string;
  tagline: string | null;
  category: string | null;
  version: string | null;
  port: number | null;
  path: string | null;
  description: string | null;
  developer: string | null;
  website: string | null;
  repo: string | null;
  support: string | null;
  icon: string | null;
  gallery: string[];
  releaseNotes: string | null;
  dependencies: string[];
  implements: string[];
  defaultUsername: string | null;
  defaultPassword: string | null;
  deterministicPassword: boolean;
  installSize: number | null;
  disabled: boolean;
}

const manifestCache = new Map<string, { key: string; manifest: Manifest | null; error: string | null }>();

/** A folder's umbrel-app.yml, or why it can't be read. */
async function readManifest(dir: string): Promise<{ manifest: Manifest | null; error: string | null }> {
  const file = path.join(dir, MANIFEST);
  const key = statKey(file);
  const cached = manifestCache.get(file);
  if (cached && cached.key === key) return cached;
  let result: { manifest: Manifest | null; error: string | null };
  try {
    const raw = (await yaml()).parse(await fsp.readFile(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') throw new Error('it isn’t a manifest');
    const m = raw as Json;
    const id = str(m.id);
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('its id is missing or has more than letters, digits, - and _');
    const port = Number(m.port);
    const size = Number(m.installSize);
    result = {
      error: null,
      manifest: {
        id,
        name: str(m.name) ?? id,
        tagline: str(m.tagline),
        category: str(m.category),
        version: str(m.version),
        port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
        path: str(m.path),
        description: str(m.description),
        developer: str(m.developer),
        website: httpsUrl(m.website) ?? str(m.website),
        repo: str(m.repo),
        support: str(m.support),
        icon: str(m.icon),
        gallery: strList(m.gallery),
        releaseNotes: str(m.releaseNotes),
        dependencies: strList(m.dependencies),
        implements: strList(m.implements),
        defaultUsername: str(m.defaultUsername),
        defaultPassword: str(m.defaultPassword),
        deterministicPassword: m.deterministicPassword === true,
        installSize: Number.isFinite(size) && size > 0 ? size : null,
        disabled: m.disabled === true,
      },
    };
  } catch (error) {
    result = { manifest: null, error: `${MANIFEST}: ${error instanceof Error ? error.message : String(error)}` };
  }
  manifestCache.set(file, { key, ...result });
  return result;
}

/**
 * A server's app as an Umbrel manifest: its umbrel-app.yml, or, for a plain
 * compose file, what its release on Nostr said of it (or its folder's name).
 */
async function serverManifest(id: string): Promise<{ manifest: Manifest | null; error: string | null; format: Format }> {
  const format = formatOf(id);
  if (format === 'umbrel') return { ...(await readManifest(serverPath(id))), format };
  if (!serverComposeFile(id)) return { manifest: null, error: record(id).compose ? `Its compose file, ${record(id).compose}, isn’t there.` : 'It has no compose file.', format };
  const n = record(id).nostr;
  // What the file's x-metadata says of it, under what its release on Nostr
  // said, which is what Discover showed; the name then compose's own
  // project name, then the folder's.
  const { doc } = await composeSource(id).catch(() => ({ doc: null }));
  const meta = composeMetadata(doc);
  const project = typeof doc?.name === 'string' && doc.name.trim() ? doc.name.trim().slice(0, 64) : null;
  const folder = record(id).compose ? fileName(record(id).compose as string) : id;
  const icon = n?.icon ?? meta.icon ?? null;
  return {
    format,
    error: null,
    manifest: {
      id: n?.identifier ?? id,
      name: n?.name ?? meta.name ?? project ?? folder,
      tagline: n?.summary ?? meta.summary ?? null,
      category: meta.categories?.[0] ?? null,
      version: n?.version ?? null,
      port: null,
      path: null,
      description: n?.description ?? meta.description ?? null,
      developer: null,
      website: n?.website ?? meta.url ?? null,
      repo: n?.repository ?? meta.repository ?? null,
      support: null,
      icon,
      gallery: meta.images ?? [],
      releaseNotes: null,
      dependencies: [],
      implements: [],
      defaultUsername: null,
      defaultPassword: null,
      deterministicPassword: false,
      installSize: null,
      disabled: false,
    },
  };
}

function composeFileIn(dir: string): string | null {
  for (const name of COMPOSE_FILES) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/**
 * Whether an app can be installed more than once: not if it takes fixed
 * addresses or the host's network, has exports.sh, which other apps read by
 * its id, or has hooks that name its containers (`<id>_web_1`), which a
 * copy's are not.
 */
function canCopy(dir: string): boolean {
  if (fs.existsSync(path.join(dir, 'exports.sh'))) return false;
  const file = composeFileIn(dir);
  if (!file) return false;
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (/ipv4_address|network_mode:\s*["']?host/.test(text)) return false;
    const id = path.basename(dir);
    const hooks = path.join(dir, 'hooks');
    for (const hook of fs.existsSync(hooks) ? fs.readdirSync(hooks) : []) {
      if (fs.readFileSync(path.join(hooks, hook), 'utf8').includes(`${id}_`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Records: Din's of each server, in its server.json
// ---------------------------------------------------------------------------

/** A NIP-82 release a server was installed or updated from, and the app as it said it was. */
interface NostrRecord {
  pubkey: string;
  identifier: string;
  name: string;
  summary: string | null;
  description: string | null;
  icon: string | null;
  website: string | null;
  repository: string | null;
  version: string;
  release: string;
  publishedAt: number;
  /** The compose file's sha256, as its asset says. */
  sha256: string;
  detached?: boolean;
}

interface SourceRecord {
  /** The store's URL. */
  store: string;
  /** The app's id in it. */
  app: string;
  version: string | null;
  commit: string | null;
  /** The files the store brought, relative to the folder, and their hash. */
  files: string[];
  hash: string;
  detached?: boolean;
}

interface ServerRecord {
  /** The user's name for it, where it isn't the app's. */
  name?: string;
  /** The store's app it's a copy of. */
  source?: SourceRecord;
  /** The release on Nostr it's from. */
  nostr?: NostrRecord;
  /** The compose file of the user's it runs, where it is: its folder is where its relative paths are. */
  compose?: string;
  /** An Umbrel app's port on this computer, where it isn't the app's own. */
  port?: number;
  /** A compose file's ports on this computer, by portKey(). */
  ports?: Record<string, number>;
  /** What the user set a compose file's variables to. */
  settings?: Record<string, string>;
  /** The hash of the risks the user allowed. */
  approved?: string;
}

const recordFile = (id: string) => path.join(serverHome(id), RECORD_FILE);

function record(id: string): ServerRecord {
  try {
    const raw = JSON.parse(fs.readFileSync(recordFile(id), 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as ServerRecord) : {};
  } catch {
    return {};
  }
}

/** Every server's record, by id. */
async function readRecords(): Promise<Record<string, ServerRecord>> {
  return Object.fromEntries((await serverIds()).map((id) => [id, record(id)]));
}

async function keep(id: string, change: Partial<ServerRecord>): Promise<void> {
  const next: ServerRecord = { ...record(id), ...change };
  for (const key of Object.keys(next) as (keyof ServerRecord)[]) if (next[key] === undefined) delete next[key];
  await writeFileAtomic(recordFile(id), `${JSON.stringify(next, null, 2)}\n`, 0o600);
}

// ---------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------

/**
 * The stores, in order (the first with an app's id has it): the user's
 * list, or Umbrel's alone until there is one. A list from before stores
 * were one list (no version) named only those added beside Umbrel's,
 * which was always there.
 */
function storeUrls(): string[] {
  let raw: Json;
  try {
    raw = JSON.parse(fs.readFileSync(STORES_FILE, 'utf8')) as Json;
  } catch {
    return [...DEFAULT_STORES];
  }
  const listed = strList(raw?.stores);
  const urls = raw?.version === 2 ? listed : [UMBREL_STORE, ...listed];
  return [...new Set(urls)];
}

async function writeStoreUrls(urls: string[]): Promise<void> {
  await writeFileAtomic(STORES_FILE, `${JSON.stringify({ version: 2, stores: urls }, null, 2)}\n`);
}

/** A store's URL as Din keeps it: https, or nostr:// for one on Nostr through ngit. */
function cleanStoreUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!/^(https:\/\/[^\s]+|nostr:\/\/[^\s]+)$/i.test(url)) throw new Error('A store is a git repository’s https:// or nostr:// address.');
  if (url.length > 512) throw new Error('That address is too long.');
  return url.replace(/\/+$/, '');
}

/** Its clone's folder: a readable name, and a hash of its address. */
function storeDir(url: string): string {
  const readable = url
    .replace(/^[a-z]+:\/\//i, '')
    .replace(/\.git$/, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-48);
  return path.join(STORES_DIR, `${readable}-${createHash('sha256').update(url).digest('hex').slice(0, 8)}`);
}

interface StoreApp {
  manifest: Manifest;
  dir: string;
}

interface LoadedStore {
  url: string;
  dir: string;
  id: string;
  name: string;
  /** Where its apps' icons and screenshots are, for a store that keeps them apart; otherwise its manifests give URLs. */
  gallery: string | null;
  commit: string | null;
  fetchedAt: number | null;
  apps: Map<string, StoreApp>;
}

const storeCache = new Map<string, { key: string; store: LoadedStore }>();
const storeErrors = new Map<string, string>();
const fetching = new Map<string, Promise<void>>();

function headCommit(dir: string): string | null {
  try {
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return head;
    const ref = /^ref: (.+)$/.exec(head)?.[1];
    if (!ref) return null;
    const file = path.join(dir, '.git', ref);
    if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
    const packed = fs.readFileSync(path.join(dir, '.git', 'packed-refs'), 'utf8');
    return packed.split('\n').find((l) => l.endsWith(` ${ref}`))?.split(' ')[0] ?? null;
  } catch {
    return null;
  }
}

function fetchedAt(dir: string): number | null {
  try {
    return fs.statSync(path.join(dir, '.git', 'din-fetched')).mtimeMs;
  } catch {
    return null;
  }
}

/** A store as its clone has it, or null before it's been fetched. */
async function loadStore(url: string): Promise<LoadedStore | null> {
  const dir = storeDir(url);
  if (!fs.existsSync(path.join(dir, '.git'))) return null;
  const commit = headCommit(dir);
  const key = `${commit}:${statKey(dir)}`;
  const cached = storeCache.get(url);
  if (cached && cached.key === key) return { ...cached.store, fetchedAt: fetchedAt(dir) };
  // What it says of itself in umbrel-app-store.yml, or what Din knows of
  // it where it says nothing (Umbrel's own).
  let declared: Json | null = null;
  try {
    declared = (await yaml()).parse(await fsp.readFile(path.join(dir, 'umbrel-app-store.yml'), 'utf8')) as Json;
  } catch {
    declared = null;
  }
  const facts = declared ? null : knownStore(url);
  let id = (declared ? str(declared.id) : facts?.id) ?? '';
  const name = (declared ? str(declared.name) : facts?.name) ?? id;
  if (!/^[A-Za-z0-9-]+$/.test(id)) {
    storeErrors.set(url, 'It isn’t an app store: it has no umbrel-app-store.yml with an id.');
    id = '';
  }
  const apps = new Map<string, StoreApp>();
  if (id) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map(async (e) => {
          const appDir = path.join(dir, e.name);
          if (!fs.existsSync(path.join(appDir, MANIFEST))) return;
          const { manifest } = await readManifest(appDir);
          if (!manifest || manifest.id !== e.name) return;
          // A store that names itself names its apps after it, as Umbrel
          // requires, so two stores' apps can't take each other's ids.
          if (declared && !manifest.id.startsWith(`${id}-`)) return;
          apps.set(manifest.id, { manifest, dir: appDir });
        }),
    );
  }
  const store: LoadedStore = { url, dir, id, name, gallery: facts?.gallery ?? null, commit, fetchedAt: fetchedAt(dir), apps };
  storeCache.set(url, { key, store });
  return store;
}

/** Clone a store, or bring its clone up to date when its HEAD moved. */
function fetchStore(url: string): Promise<void> {
  const inflight = fetching.get(url);
  if (inflight) return inflight;
  const job = (async () => {
    const git = need(tools().git, 'git');
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };
    const dir = storeDir(url);
    try {
      if (fs.existsSync(path.join(dir, '.git'))) {
        // From inside the clone: git-remote-nostr needs a repository to run in.
        const { stdout } = await run(git, ['-C', dir, 'ls-remote', url, 'HEAD'], { env, timeout: 2 * 60_000 });
        const remote = stdout.trim().split('\n').map((l) => /^([0-9a-f]{40,64})\s+HEAD$/.exec(l.trim())?.[1]).find(Boolean);
        if (remote && remote === headCommit(dir)) {
          const stamp = path.join(dir, '.git', 'din-fetched');
          await fsp.writeFile(stamp, '');
          storeErrors.delete(url);
          return;
        }
      }
      await fsp.mkdir(STORES_DIR, { recursive: true });
      const tmp = path.join(STORES_DIR, `.clone-${randomBytes(6).toString('hex')}`);
      try {
        await run(git, ['clone', '--quiet', '--depth', '1', '--single-branch', url, tmp], { env, timeout: 10 * 60_000 });
        await fsp.writeFile(path.join(tmp, '.git', 'din-fetched'), '');
        const old = `${dir}.old-${randomBytes(4).toString('hex')}`;
        if (fs.existsSync(dir)) await fsp.rename(dir, old);
        await fsp.rename(tmp, dir);
        await fsp.rm(old, { recursive: true, force: true });
      } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
      }
      storeCache.delete(url);
      storeErrors.delete(url);
    } catch (error) {
      storeErrors.set(url, `It couldn’t be fetched: ${error instanceof Error ? error.message : String(error)}`);
    }
  })().finally(() => fetching.delete(url));
  fetching.set(url, job);
  return job;
}

/** Fetch the stores that are stale (all of them with `force`); resolves when they're done. */
async function refreshStores(force: boolean): Promise<void> {
  await Promise.all(
    storeUrls().map((url) => {
      const at = fetchedAt(storeDir(url));
      return force || at === null || Date.now() - at > STORE_FRESH_MS ? fetchStore(url) : Promise.resolve();
    }),
  );
}

let refreshingInBackground = false;

/** What the catalog is made of: each store's commit and whether it failed. */
function storesSnapshot(): string {
  return storeUrls()
    .map((url) => `${url}=${headCommit(storeDir(url)) ?? '-'}:${storeErrors.get(url) ?? ''}`)
    .join('\n');
}

/**
 * Refresh stale stores without waiting, and tell the apps only if that
 * changed the catalog: they ask for it again when told, which would
 * otherwise start this again, and again.
 */
function refreshInBackground(): void {
  if (refreshingInBackground) return;
  const stale = storeUrls().some((url) => {
    const at = fetchedAt(storeDir(url));
    return at === null || Date.now() - at > STORE_FRESH_MS;
  });
  if (!stale) return;
  refreshingInBackground = true;
  const before = storesSnapshot();
  void refreshStores(false).finally(() => {
    refreshingInBackground = false;
    if (storesSnapshot() === before) return;
    sendToShell('servers:catalog');
    changed();
  });
}

async function loadedStores(): Promise<LoadedStore[]> {
  const out: LoadedStore[] = [];
  for (const url of storeUrls()) {
    const s = await loadStore(url);
    if (s) out.push(s);
  }
  return out;
}

/** An app's icon and screenshots: in its store's gallery where it keeps one apart (Umbrel's), or URLs its manifest gives. */
function storeArt(store: { gallery: string | null }, manifest: Manifest): { icon: string | null; gallery: string[] } {
  if (store.gallery) {
    const base = `${store.gallery}/${encodeURIComponent(manifest.id)}`;
    return {
      icon: `${base}/icon.svg`,
      gallery: manifest.gallery.filter((f) => /^[\w.-]+$/.test(f)).map((f) => `${base}/${f}`),
    };
  }
  return { icon: httpsUrl(manifest.icon), gallery: manifest.gallery.map(httpsUrl).filter((u): u is string => !!u) };
}

async function storeInfos(): Promise<StoreInfo[]> {
  return Promise.all(
    storeUrls().map(async (url) => {
      const s = await loadStore(url);
      return {
        url,
        id: s?.id || null,
        name: s?.name || knownStore(url)?.name || url,
        apps: s?.apps.size ?? 0,
        commit: s?.commit ?? null,
        fetchedAt: s?.fetchedAt ?? null,
        fetching: fetching.has(url),
        error: storeErrors.get(url) ?? null,
      };
    }),
  );
}

async function catalog(raw: unknown): Promise<ServersCatalog> {
  const refresh = raw === true;
  if (refresh) await refreshStores(true);
  else if (storeUrls().some((url) => !fs.existsSync(path.join(storeDir(url), '.git')) && !storeErrors.has(url))) await refreshStores(false);
  else refreshInBackground();
  const records = await readRecords();
  const installedBy = new Map<string, string[]>();
  for (const [id, r] of Object.entries(records)) {
    if (!r.source) continue;
    const key = `${r.source.store}\u0000${r.source.app}`;
    installedBy.set(key, [...(installedBy.get(key) ?? []), id]);
  }
  const seen = new Set<string>();
  const apps: CatalogApp[] = [];
  for (const store of await loadedStores()) {
    for (const { manifest: m, dir } of store.apps.values()) {
      // The first store with an app's id has it, as on Umbrel.
      if (m.disabled || seen.has(m.id)) continue;
      seen.add(m.id);
      const art = storeArt(store, m);
      apps.push({
        store: store.url,
        storeId: store.id,
        storeName: store.name,
        id: m.id,
        name: m.name,
        tagline: m.tagline,
        description: m.description,
        category: m.category,
        version: m.version,
        icon: art.icon,
        gallery: art.gallery,
        developer: m.developer,
        website: m.website,
        repo: m.repo,
        support: m.support,
        port: m.port,
        releaseNotes: m.releaseNotes,
        dependencies: m.dependencies,
        installSize: m.installSize,
        defaultUsername: m.defaultUsername,
        defaultPassword: m.deterministicPassword ? null : m.defaultPassword,
        copies: canCopy(dir),
        installed: installedBy.get(`${store.url}\u0000${m.id}`) ?? [],
      });
    }
  }
  apps.sort((a, b) => a.name.localeCompare(b.name));
  return { stores: await storeInfos(), apps };
}

async function addStore(raw: unknown): Promise<StoreInfo[]> {
  const url = cleanStoreUrl(raw);
  const urls = storeUrls();
  const same = (u: string) => u.toLowerCase().replace(/\.git$/, '') === url.toLowerCase().replace(/\.git$/, '');
  if (urls.some(same)) throw new Error('That store is added already.');
  await writeStoreUrls([...urls, url]);
  await fetchStore(url);
  const error = storeErrors.get(url);
  const loaded = await loadStore(url);
  if (error || !loaded || !loaded.id) {
    await writeStoreUrls(storeUrls().filter((u) => u !== url));
    await fsp.rm(storeDir(url), { recursive: true, force: true });
    storeErrors.delete(url);
    throw new Error(error ?? 'It isn’t an app store: it has no umbrel-app-store.yml with an id.');
  }
  sendToShell('servers:catalog');
  return storeInfos();
}

async function removeStore(raw: unknown): Promise<StoreInfo[]> {
  const url = typeof raw === 'string' ? raw : '';
  const urls = storeUrls();
  if (!urls.includes(url)) throw new Error('There’s no such store.');
  await writeStoreUrls(urls.filter((u) => u !== url));
  await fsp.rm(storeDir(url), { recursive: true, force: true });
  storeCache.delete(url);
  storeErrors.delete(url);
  sendToShell('servers:catalog');
  changed();
  return storeInfos();
}

// ---------------------------------------------------------------------------
// Servers on disk
// ---------------------------------------------------------------------------

/** Its own folder, Din's: its record, volumes and secrets, and its app. */
function serverHome(id: string): string {
  return path.join(ROOT, id);
}

/** Its app's folder as Din keeps it: <id>/app (a link, for an Umbrel app's folder of the user's from before servers were files). */
function serverPath(id: string): string {
  return path.join(serverHome(id), 'app');
}

/** Its folder where it really is: a compose file of the user's own's folder, where its relative paths are. */
function serverDir(id: string): string {
  const own = record(id).compose;
  if (own) return path.dirname(realOrSame(own));
  try {
    return fs.realpathSync(serverPath(id));
  } catch {
    return serverPath(id);
  }
}

/** The compose file it runs: the user's own, or the one in its app's folder. */
function serverComposeFile(id: string): string | null {
  const own = record(id).compose;
  if (own) return fs.existsSync(own) ? own : null;
  return composeFileIn(serverPath(id));
}

/** Run where it is, the user's own: removing it leaves its files. */
function isLocal(id: string): boolean {
  if (record(id).compose) return true;
  try {
    return fs.lstatSync(serverPath(id)).isSymbolicLink();
  } catch {
    return false;
  }
}

function checkId(raw: unknown): string {
  if (typeof raw !== 'string' || !ID.test(raw)) throw new Error('Not a server');
  if (!fs.existsSync(recordFile(raw))) throw new Error(`There’s no server called “${raw}”.`);
  return raw;
}

async function serverIds(): Promise<string[]> {
  const entries = await fsp.readdir(ROOT, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && ID.test(e.name) && fs.existsSync(path.join(ROOT, e.name, RECORD_FILE)))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

/** Make a new server's folder and its record. */
async function makeServer(id: string, rec: ServerRecord): Promise<void> {
  await fsp.mkdir(serverHome(id), { recursive: true });
  await keep(id, rec);
}

/** What a server's app is: an Umbrel app, or a plain compose file. */
type Format = 'umbrel' | 'compose';

function formatOf(id: string): Format {
  if (record(id).compose) return 'compose';
  return fs.existsSync(path.join(serverPath(id), MANIFEST)) ? 'umbrel' : 'compose';
}

/** Keep Umbrel's app-data/<id> pointing at an Umbrel server's folder, for its scripts' `app ls-installed`. */
async function linkUmbrelAppData(id: string): Promise<void> {
  const link = path.join(UMBREL_APP_DATA, id);
  await fsp.mkdir(UMBREL_APP_DATA, { recursive: true });
  await fsp.rm(link, { force: true });
  if (formatOf(id) === 'umbrel') await fsp.symlink(serverPath(id), link);
}

/** A free id for a new server: the app's, or the app's with -2, -3…. */
async function freeId(base: string): Promise<string> {
  const clean = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 56) || 'server';
  const taken = (id: string) => fs.existsSync(serverHome(id)) || fs.existsSync(path.join(UNIT_DIR, unitName(id)));
  if (!taken(clean)) return clean;
  for (let n = 2; n < 100; n++) if (!taken(`${clean}-${n}`)) return `${clean}-${n}`;
  throw new Error('There are too many of it already.');
}

/** The files a store's app folder brings, relative to it: everything but data/ and .gitkeep. */
async function storeFiles(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.gitkeep' || (!rel && e.name === 'data')) continue;
    if (e.isDirectory()) out.push(...(await storeFiles(dir, r)));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

/**
 * Whether a path in a server's folder is reached without going through a
 * link: what its containers and scripts write there can be a link to
 * anywhere of the user's, which Din must never write or delete through.
 */
function noLinksIn(dir: string, rel: string): boolean {
  let p = dir;
  for (const part of rel.split('/')) {
    p = path.join(p, part);
    const s = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!s) return true;
    if (s.isSymbolicLink()) return false;
  }
  return true;
}

/** A store file's place in a server's folder, made ready to write: any link in the way (only its scripts or containers make them) taken out. */
async function ownPath(dir: string, rel: string): Promise<string> {
  let p = dir;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    p = path.join(p, part);
    const s = await fsp.lstat(p).catch(() => null);
    if (s?.isSymbolicLink()) await fsp.unlink(p);
    if (i === parts.length - 1) break;
    if (!s || s.isSymbolicLink()) await fsp.mkdir(p);
    else if (!s.isDirectory()) throw new Error(`${rel}: ${parts.slice(0, i + 1).join('/')} isn’t a folder.`);
  }
  return p;
}

/** The data/ folders an app brings (empty, with .gitkeep in the store), made in the server's, never through a link in it. */
async function makeDataFolders(from: string, to: string, rel = 'data'): Promise<void> {
  const src = path.join(from, rel);
  if (!fs.existsSync(src) || !noLinksIn(to, rel)) return;
  await fsp.mkdir(path.join(to, rel), { recursive: true });
  for (const e of await fsp.readdir(src, { withFileTypes: true })) {
    if (e.name === '.gitkeep') continue;
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) await makeDataFolders(from, to, r);
    else if (e.isFile() && !fs.lstatSync(path.join(to, r), { throwIfNoEntry: false })) await fsp.copyFile(path.join(from, r), path.join(to, r), fs.constants.COPYFILE_EXCL);
  }
}

const hashCache = new Map<string, { key: string; hash: string }>();

function filesHash(dir: string, files: string[]): string {
  const key = files.map((f) => `${f}=${statKey(path.join(dir, f))}`).join('|');
  const cached = hashCache.get(dir);
  if (cached && cached.key === key) return cached.hash;
  const h = createHash('sha256');
  for (const f of files) {
    h.update(`${f}\u0000`);
    try {
      h.update(fs.readFileSync(path.join(dir, f)));
    } catch {
      h.update('\u0000missing');
    }
    h.update('\u0000');
  }
  const hash = h.digest('hex');
  hashCache.set(dir, { key, hash });
  return hash;
}

/** Copy a store's app's files into a server's folder (never data/, whose folders are only made), keeping their modes. */
async function copyStoreFiles(from: string, to: string, files: string[]): Promise<void> {
  for (const f of files) {
    const dest = await ownPath(to, f);
    await fsp.copyFile(path.join(from, f), dest);
    await fsp.chmod(dest, (await fsp.stat(path.join(from, f))).mode & 0o777);
  }
  await makeDataFolders(from, to);
}

// ---------------------------------------------------------------------------
// The environment Umbrel gives an app
// ---------------------------------------------------------------------------

async function seed(): Promise<string> {
  try {
    const s = (await fsp.readFile(SEED_FILE, 'utf8')).trim();
    if (s) return s;
  } catch {
    // Made below.
  }
  await fsp.mkdir(path.dirname(SEED_FILE), { recursive: true, mode: 0o700 });
  const s = randomBytes(128).toString('hex');
  await fsp.writeFile(SEED_FILE, s, { mode: 0o600, flag: 'wx' }).catch(() => {});
  return (await fsp.readFile(SEED_FILE, 'utf8')).trim();
}

/** Umbrel's derive_entropy: an HMAC-SHA256 of the identifier, keyed with the seed. */
function derive(seedText: string, identifier: string): string {
  return createHmac('sha256', seedText).update(identifier).digest('hex');
}

function hostPort(id: string, manifest: Manifest): number | null {
  return record(id).port ?? manifest.port;
}

/** What Umbrel sets for every app, before exports.sh. */
async function baseEnv(id: string, manifest: Manifest): Promise<Record<string, string>> {
  const s = await seed();
  const dir = serverDir(id);
  const port = hostPort(id, manifest);
  // Servers are this computer's alone for now, so the address apps put in
  // their links and allow-lists is the one they're opened at.
  const domain = 'localhost';
  return {
    APP_ID: id,
    APP_VERSION: manifest.version ?? '',
    APP_MANIFEST_FILE: path.join(dir, MANIFEST),
    APP_DATA_DIR: dir,
    APP_DATA_ROOT: path.join(dir, 'data'),
    APP_PROXY_PORT: port ? String(port) : '',
    APP_DOMAIN: domain,
    APP_HIDDEN_SERVICE: 'not-enabled.onion',
    APP_SEED: derive(s, `app-${id}-seed`),
    APP_PASSWORD: derive(s, `app-${id}-seed-APP_PASSWORD`),
    UMBREL_ROOT,
    DEVICE_HOSTNAME: os.hostname(),
    DEVICE_DOMAIN_NAME: domain,
    NETWORK_IP,
    GATEWAY_IP,
    TOR_PROXY_IP,
    TOR_PROXY_PORT,
    TOR_DATA_DIR: path.join(UMBREL_ROOT, 'tor', 'data'),
    REMOTE_TOR_ACCESS: 'false',
    BITCOIN_NETWORK: 'mainnet',
  };
}

/** The servers an app depends on, deepest first: each dependency, or a server whose app implements it. */
async function dependencyOrder(id: string, manifest: Manifest, seen = new Set<string>()): Promise<string[]> {
  const out: string[] = [];
  for (const dep of manifest.dependencies) {
    const server = await serverFor(dep);
    if (!server) throw new Error(`It needs ${dep} installed first.`);
    if (seen.has(server.id) || server.id === id) continue;
    seen.add(server.id);
    out.push(...(await dependencyOrder(server.id, server.manifest, seen)), server.id);
  }
  return out;
}

/** The server that is an app, or stands in for it (`implements`). */
async function serverFor(app: string): Promise<{ id: string; manifest: Manifest } | null> {
  let standIn: { id: string; manifest: Manifest } | null = null;
  for (const id of await serverIds()) {
    const { manifest } = await readManifest(serverPath(id));
    if (!manifest) continue;
    if (manifest.id === app && (id === app || !standIn)) {
      if (id === app) return { id, manifest };
      standIn = { id, manifest };
    } else if (!standIn && manifest.implements.includes(app)) {
      standIn = { id, manifest };
    }
  }
  return standIn;
}

/**
 * The pads of the HMAC key derive_entropy has for a server's exports.sh: its
 * own, made from the seed, so one app's scripts can't derive another's
 * secrets, as every app could with Umbrel's seed. Hex, upper case, for basenc.
 */
function entropyPads(seedText: string, id: string): { ipad: string; opad: string } {
  const key = createHmac('sha256', seedText).update(`din-derive-entropy-${id}`).digest();
  const pad = (byte: number) =>
    Buffer.from(Array.from({ length: 64 }, (_, i) => (key[i] ?? 0) ^ byte))
      .toString('hex')
      .toUpperCase();
  return { ipad: pad(0x36), opad: pad(0x5c) };
}

/** What exports.sh gave, by what it was given: sourcing it is a container's start, too slow for every list. */
const exportsCache = new Map<string, { key: string; env: Record<string, string> }>();

/** Its whole environment: Umbrel's variables, then its dependencies' and its own exports.sh, sourced in the sandbox. */
async function serverEnv(id: string, manifest: Manifest): Promise<Record<string, string>> {
  const base = await baseEnv(id, manifest);
  const sources = [...(await dependencyOrder(id, manifest)), id].filter((s) => fs.existsSync(path.join(serverDir(s), 'exports.sh')));
  if (!sources.length) return base;
  const config = sandbox();
  if (!config) throw new Error(NO_SANDBOX);
  const s = await seed();
  const list = sources.map((sid) => ({ id: sid, dir: serverDir(sid), ...entropyPads(s, sid) }));
  const key = createHash('sha256')
    .update(JSON.stringify([base, list.map((x) => x.id), list.map((x) => fs.readFileSync(path.join(x.dir, 'exports.sh'), 'utf8'))]))
    .digest('hex');
  const cached = exportsCache.get(id);
  if (cached && cached.key === key) return { ...base, ...cached.env };
  const env = await runExportsSandboxed(config, { id, dir: serverDir(id), env: base, sources: list });
  exportsCache.set(id, { key, env });
  return { ...base, ...env };
}

/** Write a file in a server's folder, never through a link something in it left there. */
async function writeOwnFile(file: string, text: string): Promise<void> {
  const handle = await fsp.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_NOFOLLOW, 0o644);
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
}

/** Fill in its *.template files, as Umbrel does with envsubst. */
async function renderTemplates(dir: string, env: Record<string, string>): Promise<void> {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.template')) continue;
    const text = await fsp.readFile(path.join(dir, e.name), 'utf8');
    await writeOwnFile(path.join(dir, e.name.slice(0, -'.template'.length)), interpolate(text, env));
  }
}

// ---------------------------------------------------------------------------
// Its compose file as it's run
// ---------------------------------------------------------------------------

function stateDir(id: string): string {
  return path.join(STATE_DIR, id);
}

const COMPOSE_COPY = 'compose.yaml';
/** Where Din writes its compose file as it's run. It was docker-compose.yml before Din named files as the Compose spec does (migrateStateNames). */
const composePath = (id: string) => path.join(stateDir(id), COMPOSE_COPY);
const envPath = (id: string) => path.join(stateDir(id), 'env');

/** A port of a service's, published on 127.0.0.1 whatever it said. */
function localPort(entry: unknown, env: Record<string, string>): unknown {
  if (entry && typeof entry === 'object') return { ...(entry as Json), host_ip: '127.0.0.1' };
  const text = interpolate(String(entry), env);
  const [spec, proto] = text.split('/');
  const parts = spec.split(':');
  let out: string;
  if (parts.length === 1) out = `127.0.0.1::${parts[0]}`;
  else if (parts.length === 2) out = `127.0.0.1:${parts[0]}:${parts[1]}`;
  else out = `127.0.0.1:${parts.slice(-2).join(':')}`;
  return proto ? `${out}/${proto}` : out;
}

function serviceEnv(service: Json, env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = service.environment;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const s = String(item);
      const eq = s.indexOf('=');
      if (eq > 0) out[s.slice(0, eq)] = interpolate(s.slice(eq + 1), env);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Json)) out[k] = interpolate(String(v ?? ''), env);
  }
  return out;
}

interface Proxied {
  service: string;
  port: number;
}

/**
 * What Docker sets in every container's network and Podman doesn't: any user
 * may listen on a port under 1024. (Docker's ping_group_range too, but its
 * range is wider than a rootless container's groups, which Podman refuses.)
 */
const DOCKER_SYSCTLS: Record<string, string> = {
  'net.ipv4.ip_unprivileged_port_start': '0',
};

/** A service's sysctls, a list (`- a=b`) or a map, as a map. */
function sysctlMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const [k, ...v] = String(item).split('=');
      if (k) out[k.trim()] = v.join('=').trim();
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw as Json)) out[k] = String(v);
  }
  return out;
}

/** The user an image runs as (its USER, empty for root), or null before it's been pulled. */
const imageUsers = new Map<string, string>();

async function imageUser(image: string): Promise<string | null> {
  const known = imageUsers.get(image);
  if (known !== undefined) return known;
  const podman = tools().podman;
  if (!podman) return null;
  try {
    const { stdout } = await run(podman, ['image', 'inspect', '--format', '{{.Config.User}}', image]);
    imageUsers.set(image, stdout.trim());
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Write its compose file as Umbrel runs it: app_proxy out, and its target
 * published at the app's port instead; every container named
 * <id>_<service>_1, on Umbrel's network, seeing the user as uid 1000; images
 * with their registry; and every port on 127.0.0.1. A copy of an app has the
 * app's container names in it changed to its own.
 */
async function writeCompose(id: string, manifest: Manifest, env: Record<string, string>): Promise<Proxied | null> {
  const dir = serverDir(id);
  const file = composeFileIn(dir);
  if (!file) throw new Error('It has no compose file.');
  let text = await fsp.readFile(file, 'utf8');
  const app = manifest.id;
  if (app !== id) {
    const escaped = app.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}_([A-Za-z0-9-]+)_1\\b`, 'g'), `${id}_$1_1`);
  }
  const YAML = await yaml();
  const doc = YAML.parse(text) as Json;
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') throw new Error('Its compose file has no services.');
  const services = doc.services as Record<string, Json>;
  delete doc.version;

  // app_proxy: which service, and its port in its container.
  let proxied: Proxied | null = null;
  const proxy = services.app_proxy;
  delete services.app_proxy;
  if (proxy && typeof proxy === 'object') {
    const penv = serviceEnv(proxy, env);
    const host = penv.APP_HOST ?? '';
    const port = Number(penv.APP_PORT);
    const service =
      Object.keys(services).find((s) => host === `${id}_${s}_1` || host === s || host === `${app}_${s}_1`) ??
      Object.entries(services).find(([, s]) => {
        const nets = s.networks as Record<string, Json | null> | undefined;
        const ip = nets && typeof nets === 'object' && !Array.isArray(nets) ? nets.default?.ipv4_address : undefined;
        return typeof ip === 'string' && interpolate(ip, env) === host;
      })?.[0];
    if (service && Number.isInteger(port) && port > 0) proxied = { service, port };
  }

  for (const [name, s] of Object.entries(services)) {
    if (!s || typeof s !== 'object') continue;
    s.container_name = `${id}_${name}_1`;
    if (typeof s.image === 'string') s.image = qualifiedImage(s.image);
    // As on Umbrel, uid 1000 in every container is the user (Umbrel's umbrel
    // user, who owns the app's folder), and root is root. keep-id would also
    // run a container with no user of its own as the user, so its user is
    // said: the compose file's, else its image's, else root, as Docker runs
    // it. Until its image is pulled, which user that is isn't known, so it's
    // left in Podman's rootless mapping (its root the user) until then.
    if (s.userns_mode === undefined && typeof s.network_mode !== 'string') {
      const imageDefault = s.user === undefined && typeof s.image === 'string' ? await imageUser(s.image) : null;
      if (s.user !== undefined || imageDefault !== null) {
        s.userns_mode = 'keep-id:uid=1000,gid=1000';
        if (s.user === undefined) s.user = imageDefault || '0:0';
      }
    }
    if (Array.isArray(s.ports)) s.ports = s.ports.map((p) => localPort(p, env));
    // As under Docker, any user in it may listen on a port under 1024: port
    // 80 in its own network, not this computer's. Not for one in another's
    // network or the host's, where it can't be set.
    if (typeof s.network_mode !== 'string') s.sysctls = { ...DOCKER_SYSCTLS, ...sysctlMap(s.sysctls) };
    for (const key of ['links', 'depends_on'] as const) if (Array.isArray(s[key]) && !(s[key] as unknown[]).length) delete s[key];
  }

  const port = hostPort(id, manifest);
  if (proxied && port) {
    const target = services[proxied.service];
    if (typeof target.network_mode !== 'string') {
      target.ports = [...(Array.isArray(target.ports) ? target.ports : []), `127.0.0.1:${port}:${proxied.port}`];
    }
  }

  doc.networks = { ...((doc.networks as Json | undefined) ?? {}), default: { name: NETWORK, external: true } };
  await writeIfChanged(composePath(id), `# Written by Din (electron/servers.mts) from ${file} each time it starts.\n${YAML.stringify(doc, { lineWidth: 0 })}`);
  return proxied;
}

/** compose's arguments for a server: its project, its folder, its compose file as it's run. */
function composeArgs(id: string): string[] {
  return ['-p', id, '--project-directory', serverDir(id), '-f', composePath(id)];
}

/** What brings its containers up, making them anew if Podman was updated since they were made. */
function upArgs(id: string, t: { podman: string; compose: string; bash: string }): [string, ...string[]] {
  return upCommand({ bash: t.bash, podman: t.podman, compose: [t.compose, ...composeArgs(id)], madeWith: path.join(stateDir(id), 'podman') });
}

/** The compose file as docker-compose reads it, cached until it or the environment changes. */
const resolved = new Map<string, { key: string; project: Json | null; error: string | null }>();

async function resolve(id: string, env: Record<string, string>): Promise<{ project: Json | null; error: string | null }> {
  const key = `${statKey(composePath(id))}|${createHash('sha256').update(JSON.stringify(env)).digest('hex')}`;
  const cached = resolved.get(id);
  if (cached && cached.key === key) return cached;
  const compose = tools().compose;
  let result: { project: Json | null; error: string | null };
  if (!compose) result = { project: null, error: null };
  else {
    try {
      const { stdout } = await run(compose, [...composeArgs(id), 'config', '--format', 'json'], { cwd: serverDir(id), env: composeEnv(env) });
      result = { project: JSON.parse(stdout) as Json, error: null };
    } catch (error) {
      result = { project: null, error: `Its compose file: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  resolved.set(id, { key, ...result });
  return result;
}

function services(project: Json | null): [string, Json][] {
  const s = project?.services;
  return s && typeof s === 'object' ? Object.entries(s as Record<string, Json>) : [];
}

// ---------------------------------------------------------------------------
// A plain compose file as it's run (server-compose.mts)
// ---------------------------------------------------------------------------

/** A compose file's text and what it reads as YAML, cached until it changes. */
const composeTexts = new Map<string, { key: string; text: string; doc: Json | null }>();

async function composeSource(id: string): Promise<{ file: string; text: string; doc: Json | null }> {
  const file = serverComposeFile(id);
  if (!file) throw new Error('It has no compose file.');
  const key = statKey(file);
  const cached = composeTexts.get(file);
  if (cached && cached.key === key) return { file, text: cached.text, doc: cached.doc };
  const text = await fsp.readFile(file, 'utf8');
  let doc: Json | null;
  try {
    const parsed = (await yaml()).parse(text) as unknown;
    doc = parsed && typeof parsed === 'object' ? (parsed as Json) : null;
  } catch {
    doc = null;
  }
  composeTexts.set(file, { key, text, doc });
  return { file, text, doc };
}

/** Its variables, as the file reads them and with what they're set to now (secrets never shown). */
async function settingsOf(id: string): Promise<ServerSetting[]> {
  if (formatOf(id) !== 'compose') return [];
  const { text, doc } = await composeSource(id).catch(() => ({ text: '', doc: null }));
  const set = record(id).settings ?? {};
  return composeVariables(text, doc)
    .filter((v) => !v.secret)
    .map((v) => ({ name: v.name, label: v.label, required: v.required, fallback: v.fallback, value: set[v.name] ?? null }));
}

/** The secrets Din has made a compose server, by variable, for the user to see (an admin password, say). */
async function secretsOf(id: string): Promise<{ name: string; value: string }[]> {
  if (formatOf(id) !== 'compose') return [];
  const { doc } = await composeSource(id).catch(() => ({ doc: null }));
  const out: { name: string; value: string }[] = [];
  for (const name of secretVariables(doc)) {
    const value = await fsp.readFile(path.join(serverHome(id), 'secrets', name), 'utf8').catch(() => null);
    if (value) out.push({ name, value: value.trim() });
  }
  return out;
}

/** A secret Din keeps for a server, made the first time it's asked for. */
async function secretValue(id: string, name: string): Promise<string> {
  const dir = path.join(serverHome(id), 'secrets');
  const file = path.join(dir, name);
  const known = await fsp.readFile(file, 'utf8').catch(() => null);
  if (known) return known.trim();
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(file, randomBytes(24).toString('base64url'), { mode: 0o600, flag: 'wx' }).catch(() => {});
  return (await fsp.readFile(file, 'utf8')).trim();
}

/** The settings it still needs before it can run. */
function missingSettings(settings: ServerSetting[]): ServerSetting[] {
  return settings.filter((s) => s.required && !s.value);
}

/** A placeholder for a setting not made yet, so what the file asks for can be read before it is. */
const UNSET = 'din-unset';

/** Its environment: the settings the user made, and the secrets Din keeps for it. */
async function composeServerEnv(id: string): Promise<Record<string, string>> {
  const { text, doc } = await composeSource(id);
  const set = record(id).settings ?? {};
  const env: Record<string, string> = {};
  for (const v of composeVariables(text, doc)) {
    if (v.secret) env[v.name] = await secretValue(id, v.name);
    else if (set[v.name] !== undefined) env[v.name] = set[v.name];
    else if (v.required) env[v.name] = UNSET;
  }
  return env;
}

/** The ports a compose server publishes, each with its place on this computer (null before it's been run). */
async function composePorts(id: string): Promise<{ port: ComposePort; host: number | null }[]> {
  const { doc } = await composeSource(id).catch(() => ({ doc: null }));
  const services = doc?.services && typeof doc.services === 'object' ? (doc.services as Record<string, Json | null>) : {};
  const env = { ...(record(id).settings ?? {}) };
  const kept = record(id).ports ?? {};
  const out: { port: ComposePort; host: number | null }[] = [];
  for (const [name, s] of Object.entries(services)) {
    for (const entry of Array.isArray(s?.ports) ? s.ports : []) {
      const p = readPort(name, entry, (t) => interpolate(t, env));
      if (p) out.push({ port: p, host: kept[portKey(p)] ?? null });
    }
  }
  return out;
}

/** Where its web page is on this computer, or null. */
async function composeWebPort(id: string): Promise<number | null> {
  const ports = await composePorts(id);
  const web = webPort(ports.map((p) => p.port));
  return web ? (ports.find((p) => p.port === web)?.host ?? null) : null;
}

/**
 * Write a compose server's file as it's run: its ports on 127.0.0.1 at the
 * places Din keeps for them (picked now, the file's own where it's free),
 * its named volumes folders of its own, its images with their registry, and
 * its containers seeing the user as uid 1000, as an Umbrel app's do.
 */
async function writePlainCompose(id: string, env: Record<string, string>): Promise<void> {
  const { file, text } = await composeSource(id);
  const YAML = await yaml();
  const doc = YAML.parse(text) as Json;
  if (!doc || typeof doc !== 'object' || !doc.services || typeof doc.services !== 'object') throw new Error('Its compose file has no services.');
  if (record(id).nostr) {
    const why = unpinned(doc);
    if (why) throw new Error(why);
  }
  delete doc.version;
  delete doc.name;
  const services = doc.services as Record<string, Json>;
  const kept = { ...(record(id).ports ?? {}) };
  let picked = false;
  for (const [name, s] of Object.entries(services)) {
    if (!s || typeof s !== 'object') continue;
    if (typeof s.image === 'string') s.image = qualifiedImage(s.image);
    if (s.userns_mode === undefined && typeof s.network_mode !== 'string') {
      const imageDefault = s.user === undefined && typeof s.image === 'string' ? await imageUser(s.image) : null;
      if (s.user !== undefined || imageDefault !== null) {
        s.userns_mode = 'keep-id:uid=1000,gid=1000';
        if (s.user === undefined) s.user = imageDefault || '0:0';
      }
    }
    if (Array.isArray(s.ports)) {
      const ports: unknown[] = [];
      for (const entry of s.ports) {
        const p = readPort(name, entry, (t) => interpolate(t, env));
        if (!p) {
          ports.push(localPort(entry, env));
          continue;
        }
        const key = portKey(p);
        if (!kept[key]) {
          const wanted = p.published ?? p.target;
          kept[key] = (await choosePort(wanted >= 1024 ? wanted : PICK_FROM, id, Object.values(kept))) ?? PICK_FROM;
          picked = true;
        }
        ports.push(publishedPort(p, kept[key]));
      }
      s.ports = ports;
    }
    if (typeof s.network_mode !== 'string') s.sysctls = { ...DOCKER_SYSCTLS, ...sysctlMap(s.sysctls) };
  }
  if (picked) await keep(id, { ports: kept });
  for (const volume of bindVolumes(doc, (name) => path.join(serverHome(id), 'volumes', name))) {
    await fsp.mkdir(path.join(serverHome(id), 'volumes', volume), { recursive: true });
  }
  await writeIfChanged(composePath(id), `# Written by Din (electron/servers.mts) from ${file} each time it starts.\n${YAML.stringify(doc, { lineWidth: 0 })}`);
}

/** What a server is prepared from: its manifest, environment, templates, compose file. */
interface Prepared {
  manifest: Manifest;
  env: Record<string, string>;
  project: Json | null;
  proxied: Proxied | null;
}

/** Everything it runs from, written again: its environment, templates and compose file, read back as compose reads it. */
async function prepare(id: string): Promise<Prepared> {
  const dir = serverDir(id);
  const { manifest, error, format } = await serverManifest(id);
  if (!manifest) throw new Error(error ?? 'It has no umbrel-app.yml.');
  let env: Record<string, string>;
  let proxied: Proxied | null = null;
  if (format === 'compose') {
    env = await composeServerEnv(id);
    await writePlainCompose(id, env);
  } else {
    env = await serverEnv(id, manifest);
    await renderTemplates(dir, env);
    proxied = await writeCompose(id, manifest, env);
  }
  await writeIfChanged(envPath(id), envFileText(env), 0o600);
  const { project, error: composeError } = await resolve(id, env);
  if (composeError) throw new Error(composeError);
  // Docker makes a missing folder a container binds; Podman doesn't, so
  // the server's own are made first.
  for (const [, s] of services(project)) {
    for (const v of Array.isArray(s.volumes) ? (s.volumes as Json[]) : []) {
      if (v.type === 'bind' && typeof v.source === 'string' && within(dir, v.source) && !fs.existsSync(v.source)) {
        await fsp.mkdir(v.source, { recursive: true }).catch(() => {});
      }
    }
  }
  return { manifest, env, project, proxied };
}

/** The environment it ran with last, for logs and what isn't worth exports.sh again. */
function lastEnv(id: string): Record<string, string> {
  try {
    return parseEnvFile(fs.readFileSync(envPath(id), 'utf8'));
  } catch {
    return {}; // Not run yet.
  }
}

// ---------------------------------------------------------------------------
// What a compose file asks for that needs the user's say-so
// ---------------------------------------------------------------------------

const isRemote = (context: string) => /^(https?|git|ssh):\/\/|^git@|\.git(#.*)?$/.test(context);

function realOrSame(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function risks(id: string, project: Json | null): string[] {
  if (!project) return [];
  const own = [serverDir(id), serverHome(id)];
  const found: string[] = [];
  // Folders outside its own, by who uses them: one inside another the same
  // service is allowed already, as much or more (read-only inside
  // read-only, anything inside read-write), says nothing more: the running
  // system's store path under /nix/store, which would otherwise change with
  // every update and ask again. Writing inside a folder it only reads is
  // still said.
  const outsides: { what: string; real: string; readOnly: boolean; at: number }[] = [];
  const outside = (what: string, p: string, readOnly = false) => {
    const real = realOrSame(p);
    outsides.push({ what, real, readOnly, at: found.length });
    found.push(`${what} uses ${real}, outside its folder`);
  };
  const dir = { within: (p: string) => own.some((d) => within(d, p)) };
  for (const [name, s] of services(project)) {
    const it = `“${name}”`;
    if (s.privileged === true) found.push(`${it} runs privileged, with every capability and device`);
    const netMode = typeof s.network_mode === 'string' ? s.network_mode : '';
    if (netMode === 'host') found.push(`${it} uses this computer’s network directly`);
    if (netMode.startsWith('container:')) found.push(`${it} joins another container’s network (${netMode.slice(10)})`);
    for (const key of ['pid', 'ipc', 'uts', 'cgroup'] as const) {
      if (s[key] === 'host') found.push(`${it} shares this computer’s ${key === 'pid' ? 'processes' : key}`);
    }
    if (s.userns_mode === 'host') found.push(`${it} shares this computer’s user namespace`);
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
      if (v.type === 'bind' && typeof v.source === 'string' && !dir.within(v.source)) outside(it, v.source, v.read_only === true);
    }
    const build = s.build as Json | undefined;
    if (build && typeof build.context === 'string' && !isRemote(build.context) && !dir.within(build.context)) outside(`${it}’s build`, build.context);
    for (const e of Array.isArray(s.env_file) ? s.env_file : []) {
      const p = typeof e === 'string' ? e : String((e as Json).path ?? '');
      if (p && !dir.within(p)) outside(`${it}’s environment`, p);
    }
  }
  for (const [name, v] of Object.entries((project.volumes as Record<string, Json> | undefined) ?? {})) {
    const opts = (v?.driver_opts ?? {}) as Json;
    if (typeof opts.device === 'string' && !dir.within(opts.device)) outside(`The volume “${name}”`, opts.device);
  }
  for (const key of ['secrets', 'configs'] as const) {
    for (const [name, v] of Object.entries((project[key] as Record<string, Json> | undefined) ?? {})) {
      if (typeof v?.file === 'string' && !dir.within(v.file)) outside(`The ${key === 'secrets' ? 'secret' : 'config'} “${name}”`, v.file);
    }
  }
  const covered = new Set(
    outsides
      .filter((o) =>
        outsides.some(
          (other) =>
            other !== o &&
            other.what === o.what &&
            other.real !== o.real &&
            (o.real.startsWith(`${other.real}/`) || other.real === '/') &&
            (!other.readOnly || o.readOnly),
        ),
      )
      .map((o) => o.at),
  );
  return found.filter((_, i) => !covered.has(i));
}

function risksHash(list: string[]): string {
  return createHash('sha256').update(list.join('\n')).digest('hex');
}

function isApproved(id: string, list: string[]): boolean {
  return list.length === 0 || record(id).approved === risksHash(list);
}

/**
 * The folders Umbrel's apps reach the user's files through: its Downloads,
 * and its home of the user's files, here the user's own. A server binding
 * either needs approving, as any folder outside its own does.
 */
async function ensureUserFolders(): Promise<void> {
  const links: [string, string][] = [
    [path.join(UMBREL_ROOT, 'data', 'storage', 'downloads'), path.join(HOME, 'Downloads')],
    [path.join(UMBREL_ROOT, 'home'), HOME],
  ];
  for (const [link, target] of links) {
    if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) continue;
    await fsp.mkdir(path.dirname(link), { recursive: true });
    await fsp.symlink(target, link).catch(() => {});
  }
  await fsp.mkdir(path.join(UMBREL_ROOT, 'tor', 'data'), { recursive: true });
}

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = net.createServer();
    probe.once('error', () => done(true));
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => done(false)));
  });
}

/** The ports other servers take here. */
async function takenPorts(except: string | null): Promise<Set<number>> {
  const taken = new Set<number>();
  for (const id of await serverIds()) {
    if (id === except) continue;
    const rec = record(id);
    for (const port of Object.values(rec.ports ?? {})) taken.add(port);
    if (formatOf(id) !== 'umbrel') continue;
    const { manifest } = await readManifest(serverPath(id));
    const port = manifest ? hostPort(id, manifest) : null;
    if (port) taken.add(port);
  }
  return taken;
}

/** The app's own port when it's free, or one Din picks. */
async function choosePort(wanted: number | null, except: string | null, alsoTaken: number[] = []): Promise<number | null> {
  if (!wanted) return null;
  const taken = await takenPorts(except);
  for (const port of alsoTaken) taken.add(port);
  if (!taken.has(wanted) && !(await portInUse(wanted))) return wanted;
  for (let port = PICK_FROM; port <= PICK_TO; port++) {
    if (!taken.has(port) && !(await portInUse(port))) return port;
  }
  throw new Error('There’s no free port for it.');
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

// ---------------------------------------------------------------------------
// systemd units
// ---------------------------------------------------------------------------

/** A value as systemd reads it in a unit: its specifiers escaped, quoted if it has spaces. */
function unitValue(value: string): string {
  const escaped = value.replace(/%/g, '%%');
  return /[\s"\\]/.test(escaped) ? `"${escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : escaped;
}

/**
 * What the units find programs on: Podman's and docker-compose's folders
 * (Podman finds its helpers itself), then the system's, with NixOS's setuid
 * wrappers (newuidmap, for rootless containers) first.
 */
function unitPath(t: { podman: string; compose?: string }): string {
  const yq = existing(process.env.DIN_YQ);
  const dirs = [path.dirname(t.podman), t.compose ? path.dirname(t.compose) : '', yq ? path.dirname(yq) : '', '/run/wrappers/bin', '/run/current-system/sw/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  return [...new Set(dirs.filter(Boolean))].join(':');
}

let baseReady = false;

/** Podman's API on Din's socket, started by systemd when docker-compose connects to it, and Umbrel's network. */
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
    // As Podman's own podman.service: when it goes, what it started for
    // containers (conmon, and rootlessport, which forwards their ports) stays.
    'KillMode=process',
    'Delegate=yes',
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
  const changedAny = written.some(Boolean);
  if (changedAny) await systemctl('daemon-reload');
  if (changedAny || !baseReady) {
    await systemctl('enable', '--now', SOCKET_UNIT);
    await run(t.podman, networkCreateArgs()).catch(() => {});
    await ensureUserFolders();
  }
  baseReady = true;
  // So servers go on with nobody signed in; DinOS lingers anyway.
  if (!lingering()) {
    const loginctl = which('loginctl');
    if (loginctl) await run(loginctl, ['enable-linger']).catch(() => {});
  }
}

const unitName = (id: string) => `din-server-${id}.service`;

/** What runs a server's hooks for its unit: server-hooks, as this module runs (.mts in development, .mjs built). */
const HOOK_RUNNER = path.join(path.dirname(import.meta.filename), `server-hooks${path.extname(import.meta.filename)}`);

/**
 * Write its unit: Umbrel's network made, its pre-start hook, compose up, its
 * post-start hook; its pre-stop hook, compose stop, its post-stop hook. It
 * comes up after the servers it depends on. A new unit is enabled unless
 * `autostart` says otherwise; an existing one stays as it was.
 */
async function writeUnit(id: string, t: { podman: string; compose: string; bash: string }, deps: string[], autostart?: boolean): Promise<void> {
  await ensureBase(t);
  const dir = serverDir(id);
  const unitFile = path.join(UNIT_DIR, unitName(id));
  const isNew = !fs.existsSync(unitFile);
  const compose = [t.compose, ...composeArgs(id)].map(unitValue).join(' ');
  // Its hooks run in the sandbox, by this module's sibling run with
  // Electron as Node, which reads the sandbox's config Din keeps.
  const config = sandbox();
  if (config) await saveSandboxConfig(config);
  const hooks = HOOKS.filter((hook) => fs.existsSync(path.join(dir, 'hooks', hook)));
  const hookLine = (key: string, hook: Hook) =>
    hooks.includes(hook) ? [`${key}=-${[process.execPath, HOOK_RUNNER, 'hook', STATE_DIR, id, hook].map(unitValue).join(' ')}`] : [];
  const after = deps.map(unitName).join(' ');
  const name = record(id).name ?? (await serverManifest(id)).manifest?.name ?? id;
  const text = [
    '[Unit]',
    `Description=Din server: ${name.replace(/%/g, '%%').replace(/\n/g, ' ')}`,
    `Requires=${SOCKET_UNIT}`,
    `After=${SOCKET_UNIT} network-online.target${after ? ` ${after}` : ''}`,
    `Wants=network-online.target${after ? ` ${after}` : ''}`,
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `WorkingDirectory=${unitValue(dir)}`,
    `EnvironmentFile=${unitValue(envPath(id))}`,
    'Environment=DOCKER_HOST=unix://%t/din-servers/podman.sock',
    `Environment=${unitValue(`PATH=${unitPath(t)}`)}`,
    ...(hooks.length ? ['Environment=ELECTRON_RUN_AS_NODE=1'] : []),
    `ExecStartPre=-${[t.podman, ...networkCreateArgs()].map(unitValue).join(' ')}`,
    ...hookLine('ExecStartPre', 'pre-start'),
    // systemd expands variables in a command, quoted or not, unless their $ is doubled.
    `ExecStart=${upArgs(id, t).map((arg) => unitValue(arg).replaceAll('$', () => '$$')).join(' ')}`,
    ...hookLine('ExecStartPost', 'post-start'),
    ...hookLine('ExecStop', 'pre-stop'),
    `ExecStop=${compose} stop`,
    ...hookLine('ExecStopPost', 'post-stop'),
    'TimeoutStartSec=60min',
    'TimeoutStopSec=3min',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  if (await writeIfChanged(unitFile, text)) await systemctl('daemon-reload');
  if (autostart !== undefined || isNew) await systemctl(autostart === false ? 'disable' : 'enable', unitName(id)).catch(() => {});
}

interface UnitState {
  active: string;
  enabled: boolean;
}

async function unitStates(ids: string[]): Promise<Map<string, UnitState>> {
  const states = new Map<string, UnitState>();
  if (!ids.length || !tools().systemctl) return states;
  const { stdout } = await run(need(tools().systemctl, 'systemd'), ['--user', 'show', '-p', 'Id,ActiveState,UnitFileState', ...ids.map(unitName)]).catch(() => ({ stdout: '' }));
  for (const block of stdout.split('\n\n')) {
    const fields = Object.fromEntries(
      block
        .split('\n')
        .map((l) => l.split('='))
        .filter((kv) => kv.length >= 2)
        .map(([k, ...v]) => [k, v.join('=')]),
    );
    const id = /^din-server-(.+)\.service$/.exec(fields.Id ?? '')?.[1];
    if (id) states.set(id, { active: fields.ActiveState ?? 'inactive', enabled: fields.UnitFileState === 'enabled' });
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
  const errors = lines.filter((l) => /error|denied|not found|failed|invalid|no such/i.test(l));
  const said = (errors.length ? errors : lines).slice(-3).map((l) => l.replace(/^Error response from daemon:\s*/, ''));
  return [...new Set(said)].join('\n') || 'It couldn’t be brought up.';
}

async function unitOf(id: string): Promise<UnitState | undefined> {
  return (await unitStates([id])).get(id);
}

// ---------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------

function parseHealth(text: string): ServerContainer['health'] {
  const m = /\((healthy|unhealthy|starting|health: starting)\)/.exec(text);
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
    const statusText = String(c.Status ?? '');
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
      status: statusText,
      health: parseHealth(statusText),
      ports,
      startedAt: started > 0 ? started * 1000 : null,
    };
    byProject.set(project, [...(byProject.get(project) ?? []), entry]);
  }
  for (const l of byProject.values()) l.sort((a, b) => a.service.localeCompare(b.service));
  return byProject;
}

function stateOf(unit: UnitState | undefined, list: ServerContainer[]): { state: ServerState; containersStopped: boolean } {
  const up = list.filter((c) => c.state === 'running');
  const healthy = up.filter((c) => c.health !== 'unhealthy');
  // Exited by SIGTERM (143), or SIGKILL after the stop timeout (137), is how
  // a container stops when it's stopped, and isn't a failure while nothing
  // is meant to be running.
  const stopping = unit?.active !== 'active' && unit?.active !== 'activating';
  const exitedBadly = list.some((c) => c.state === 'restarting' || (c.state === 'exited' && !/Exited \(0\)/.test(c.status) && !(stopping && /Exited \((143|137)\)/.test(c.status))));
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

const busy = new Map<string, 'installing' | 'updating' | 'removing'>();
/** What went wrong with the last thing Din did to a server outside its unit (installing, updating). */
const lastErrors = new Map<string, string>();
/** What a server's compose file asked for when it was last prepared. */
const lastRisks = new Map<string, string[]>();
const iconCache = new Map<string, { key: string; icon: string | null }>();

/** A local server's icon: a URL its manifest gives, or a picture in its folder that it names. */
function localIcon(dir: string, manifest: Manifest): string | null {
  const url = httpsUrl(manifest.icon);
  if (url) return url;
  const name = manifest.icon && !manifest.icon.includes('..') ? manifest.icon : null;
  if (!name) return null;
  const file = path.join(dir, name);
  const key = statKey(file);
  const cached = iconCache.get(file);
  if (cached && cached.key === key) return cached.icon;
  const type = /\.svg$/i.test(name) ? 'image/svg+xml' : /\.png$/i.test(name) ? 'image/png' : /\.jpe?g$/i.test(name) ? 'image/jpeg' : /\.webp$/i.test(name) ? 'image/webp' : null;
  let icon: string | null = null;
  try {
    if (type && within(dir, file) && fs.statSync(file).size <= 512 * 1024) icon = `data:${type};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    icon = null;
  }
  iconCache.set(file, { key, icon });
  return icon;
}

/** A file's sha256, cached until it changes. */
function fileHash(file: string): string | null {
  const key = statKey(file);
  const cached = hashCache.get(file);
  if (cached && cached.key === key) return cached.hash;
  try {
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    hashCache.set(file, { key, hash });
    return hash;
  } catch {
    return null;
  }
}

async function sourceInfo(id: string, rec: ServerRecord, dir: string): Promise<{ source: ServerSource | null; art: { icon: string | null; gallery: string[] } | null }> {
  const n = rec.nostr;
  if (n) {
    // Whether there's a newer release is the Servers app's to say: it reads relays, main doesn't.
    return {
      source: {
        kind: 'nostr',
        store: `32267:${n.pubkey}:${n.identifier}`,
        storeId: null,
        storeName: 'Nostr',
        app: n.identifier,
        version: n.version,
        latest: null,
        updateAvailable: false,
        detached: !!n.detached,
        modified: fileHash(path.join(dir, NOSTR_COMPOSE_FILE)) !== n.sha256,
        nostr: { pubkey: n.pubkey, identifier: n.identifier, release: n.release, publishedAt: n.publishedAt, sha256: n.sha256 },
      },
      art: n.icon ? { icon: httpsUrl(n.icon), gallery: [] } : null,
    };
  }
  const src = rec.source;
  if (!src) return { source: null, art: null };
  const store = await loadStore(src.store);
  const app = store?.apps.get(src.app) ?? null;
  const latest = app?.manifest.version ?? null;
  const own = (await readManifest(dir)).manifest;
  return {
    source: {
      kind: 'store',
      store: src.store,
      storeId: store?.id || null,
      storeName: store?.name || knownStore(src.store)?.name || src.store,
      app: src.app,
      version: src.version,
      latest,
      updateAvailable: !src.detached && !!app && latest !== src.version,
      detached: !!src.detached,
      modified: filesHash(dir, src.files) !== src.hash,
    },
    art: store && app ? storeArt(store, app.manifest) : store && own ? storeArt(store, { ...own, id: src.app }) : null,
  };
}

async function infoFor(id: string, unit: UnitState | undefined, list: ServerContainer[]): Promise<ServerInfo> {
  const dir = serverDir(id);
  const rec = record(id);
  const { manifest, error: manifestError, format } = await serverManifest(id);
  const m = manifest ?? ({ id, name: id, gallery: [], dependencies: [], implements: [] } as unknown as Manifest);
  const { state, containersStopped } = stateOf(unit, list);
  let error: string | null = manifestError ?? lastErrors.get(id) ?? null;
  if (!error && state === 'failed') error = containersStopped ? 'Its containers stopped.' : await unitError(id);
  const { source, art } = await sourceInfo(id, rec, dir);
  const port = format === 'compose' ? await composeWebPort(id) : manifest ? hostPort(id, manifest) : null;
  const settings = await settingsOf(id);
  const secrets = await secretsOf(id);
  const running = state === 'running' || state === 'degraded';
  const web = port && running ? await answersHttp(port) : null;
  const found = lastRisks.get(id) ?? [];
  const env = m.deterministicPassword ? lastEnv(id) : {};
  const password = m.deterministicPassword ? (env.APP_PASSWORD ?? derive(await seed(), `app-${id}-seed-APP_PASSWORD`)) : m.defaultPassword;
  return {
    id,
    name: rec.name ?? m.name,
    app: m.id,
    tagline: m.tagline,
    description: m.description,
    category: m.category,
    version: m.version,
    developer: m.developer,
    website: m.website,
    icon: art?.icon ?? localIcon(dir, m),
    dir,
    file: rec.compose ?? null,
    local: isLocal(id),
    source,
    state,
    busy: busy.get(id) ?? null,
    containers: list,
    services: [...new Set([...services(resolved.get(id)?.project ?? null).map(([s]) => s), ...list.map((c) => c.service)])],
    port,
    url: port ? `http://localhost:${port}${m.path && m.path.startsWith('/') ? m.path : '/'}` : null,
    web,
    credentials: m.defaultUsername || password ? { username: m.defaultUsername, password: password ?? null } : null,
    dependencies: m.dependencies,
    format,
    settings,
    secrets,
    autostart: unit?.enabled ?? false,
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
// Running them
// ---------------------------------------------------------------------------

/** Run one of its hooks, as Umbrel does: with its environment, and whatever it says, on; in the sandbox, never on this computer. */
async function runHook(id: string, hook: Hook, env: Record<string, string>): Promise<void> {
  const dir = serverDir(id);
  if (!fs.existsSync(path.join(dir, 'hooks', hook))) return;
  const config = sandbox();
  if (!config) {
    console.warn(`[servers] ${id}: its ${hook} hook wasn’t run: ${NO_SANDBOX}`);
    return;
  }
  await runHookSandboxed(config, { id, dir, hook, env: { ...env, APP_DATA_DIR: dir }, compose: fs.existsSync(composePath(id)) ? composePath(id) : null }).then(
    ({ stdout, stderr }) => {
      const said = `${stdout}${stderr}`.trim();
      if (said) console.log(`[servers] ${id}: its ${hook} hook:\n${said.split('\n').slice(-20).join('\n')}`);
    },
    (error: unknown) => console.warn(`[servers] ${id}: its ${hook} hook failed:`, error instanceof Error ? error.message : error),
  );
}

/** Prepare it, and refuse what needs approving. */
async function prepareRunnable(id: string): Promise<Prepared & { deps: string[] }> {
  if (hasScripts(serverDir(id)) && !sandbox()) throw new Error(NO_SANDBOX);
  const prepared = await prepare(id);
  const found = risks(id, prepared.project);
  lastRisks.set(id, found);
  const missing = missingSettings(await settingsOf(id));
  if (missing.length) throw new Error(`It needs settings first: ${missing.map((s) => s.label).join(', ')}.`);
  if (!isApproved(id, found)) throw new Error(`It needs your approval first: ${found.join('; ')}.`);
  return { ...prepared, deps: await dependencyOrder(id, prepared.manifest) };
}

async function start(id: string, autostart?: boolean): Promise<ServerInfo> {
  const t = await ready();
  lastErrors.delete(id);
  const { deps } = await prepareRunnable(id);
  await writeUnit(id, t, deps, autostart);
  // Without waiting: pulling images can take a while, and the list shows it starting.
  await systemctl('start', '--no-block', unitName(id));
  changed();
  return info(id);
}

async function stop(id: string): Promise<ServerInfo> {
  const t = await ready();
  lastErrors.delete(id);
  const unit = await unitOf(id);
  await systemctl('stop', '--no-block', unitName(id)).catch(() => {});
  await systemctl('reset-failed', unitName(id)).catch(() => {});
  // Containers brought up some other way stop too.
  if (unit?.active !== 'active' && unit?.active !== 'deactivating' && fs.existsSync(composePath(id))) {
    void run(t.compose, [...composeArgs(id), 'stop'], { cwd: serverDir(id), env: composeEnv(lastEnv(id)), timeout: 5 * 60_000 })
      .catch(() => {})
      .finally(changed);
  }
  changed();
  return info(id);
}

async function restart(id: string): Promise<ServerInfo> {
  const t = await ready();
  lastErrors.delete(id);
  const { deps } = await prepareRunnable(id);
  await writeUnit(id, t, deps);
  await systemctl('restart', '--no-block', unitName(id));
  changed();
  return info(id);
}

/** Do something long to a server in the background, its state `busy` while it does. */
function inBackground(id: string, what: 'installing' | 'updating' | 'removing', job: () => Promise<void>, failure: string): void {
  busy.set(id, what);
  lastErrors.delete(id);
  changed();
  void job()
    .catch((error: unknown) => lastErrors.set(id, `${failure}: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => {
      busy.delete(id);
      changed();
    });
}

/** Pull its images, write its unit, and bring it up, waiting for it. */
async function pullAndStart(id: string, prepared: Prepared & { deps: string[] }, autostart?: boolean): Promise<void> {
  const t = await ready();
  await ensureBase(t);
  await run(t.compose, [...composeArgs(id), 'pull', '--ignore-buildable'], { cwd: serverDir(id), env: composeEnv(prepared.env), timeout: LONG_MS });
  // Again, now its images say which user each runs as.
  await prepare(id);
  await writeUnit(id, t, prepared.deps, autostart);
  await systemctl('start', unitName(id));
}

/**
 * Bring a new server up, in the background, unless it needs settings or
 * approving first: then it waits, stopped, saying so. `after` runs once it's up.
 */
async function startNew(id: string, autostart: boolean | undefined, failure: string, after?: (prepared: Prepared) => Promise<void>): Promise<ServerInfo> {
  let prepared: Prepared;
  try {
    prepared = await prepare(id);
  } catch (error) {
    lastErrors.set(id, error instanceof Error ? error.message : String(error));
    changed();
    return info(id);
  }
  const found = risks(id, prepared.project);
  lastRisks.set(id, found);
  if (!isApproved(id, found) || missingSettings(await settingsOf(id)).length) {
    changed();
    return info(id);
  }
  const deps = await dependencyOrder(id, prepared.manifest);
  inBackground(
    id,
    'installing',
    async () => {
      await pullAndStart(id, { ...prepared, deps }, autostart);
      await after?.(prepared);
    },
    failure,
  );
  return info(id);
}

/** Settings as the user gave them, kept to the variables the file reads (secrets aren't the user's to set). */
function cleanSettings(raw: unknown, variables: ComposeVariable[], before: Record<string, string> = {}): Record<string, string> {
  if (raw === undefined) return before;
  if (!raw || typeof raw !== 'object') throw new Error('Settings are names and values.');
  const known = new Map(variables.filter((v) => !v.secret).map((v) => [v.name, v]));
  const out = { ...before };
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!known.has(name)) throw new Error(`It has no setting called ${name}.`);
    if (value === null || value === '') {
      delete out[name];
      continue;
    }
    if (typeof value !== 'string' || value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error(`${known.get(name)!.label} is one line of text.`);
    out[name] = value;
  }
  return out;
}

/** A release from the Servers app, checked: what it says is only ever shown, and its file is checked against `sha256`. */
function checkRelease(raw: unknown): NostrServerRelease {
  const r = (raw && typeof raw === 'object' ? raw : {}) as NostrServerRelease;
  const hex = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  if (!hex(r.pubkey) || !hex(r.release?.id) || !hex(r.asset?.sha256)) throw new Error('That isn’t a release of a server app.');
  const identifier = text(r.identifier, 256);
  if (!identifier) throw new Error('That release names no app.');
  const urls = (Array.isArray(r.asset.urls) ? r.asset.urls : []).map(httpsUrl).filter((u): u is string => !!u).slice(0, 10);
  if (!urls.length) throw new Error('That release says nowhere its file can be fetched from over https.');
  const createdAt = Number(r.release.createdAt);
  return {
    pubkey: r.pubkey,
    identifier,
    name: text(r.name, 128) ?? identifier,
    summary: text(r.summary, 512),
    description: text(r.description, 20_000),
    icon: httpsUrl(r.icon),
    website: httpsUrl(r.website),
    repository: text(r.repository, 512),
    release: { id: r.release.id, version: text(r.release.version, 64) ?? String(createdAt), createdAt: Number.isSafeInteger(createdAt) ? createdAt : 0 },
    asset: { id: hex(r.asset.id) ? r.asset.id : r.release.id, sha256: r.asset.sha256, size: Number(r.asset.size) || 0, urls },
  };
}

function nostrRecord(r: NostrServerRelease): NostrRecord {
  return {
    pubkey: r.pubkey,
    identifier: r.identifier,
    name: r.name,
    summary: r.summary,
    description: r.description,
    icon: r.icon,
    website: r.website,
    repository: r.repository,
    version: r.release.version,
    release: r.release.id,
    publishedAt: r.release.createdAt,
    sha256: r.asset.sha256,
  };
}

/** A release's compose file, from the first of its URLs that gives the file its publisher signed the hash of. */
async function fetchComposeFile(r: NostrServerRelease): Promise<{ text: string; doc: Json }> {
  if (r.asset.size > MAX_COMPOSE_BYTES) throw new Error('Its compose file is too big to be one.');
  const problems: string[] = [];
  for (const url of r.asset.urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (Number(res.headers.get('content-length') ?? 0) > MAX_COMPOSE_BYTES) throw new Error('it’s too big');
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_COMPOSE_BYTES) throw new Error('it’s too big');
      if (createHash('sha256').update(bytes).digest('hex') !== r.asset.sha256) throw new Error('it isn’t the file that was published (its hash differs)');
      const text = bytes.toString('utf8');
      const doc = (await yaml()).parse(text) as unknown;
      if (!doc || typeof doc !== 'object') throw new Error('it isn’t a compose file');
      const why = unpinned(doc as Json);
      if (why) throw new Error(why);
      return { text, doc: doc as Json };
    } catch (error) {
      problems.push(`${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Its compose file couldn’t be fetched. ${problems.join('; ')}`);
}

/** Install an app published on Nostr: its compose file fetched and checked, then brought up unless it needs settings or approving. */
async function installNostr(req: InstallRequest): Promise<ServerInfo> {
  const r = checkRelease(req.nostr);
  await ready();
  const { text, doc } = await fetchComposeFile(r);
  const others = Object.entries(await readRecords()).filter(([, rec]) => rec.nostr?.pubkey === r.pubkey && rec.nostr.identifier === r.identifier);
  if (others.length && !req.copy) throw new Error(`${r.name} is installed already.`);
  if (others.length && !composeCopies(text)) throw new Error(`${r.name} can’t be installed twice on one computer.`);
  const settings = cleanSettings(req.settings, composeVariables(text, doc));
  const id = await freeId(r.identifier.split('.').filter(Boolean).pop() ?? r.identifier);
  const name = typeof req.name === 'string' && req.name.trim() ? req.name.trim().slice(0, 64) : others.length ? `${r.name} ${others.length + 1}` : undefined;
  try {
    await makeServer(id, { name, nostr: nostrRecord(r), settings: Object.keys(settings).length ? settings : undefined });
    await fsp.mkdir(serverPath(id), { recursive: true });
    await fsp.writeFile(path.join(serverPath(id), NOSTR_COMPOSE_FILE), text, { mode: 0o644 });
  } catch (error) {
    await fsp.rm(serverHome(id), { recursive: true, force: true });
    throw error;
  }
  return startNew(id, req.autostart, 'Installing it failed');
}

async function install(raw: unknown): Promise<ServerInfo> {
  const req = (raw && typeof raw === 'object' ? raw : {}) as InstallRequest;
  if (req.nostr) return installNostr(req);
  if (typeof req.store !== 'string' || typeof req.app !== 'string') throw new Error('Which app, from which store?');
  await ready();
  if (!storeUrls().includes(req.store)) throw new Error('There’s no such store.');
  const store = await loadStore(req.store);
  const app = store?.apps.get(req.app);
  if (!store || !app) throw new Error(`The store has no app “${req.app}”.`);
  if (hasScripts(app.dir) && !sandbox()) throw new Error(`${app.manifest.name} can’t be installed here. ${NO_SANDBOX}`);
  const others = Object.entries(await readRecords()).filter(([, r]) => r.source?.app === req.app && r.source?.store === req.store);
  if (others.length && !req.copy) throw new Error(`${app.manifest.name} is installed already.`);
  if (others.length && !canCopy(app.dir)) throw new Error(`${app.manifest.name} can’t be installed twice on one computer.`);
  for (const dep of app.manifest.dependencies) {
    if (!(await serverFor(dep))) {
      const name = (await loadedStores()).map((s) => s.apps.get(dep)?.manifest.name).find(Boolean) ?? dep;
      throw new Error(`${app.manifest.name} needs ${name} installed first.`);
    }
  }
  const id = await freeId(app.manifest.id);
  const dir = serverPath(id);
  const files = await storeFiles(app.dir);
  try {
    await makeServer(id, {});
    await fsp.mkdir(dir, { recursive: true });
    await copyStoreFiles(app.dir, dir, files);
    await linkUmbrelAppData(id);
    const port = await choosePort(app.manifest.port, id);
    const name = typeof req.name === 'string' && req.name.trim() ? req.name.trim().slice(0, 64) : others.length ? `${app.manifest.name} ${others.length + 1}` : undefined;
    await keep(id, {
      name,
      port: port && port !== app.manifest.port ? port : undefined,
      source: { store: req.store, app: req.app, version: app.manifest.version, commit: store.commit, files, hash: filesHash(dir, files) },
    });
  } catch (error) {
    await fsp.rm(path.join(UMBREL_APP_DATA, id), { force: true });
    await fsp.rm(serverHome(id), { recursive: true, force: true });
    throw error;
  }
  await runHook(id, 'pre-install', await baseEnv(id, app.manifest));
  return startNew(id, req.autostart, 'Installing it failed', (prepared) => runHook(id, 'post-install', prepared.env));
}

/** What a compose file of the user's is called when it says nothing of itself: its own name, or its folder's for a standard one (compose.yaml). */
function fileName(file: string): string {
  const base = path.basename(file);
  return COMPOSE_FILES.includes(base) ? path.basename(path.dirname(file)) : base.replace(/\.ya?ml$/i, '');
}

/** A picture a compose file's x-metadata names, as publishing it uploads it: an https URL as it is, or a file in its folder. */
function publishablePicture(folder: string, ref: string): PublishablePicture | string | null {
  const url = httpsUrl(ref);
  if (url) return url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || path.isAbsolute(ref)) return null;
  const file = realOrSame(path.resolve(folder, ref));
  const mime = /\.svg$/i.test(file) ? 'image/svg+xml' : /\.png$/i.test(file) ? 'image/png' : /\.jpe?g$/i.test(file) ? 'image/jpeg' : /\.webp$/i.test(file) ? 'image/webp' : null;
  if (!mime || !within(realOrSame(folder), file)) return null;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 8 * 1024 * 1024) return null;
  return { name: path.basename(file), mime, data: new Uint8Array(fs.readFileSync(file)) };
}

/**
 * A compose file of the user's as publishing it on Nostr needs it: its
 * text, what its x-metadata says, the pictures that names, and why it
 * can't be published, if it can't (an image not named by its digest,
 * something built, something it reads from files beside it).
 */
async function publishable(raw: unknown): Promise<PublishableServer> {
  if (typeof raw !== 'string' || !path.isAbsolute(raw)) throw new Error('Which compose file?');
  const picked = realOrSame(raw);
  const stat = fs.statSync(picked, { throwIfNoEntry: false });
  if (stat?.isDirectory()) throw new Error('That’s a folder: give the compose file in it (its compose.yaml, say).');
  if (!stat?.isFile()) throw new Error('There’s no compose file there.');
  const file = picked;
  if (fs.statSync(file).size > MAX_COMPOSE_BYTES) throw new Error('That compose file is too big to publish.');
  const text = await fsp.readFile(file, 'utf8');
  let doc: Json | null = null;
  let problem: string | null = null;
  try {
    const parsed = (await yaml()).parse(text) as unknown;
    doc = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : null;
  } catch (error) {
    problem = `It isn’t YAML: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!doc && !problem) problem = 'It isn’t a compose file.';
  if (doc) problem = unpinned(doc) ?? standalone(doc);
  const meta = composeMetadata(doc);
  const folder = path.dirname(file);
  const project = typeof doc?.name === 'string' && doc.name.trim() ? doc.name.trim() : null;
  return {
    file,
    text,
    problem,
    name: meta.name ?? project ?? fileName(file),
    project,
    summary: meta.summary ?? null,
    description: meta.description ?? null,
    categories: meta.categories ?? [],
    url: meta.url ?? null,
    repository: meta.repository ?? null,
    license: meta.license ?? null,
    icon: meta.icon ? publishablePicture(folder, meta.icon) : null,
    images: (meta.images ?? []).map((i) => publishablePicture(folder, i)).filter((i): i is PublishablePicture | string => i !== null),
  };
}

/**
 * Run a compose file of the user's as a server, where it is: its folder is
 * where its relative paths are, as compose has it. It's a file, never a
 * folder to look in. It's run as plain compose whatever is beside it: an umbrel-app.yml, its exports.sh
 * and hooks are never read.
 */
async function addFile(raw: unknown): Promise<ServerInfo> {
  const req = (raw && typeof raw === 'object' ? raw : {}) as AddFileRequest;
  if (typeof req.path !== 'string' || !path.isAbsolute(req.path)) throw new Error('Which compose file?');
  await ready();
  const picked = realOrSame(req.path);
  const stat = fs.statSync(picked, { throwIfNoEntry: false });
  if (!stat) throw new Error('There’s nothing there.');
  if (stat.isDirectory()) throw new Error('That’s a folder: give the compose file in it (its compose.yaml, say).');
  if (!stat.isFile()) throw new Error('That isn’t a file.');
  const file = picked;
  if (!/\.ya?ml$/i.test(file)) throw new Error('A compose file is YAML (.yaml or .yml).');
  const folder = path.dirname(file);
  if (within(ROOT, folder)) throw new Error('That file is one of Din’s own.');
  if (folder === HOME || within(folder, HOME)) throw new Error('A compose file’s folder is where its relative paths are, and that can’t be your home folder: put it in a folder of its own.');
  for (const id of await serverIds()) if (record(id).compose && realOrSame(record(id).compose as string) === file) throw new Error('That compose file is a server already.');
  const id = await freeId(fileName(file));
  try {
    const name = typeof req.name === 'string' && req.name.trim() ? req.name.trim().slice(0, 64) : undefined;
    await makeServer(id, { compose: file, name });
  } catch (e) {
    await fsp.rm(serverHome(id), { recursive: true, force: true });
    throw e;
  }
  return startNew(id, req.autostart, 'Starting it failed');
}

/**
 * Update it. Linked to a store with another version there: the store's
 * files copied over its own (refused if they were changed since, unless
 * `replaceChanges`), its images pulled, and it brought up again around its
 * update hooks. Otherwise: its images pulled again and what changed recreated.
 */
async function update(id: string, raw: unknown): Promise<ServerInfo> {
  const opts = (raw && typeof raw === 'object' ? raw : {}) as ServerUpdateOptions;
  const t = await ready();
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  if (opts.nostr) return updateNostr(id, opts.nostr, opts.replaceChanges === true);
  const rec = record(id);
  const dir = serverDir(id);
  const src = rec.source;
  const store = src && !src.detached ? await loadStore(src.store) : null;
  const app = src && store ? store.apps.get(src.app) : undefined;
  if (src && app && app.manifest.version !== src.version) {
    if (filesHash(dir, src.files) !== src.hash && !opts.replaceChanges) {
      throw new Error('Its files were changed since it was installed. Update with replaceChanges to replace them with the store’s, or detach it from the store to keep them.');
    }
    const before = await prepareRunnable(id).catch(() => null);
    inBackground(
      id,
      'updating',
      async () => {
        const env = before?.env ?? lastEnv(id);
        await runHook(id, 'pre-update', env);
        await systemctl('stop', unitName(id)).catch(() => {});
        // What it had, kept beside its state until the next update.
        const previous = path.join(stateDir(id), 'previous');
        await fsp.rm(previous, { recursive: true, force: true });
        for (const f of src.files) {
          if (!noLinksIn(dir, f) || !fs.lstatSync(path.join(dir, f), { throwIfNoEntry: false })?.isFile()) continue;
          await fsp.mkdir(path.dirname(path.join(previous, f)), { recursive: true });
          await fsp.copyFile(path.join(dir, f), path.join(previous, f));
        }
        const files = await storeFiles(app.dir);
        for (const f of src.files) if (!files.includes(f) && noLinksIn(dir, path.dirname(f))) await fsp.rm(path.join(dir, f), { force: true });
        await copyStoreFiles(app.dir, dir, files);
        await keep(id, { source: { ...src, version: app.manifest.version, commit: store!.commit, files, hash: filesHash(dir, files) } });
        const prepared = await prepareRunnable(id);
        await pullAndStart(id, prepared);
        await runHook(id, 'post-update', prepared.env);
      },
      'Updating it failed',
    );
    return info(id);
  }
  const prepared = await prepareRunnable(id);
  inBackground(
    id,
    'updating',
    async () => {
      const env = { cwd: dir, env: composeEnv(prepared.env), timeout: LONG_MS };
      await ensureBase(t);
      await run(t.compose, [...composeArgs(id), 'pull', '--ignore-buildable'], env);
      if (services(prepared.project).some(([, s]) => s.build)) await run(t.compose, [...composeArgs(id), 'build', '--pull'], env);
      imageUsers.clear();
      await prepare(id);
      await writeUnit(id, t, prepared.deps);
      const unit = await unitOf(id);
      if (unit?.active === 'active') {
        const [file, ...args] = upArgs(id, t);
        await run(file, args, env);
      }
    },
    'Updating it failed',
  );
  return info(id);
}

/**
 * Update a server from Nostr to a newer release of its app, by the same
 * publisher: its compose file fetched and checked, the one it had kept beside
 * its state, and it brought up again with its volumes, secrets and settings.
 */
async function updateNostr(id: string, raw: unknown, replaceChanges: boolean): Promise<ServerInfo> {
  const rec = record(id);
  const n = rec.nostr;
  if (!n) throw new Error('It isn’t from Nostr.');
  if (n.detached) throw new Error('It’s detached: it gets no more releases.');
  const r = checkRelease(raw);
  if (r.pubkey !== n.pubkey || r.identifier !== n.identifier) throw new Error('That’s another app’s release.');
  if (r.asset.sha256 === n.sha256) throw new Error('It’s that release already.');
  const file = path.join(serverPath(id), NOSTR_COMPOSE_FILE);
  if (fileHash(file) !== n.sha256 && !replaceChanges) {
    throw new Error('Its compose file was changed since it was installed. Update with replaceChanges to replace it with the release’s, or detach it to keep it.');
  }
  const { text } = await fetchComposeFile(r);
  inBackground(
    id,
    'updating',
    async () => {
      await systemctl('stop', unitName(id)).catch(() => {});
      const previous = path.join(stateDir(id), 'previous');
      await fsp.rm(previous, { recursive: true, force: true });
      await fsp.mkdir(previous, { recursive: true });
      if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) await fsp.copyFile(file, path.join(previous, NOSTR_COMPOSE_FILE));
      await writeFileAtomic(file, text);
      await keep(id, { nostr: nostrRecord(r) });
      const prepared = await prepareRunnable(id);
      await pullAndStart(id, prepared);
    },
    'Updating it failed',
  );
  return info(id);
}

async function detach(id: string): Promise<ServerInfo> {
  const rec = record(id);
  if (rec.nostr) await keep(id, { nostr: { ...rec.nostr, detached: true } });
  else if (rec.source) await keep(id, { source: { ...rec.source, detached: true } });
  else throw new Error('It isn’t from a store or Nostr.');
  changed();
  return info(id);
}

async function configure(id: string, raw: unknown): Promise<ServerInfo> {
  if (!raw || typeof raw !== 'object') throw new Error('Nothing to change');
  const patch = raw as ServerPatch;
  if ('autostart' in patch && typeof patch.autostart !== 'boolean') throw new Error('Starting with the computer is on or off.');
  if ('settings' in patch) {
    if (formatOf(id) !== 'compose') throw new Error('It has no settings of its own: an Umbrel app is set up in its own pages.');
    const { text, doc } = await composeSource(id);
    const settings = cleanSettings(patch.settings, composeVariables(text, doc), record(id).settings ?? {});
    await keep(id, { settings: Object.keys(settings).length ? settings : undefined });
  }
  if ('name' in patch) {
    const name = typeof patch.name === 'string' ? patch.name.replace(/\s+/g, ' ').trim() : '';
    if (name.length > 64) throw new Error('A name is at most 64 characters.');
    const own = (await serverManifest(id)).manifest?.name;
    await keep(id, { name: name && name !== own ? name : undefined });
  }
  if ('autostart' in patch) {
    const t = await ready();
    const prepared = await prepare(id);
    await writeUnit(id, t, await dependencyOrder(id, prepared.manifest), patch.autostart === true);
  }
  changed();
  return info(id);
}

async function approve(id: string): Promise<ServerInfo> {
  const { project } = await prepare(id);
  const found = risks(id, project);
  lastRisks.set(id, found);
  await keep(id, { approved: found.length ? risksHash(found) : undefined });
  changed();
  return info(id);
}

async function logs(id: string, raw: unknown): Promise<string> {
  const t = await ready();
  const options = (raw && typeof raw === 'object' ? raw : {}) as ServerLogOptions;
  const tail = Math.min(5000, Math.max(1, Number.isInteger(options.tail) ? options.tail! : 200));
  await ensureBase(t);
  let out = '';
  if (fs.existsSync(composePath(id))) {
    const args = [...composeArgs(id), 'logs', '--no-color', '--tail', String(tail)];
    if (options.service !== undefined) {
      if (typeof options.service !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(options.service)) throw new Error('It has no such service.');
      args.push(options.service);
    }
    const { stdout, stderr } = await run(t.compose, args, { cwd: serverDir(id), env: composeEnv(lastEnv(id)), timeout: QUICK_MS });
    out = stdout || stderr;
  }
  // What went wrong starting it, which its containers' logs don't have.
  const unit = await unitOf(id);
  if ((unit?.active === 'failed' || unit?.active === 'activating') && t.journalctl) {
    const { stdout: journal } = await run(t.journalctl, ['--user', '-u', unitName(id), '-n', String(Math.min(tail, 200)), '-o', 'short-iso', '--no-pager']).catch(() => ({ stdout: '' }));
    return [journal.trim(), out.trim()].filter(Boolean).join('\n\n');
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
  const running = ((await containers()).get(id) ?? []).filter((c) => c.state === 'running');
  if (!running.length) return [];
  const { stdout } = await run(t.podman, ['stats', '--no-stream', '--format', 'json', ...running.map((c) => c.id)]).catch(() => ({ stdout: '[]' }));
  let raw: Json[];
  try {
    raw = JSON.parse(stdout) as Json[];
  } catch {
    raw = [];
  }
  return raw.map((s) => {
    const c = running.find((x) => s.id && x.id.startsWith(String(s.id).slice(0, 12)));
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

/**
 * Remove it: its unit, its containers (and, for a store's app, its volumes),
 * and its folder to the Trash; a folder of the user's own stays where it
 * is, and only Din's link to it goes.
 */
async function remove(id: string): Promise<void> {
  const t = await ready();
  if (busy.has(id)) throw new Error('Din is already doing something to it.');
  for (const other of await serverIds()) {
    if (other === id) continue;
    const { manifest } = await serverManifest(other);
    if (!manifest?.dependencies.length) continue;
    const deps = await dependencyOrder(other, manifest).catch((): string[] => []);
    if (deps.includes(id)) throw new Error(`${record(other).name ?? manifest.name} depends on it: remove that first.`);
  }
  busy.set(id, 'removing');
  changed();
  try {
    const local = isLocal(id);
    const env = lastEnv(id);
    await runHook(id, 'pre-uninstall', env);
    const unit = path.join(UNIT_DIR, unitName(id));
    await systemctl('disable', '--now', unitName(id)).catch(() => {});
    await systemctl('reset-failed', unitName(id)).catch(() => {});
    if (fs.existsSync(unit)) {
      await fsp.rm(unit, { force: true });
      await systemctl('daemon-reload').catch(() => {});
    }
    if (fs.existsSync(composePath(id))) {
      await ensureBase(t);
      // Its images too, unless another server's containers use them.
      await run(t.compose, [...composeArgs(id), 'down', '--remove-orphans', '--rmi', 'all', ...(local ? [] : ['--volumes'])], { cwd: serverDir(id), env: composeEnv(env), timeout: 10 * 60_000 }).catch(() => {});
    }
    // What containers wrote as a user of their own (postgres's 999, say) is
    // a subordinate uid's here, which the user couldn't delete from the
    // Trash or change in their folder: it's theirs again.
    for (const dir of [serverDir(id), serverHome(id)]) await run(t.podman, ['unshare', 'chown', '-R', '0:0', dir], { timeout: 10 * 60_000 }).catch(() => {});
    await fsp.rm(path.join(UMBREL_APP_DATA, id), { force: true });
    if (local) await fsp.unlink(serverPath(id)).catch(() => {});
    // Its folder to the Trash, with what it kept; one with nothing but Din's record of it just goes.
    const left = await fsp.readdir(serverHome(id)).catch((): string[] => []);
    if (left.every((f) => f === RECORD_FILE)) await fsp.rm(serverHome(id), { recursive: true, force: true });
    else await trash(serverHome(id));
    await fsp.rm(stateDir(id), { recursive: true, force: true });
    resolved.delete(id);
    lastErrors.delete(id);
    lastRisks.delete(id);
  } finally {
    busy.delete(id);
    changed();
  }
}

/**
 * Write each server's unit again, once Din starts: what's in it of Din's
 * own (Electron, the hook runner, Podman) moves with an update, and a unit
 * from before hooks ran in the sandbox would run them on this computer.
 * Whether it starts with the computer stays as it was.
 */
async function refreshUnits(): Promise<void> {
  const ids = (await serverIds()).filter((id) => fs.existsSync(path.join(UNIT_DIR, unitName(id))));
  if (!ids.length) return;
  const t = await ready();
  for (const id of ids) {
    const { manifest } = await serverManifest(id);
    if (!manifest) continue;
    try {
      // A server moved to where it is now runs from there: its environment and compose file written again first.
      if (migrated) await prepare(id);
      await writeUnit(id, t, await dependencyOrder(id, manifest));
    } catch (error) {
      console.warn(`[servers] ${id}: its unit couldn’t be written again:`, error instanceof Error ? error.message : error);
    }
  }
}

/** Read what each server asks for once, so the list knows which need approving before they're started. */
async function primeRisks(): Promise<void> {
  if (!tools().compose) return;
  for (const id of await serverIds()) {
    if (lastRisks.has(id)) continue;
    try {
      const { project } = await prepare(id);
      lastRisks.set(id, risks(id, project));
    } catch (error) {
      if (!lastErrors.has(id)) lastErrors.set(id, error instanceof Error ? error.message : String(error));
    }
  }
}

// ---------------------------------------------------------------------------
// Servers kept as they were before each had a folder of its own
// ---------------------------------------------------------------------------

/** Whether servers were moved to where they are now since Din started: their units and compose files are written again. */
let migrated = false;

/**
 * Until December 2026 the servers' folder was Umbrel's $UMBREL_ROOT: each
 * server app-data/<id> (a link for a folder of the user's), Din's records of
 * them all in servers.json, and the stores' clones in app-stores/. Each
 * server's folder moves, by renaming it, to <id>/app with its record beside
 * it (what its running containers bind follows it); Umbrel's seed, links
 * and Tor folder to .umbrel/; the clones to the cache. A server whose new
 * folder is taken stays behind in .app-data-moving/ and is said so.
 */
async function migrate(): Promise<void> {
  const old = path.join(ROOT, 'app-data');
  const moving = path.join(ROOT, '.app-data-moving');
  if (!fs.existsSync(old) && !fs.existsSync(moving)) return;
  if (fs.existsSync(old)) await fsp.rename(old, moving);
  await fsp.mkdir(UMBREL_ROOT, { recursive: true });
  for (const name of ['db', 'data', 'home', 'tor']) {
    const from = path.join(ROOT, name);
    const to = path.join(UMBREL_ROOT, name);
    if (fs.lstatSync(from, { throwIfNoEntry: false }) && !fs.lstatSync(to, { throwIfNoEntry: false })) await fsp.rename(from, to);
  }
  const oldStores = path.join(ROOT, 'app-stores');
  if (fs.existsSync(oldStores)) {
    await fsp.mkdir(path.dirname(STORES_DIR), { recursive: true });
    await fsp.rename(oldStores, STORES_DIR).catch(() => fsp.rm(oldStores, { recursive: true, force: true }));
  }
  const recordsFile = path.join(ROOT, 'servers.json');
  let records: Record<string, ServerRecord>;
  try {
    records = JSON.parse(await fsp.readFile(recordsFile, 'utf8')) as Record<string, ServerRecord>;
  } catch {
    records = {};
  }
  for (const e of await fsp.readdir(moving, { withFileTypes: true })) {
    const id = e.name;
    if (!ID.test(id)) continue;
    if (fs.lstatSync(serverHome(id), { throwIfNoEntry: false })) {
      console.warn(`[servers] ${id} wasn’t moved: ${serverHome(id)} is taken. It’s in ${moving}.`);
      continue;
    }
    await fsp.mkdir(serverHome(id));
    await fsp.rename(path.join(moving, id), serverPath(id));
    await writeFileAtomic(recordFile(id), `${JSON.stringify(records[id] ?? {}, null, 2)}\n`, 0o600);
    await linkUmbrelAppData(id);
    migrated = true;
  }
  if (!(await fsp.readdir(moving)).length) await fsp.rmdir(moving);
  if (fs.existsSync(recordsFile)) await fsp.rename(recordsFile, path.join(UMBREL_ROOT, 'servers.json.before-move'));
}

/**
 * A folder of the user's run as a plain compose server, from before servers
 * were compose files: <id>/app, a link to the folder, becomes the record's
 * `compose`, the folder's compose file. It's the same file in the same
 * folder, so what was approved still is. An Umbrel app's folder stays a
 * link.
 */
async function migrateFolders(): Promise<void> {
  for (const id of await serverIds()) {
    if (record(id).compose || !fs.lstatSync(serverPath(id), { throwIfNoEntry: false })?.isSymbolicLink()) continue;
    const folder = realOrSame(serverPath(id));
    if (fs.existsSync(path.join(folder, MANIFEST))) continue;
    const file = composeFileIn(folder);
    if (!file) continue;
    await keep(id, { compose: file });
    await fsp.unlink(serverPath(id));
  }
}

/**
 * Din's copy of each server's compose file, as it's run, was
 * docker-compose.yml in its state folder; it's compose.yaml, the Compose
 * spec's name. The copy is renamed and its unit pointed at it, so one that
 * starts with the computer, or is stopped before Din writes its unit again,
 * finds it.
 */
async function migrateStateNames(): Promise<void> {
  const OLD = 'docker-compose.yml';
  let reload = false;
  for (const id of await serverIds()) {
    const old = path.join(stateDir(id), OLD);
    if (!fs.existsSync(old)) continue;
    if (fs.existsSync(composePath(id))) await fsp.rm(old, { force: true });
    else await fsp.rename(old, composePath(id));
    const unitFile = path.join(UNIT_DIR, unitName(id));
    const text = await fsp.readFile(unitFile, 'utf8').catch(() => null);
    if (text?.includes(old)) {
      await writeFileAtomic(unitFile, text.split(old).join(composePath(id)));
      reload = true;
    }
  }
  if (reload) await systemctl('daemon-reload');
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

  const moved = migrate().then(migrateFolders).then(migrateStateNames).catch((error: unknown) => console.warn('[servers] moving servers to folders of their own failed:', error instanceof Error ? error.message : error));
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(`servers:${channel}`, async (event, ...args: unknown[]) => {
      assertShellSender(event);
      await moved;
      return fn(...args);
    });

  setTimeout(() => void moved.then(refreshUnits).catch(() => {}), 15_000);

  let primed: Promise<void> | null = null;
  handle('status', () => status());
  handle('list', async () => {
    primed ??= primeRisks().catch(() => {});
    await primed;
    const servers = await list();
    lastPushed = JSON.stringify(servers);
    return servers;
  });
  handle('catalog', (refresh) => catalog(refresh));
  handle('stores', () => storeInfos());
  handle('addStore', (url) => addStore(url));
  handle('removeStore', (url) => removeStore(url));
  handle('install', (req) => install(req));
  handle('addFile', (req) => addFile(req));
  handle('publishable', (file) => publishable(file));
  handle('start', (id) => start(checkId(id)));
  handle('stop', (id) => stop(checkId(id)));
  handle('restart', (id) => restart(checkId(id)));
  handle('update', (id, opts) => update(checkId(id), opts));
  handle('detach', (id) => detach(checkId(id)));
  handle('configure', (id, patch) => configure(checkId(id), patch));
  handle('approve', (id) => approve(checkId(id)));
  handle('logs', (id, opts) => logs(checkId(id), opts));
  handle('stats', (id) => stats(checkId(id)));
  handle('remove', (id) => remove(checkId(id)));
}

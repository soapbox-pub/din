// Umbrel apps' own scripts, run in a sandbox: their hooks (hooks/pre-start
// and the rest) and exports.sh, which an app brings as shell to run as
// Umbrel runs it, as root on an Umbrel. Here they never run on this computer
// as the user: each runs in a container of its own (servers.mts calls this,
// and so does each server's systemd unit, which runs this file with Electron
// as Node: `server-hooks.mjs hook <state> <id> <hook>`).
//
// The container is Podman's, rootless, with no image: its root is a folder
// Din makes (a passwd, /bin/sh) over which /nix/store is mounted read-only,
// and its programs are store paths DinOS names (DIN_SERVERS_HOOK_PATH: bash,
// coreutils, sed, jq, curl… and Docker's command, docker-compose and yq from
// Linux containers). Off DinOS there are none, and apps with scripts don't
// run. It sees the server's own folder, at the same path as on this
// computer, and nothing else of the user's; its users are mapped as the
// server's containers' are (uid 1000 the user, keep-id), and it runs as its
// root, as Umbrel runs them, so `chown 101:101 data/x` gives a folder to the
// uid 101 the app's container has.
//
// A hook can control containers, as Umbrel's do (docker exec into the app's
// own, docker run for a migration), through a Docker API Din answers for the
// hook's run alone (startDockerProxy): its server's own containers, and new
// ones only if they ask for no more than a compose file could without the
// user's say-so (no privileges, the host's network or devices, no folder
// outside the server's own, ports on 127.0.0.1 only), each labelled into the
// server's project. Everything else is refused: other servers' containers,
// tagging, loading or committing images, Podman's own API.
//
// exports.sh runs with its own and its dependencies' folders read-only and
// no network, and its derive_entropy is keyed for each app on its own, so an
// app can't work out another's secrets (Umbrel keys them all with its seed).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/. It imports nothing of Electron's,
// since systemd runs it on its own.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

/** Umbrel's network, which apps' fixed addresses and allow-lists are in. */
export const NETWORK = 'umbrel_main_network';
export const SUBNET = '10.21.0.0/16';
export const GATEWAY_IP = '10.21.0.1';
const PROJECT_LABEL = 'com.docker.compose.project';
const MANIFEST = 'umbrel-app.yml';

/** The hooks Umbrel runs, and when: install, start and stop, update, uninstall. */
export type Hook = 'pre-install' | 'post-install' | 'pre-start' | 'post-start' | 'pre-stop' | 'post-stop' | 'pre-update' | 'post-update' | 'pre-uninstall';
export const HOOKS: readonly Hook[] = ['pre-install', 'post-install', 'pre-start', 'post-start', 'pre-stop', 'post-stop', 'pre-update', 'post-update', 'pre-uninstall'];

export function networkCreateArgs(): string[] {
  return ['network', 'create', '--ignore', '--subnet', SUBNET, '--gateway', GATEWAY_IP, NETWORK];
}

/** Whether `target` is `dir` or inside it, through links. */
export function within(dir: string, target: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const t = real(path.resolve(dir, target));
  const base = real(dir);
  return t === base || t.startsWith(base + path.sep);
}

/** An environment file as systemd reads it. */
export function envFileText(env: Record<string, string>): string {
  return Object.entries(env)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
    .map(([k, v]) => `${k}="${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`)
    .join('\n')
    .concat('\n');
}

/** What envFileText wrote, read back. */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)="(.*)"$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c));
  }
  return env;
}

// ---------------------------------------------------------------------------
// The sandbox
// ---------------------------------------------------------------------------

/** What running a script in the sandbox takes, worked out by main and kept for the units in <state>/.sandbox/config.json. */
export interface SandboxConfig {
  podman: string;
  /** The folders of the programs scripts get, all in the Nix store. */
  path: string[];
  /** The CA certificates, in the store, for curl and the like. */
  certs: string | null;
  /** Podman's API socket, which the Docker API Din answers hooks with stands in front of. */
  api: string;
  /** Umbrel's $UMBREL_ROOT. */
  root: string;
  /** Din's state for servers: each server's environment and compose file, and the sandbox's own. */
  state: string;
}

const configFile = (state: string) => path.join(state, '.sandbox', 'config.json');

/** The folder of a program, where it really is in the store. */
function storeBinDir(file: string | undefined): string | null {
  if (!file) return null;
  try {
    const real = fs.realpathSync(file);
    return real.startsWith('/nix/store/') ? path.dirname(real) : null;
  } catch {
    return null;
  }
}

/** The sandbox as this computer has it, or null where it can't run scripts (off DinOS). */
export function sandboxConfig(where: { podman: string | null; api: string; root: string; state: string }, env: NodeJS.ProcessEnv = process.env): SandboxConfig | null {
  if (!where.podman || !where.api || !fs.existsSync('/nix/store')) return null;
  const dirs = (env.DIN_SERVERS_HOOK_PATH ?? '').split(':').filter((d) => d.startsWith('/nix/store/'));
  for (const tool of [env.DIN_DOCKER, env.DIN_DOCKER_COMPOSE, env.DIN_YQ]) {
    const dir = storeBinDir(tool);
    if (dir) dirs.push(dir);
  }
  const unique = [...new Set(dirs)];
  if (!unique.some((d) => fs.existsSync(path.join(d, 'bash')))) return null;
  const certs = env.DIN_SERVERS_HOOK_CERTS && env.DIN_SERVERS_HOOK_CERTS.startsWith('/nix/store/') ? env.DIN_SERVERS_HOOK_CERTS : null;
  return { podman: where.podman, path: unique, certs, api: where.api, root: where.root, state: where.state };
}

/** Keep the sandbox's config where the units' runs of this file find it. */
export async function saveSandboxConfig(config: SandboxConfig): Promise<void> {
  const file = configFile(config.state);
  const text = `${JSON.stringify(config, null, 2)}\n`;
  if ((await fsp.readFile(file, 'utf8').catch(() => null)) === text) return;
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, text, { mode: 0o600 });
  await fsp.rename(tmp, file);
}

function loadSandboxConfig(state: string): SandboxConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(configFile(state), 'utf8')) as SandboxConfig;
    return raw && typeof raw.podman === 'string' && Array.isArray(raw.path) ? raw : null;
  } catch {
    return null;
  }
}

function findProgram(config: SandboxConfig, name: string): string | null {
  for (const dir of config.path) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** Umbrel's scripts/app, as much of it as apps' scripts call: `compose` for the app's own project, and `ls-installed`. */
const APP_SCRIPT = `#!/bin/sh
case "\${1:-}" in
  compose)
    app="\${2:-}"
    shift 2
    if [ "$app" != "$APP_ID" ]; then
      echo "app compose: an app's scripts can only run its own project ($APP_ID)" >&2
      exit 1
    fi
    if [ -z "\${DIN_COMPOSE_FILE:-}" ]; then
      echo "app compose: $APP_ID hasn't been started yet" >&2
      exit 1
    fi
    exec docker-compose -p "$APP_ID" --project-directory "$APP_DATA_DIR" -f "$DIN_COMPOSE_FILE" "$@"
    ;;
  ls-installed)
    for app in $DIN_INSTALLED_APPS; do echo "$app"; done
    ;;
  *)
    echo "app: Din doesn't run \\"\${1:-}\\" for an app's scripts" >&2
    exit 1
    ;;
esac
`;

/** The sandbox's root folder and Din's scripts/app, made again when the programs change. */
async function ensureRoot(config: SandboxConfig): Promise<{ root: string; app: string }> {
  const base = path.join(config.state, '.sandbox');
  const root = path.join(base, 'root');
  const app = path.join(base, 'app');
  const bash = findProgram(config, 'bash');
  const envProgram = findProgram(config, 'env');
  if (!bash) throw new Error('The sandbox has no bash.');
  const stamp = JSON.stringify({ bash, envProgram, certs: config.certs, app: APP_SCRIPT });
  const stampFile = path.join(base, 'root.stamp');
  if ((await fsp.readFile(stampFile, 'utf8').catch(() => null)) === stamp && fs.existsSync(root)) return { root, app };
  await fsp.mkdir(base, { recursive: true, mode: 0o700 });
  const fresh = `${root}.${randomBytes(4).toString('hex')}`;
  for (const dir of ['etc/ssl/certs', 'bin', 'usr/bin', 'tmp', 'root', 'run']) await fsp.mkdir(path.join(fresh, dir), { recursive: true });
  await fsp.writeFile(path.join(fresh, 'etc/passwd'), 'root:x:0:0:root:/root:/bin/sh\numbrel:x:1000:1000:umbrel:/tmp:/bin/sh\nnobody:x:65534:65534:nobody:/:/bin/sh\n');
  await fsp.writeFile(path.join(fresh, 'etc/group'), 'root:x:0:\numbrel:x:1000:\nnogroup:x:65534:\n');
  await fsp.writeFile(path.join(fresh, 'etc/nsswitch.conf'), 'passwd: files\ngroup: files\nhosts: files dns\n');
  await fsp.symlink(bash, path.join(fresh, 'bin/sh'));
  await fsp.symlink(bash, path.join(fresh, 'bin/bash'));
  if (envProgram) await fsp.symlink(envProgram, path.join(fresh, 'usr/bin/env'));
  if (config.certs) await fsp.symlink(config.certs, path.join(fresh, 'etc/ssl/certs/ca-certificates.crt'));
  await fsp.rm(root, { recursive: true, force: true });
  await fsp.rename(fresh, root);
  await fsp.writeFile(app, APP_SCRIPT, { mode: 0o755 });
  await fsp.chmod(app, 0o755);
  await fsp.writeFile(stampFile, stamp);
  return { root, app };
}

/** The servers installed, by their folders in app-data, for `scripts/app ls-installed`. */
function installedApps(root: string): string {
  try {
    return fs
      .readdirSync(path.join(root, 'app-data'))
      .filter((id) => /^[a-z0-9][a-z0-9_-]*$/.test(id) && fs.existsSync(path.join(root, 'app-data', id, MANIFEST)))
      .join(' ');
  } catch {
    return '';
  }
}

/** Variables Podman reads for itself, which can't be handed through to the sandbox by name. */
const PODMAN_OWN = /^(PATH|HOME|TMPDIR|XDG_.*|CONTAINERS_.*|PODMAN_.*|DOCKER_.*|LD_.*|DBUS_.*|NOTIFY_SOCKET|LISTEN_.*|BUILDAH_.*|STORAGE_.*)$/;

interface SandboxRun {
  /** The server, whose project the containers a hook makes are in. */
  id: string;
  /** Its folder, where it really is, mounted at the same path. */
  dir: string;
  readOnly?: boolean;
  /** More folders it sees, read-only, at the same paths: its dependencies'. */
  also?: string[];
  command: string[];
  env: Record<string, string>;
  /** Give it the Docker API for its own containers. */
  docker?: boolean;
  network: boolean;
  /** The server's compose file as it's run, for scripts/app compose. */
  compose?: string | null;
  timeout: number;
  /** Pass its output through (a unit's journal) rather than collecting it. */
  inherit?: boolean;
  log?: (message: string) => void;
}

/** Run a script in the sandbox; rejects with the last of what it said if it fails. */
async function runSandboxed(config: SandboxConfig, run: SandboxRun): Promise<{ stdout: string; stderr: string }> {
  const { root, app } = await ensureRoot(config);
  const name = `din-script-${run.id}-${randomBytes(4).toString('hex')}`;
  const runDir = path.join(config.state, '.sandbox', 'run');
  await fsp.mkdir(runDir, { recursive: true, mode: 0o700 });
  const socket = path.join(runDir, `${randomBytes(6).toString('hex')}.sock`);
  const env: Record<string, string> = {
    ...run.env,
    DIN_INSTALLED_APPS: installedApps(config.root),
    ...(run.compose ? { DIN_COMPOSE_FILE: run.compose } : {}),
    ...(run.docker ? { DOCKER_HOST: 'unix:///run/docker.sock' } : {}),
  };
  if (config.certs) {
    env.SSL_CERT_FILE = '/etc/ssl/certs/ca-certificates.crt';
    env.NIX_SSL_CERT_FILE = '/etc/ssl/certs/ca-certificates.crt';
  }
  const args = [
    'run',
    '--rm',
    '--name', name,
    '--label', `din.server.script=${run.id}`,
    '--userns', 'keep-id:uid=1000,gid=1000',
    '--user', '0:0',
    '--security-opt', 'no-new-privileges',
    '--network', run.network ? NETWORK : 'none',
    '--log-driver', 'none',
    '--tmpfs', '/tmp',
    '-v', '/nix/store:/nix/store:ro',
    '-v', `${run.dir}:${run.dir}${run.readOnly ? ':ro' : ''}`,
    ...(run.also ?? []).filter((d) => d !== run.dir).flatMap((d) => ['-v', `${d}:${d}:ro`]),
    '-v', `${app}:${path.join(config.root, 'scripts', 'app')}:ro`,
    ...(run.compose && fs.existsSync(run.compose) ? ['-v', `${run.compose}:${run.compose}:ro`] : []),
    ...(run.docker ? ['-v', `${socket}:/run/docker.sock`] : []),
    '-w', run.dir,
    '-e', `PATH=${config.path.join(':')}`,
    '-e', 'HOME=/root',
  ];
  // Values go through Podman's environment by name, not on its command
  // line, where every process on the computer could read them.
  const podmanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (PODMAN_OWN.test(k) && !k.startsWith('DOCKER_')) podmanEnv[k] = v;
  for (const [k, v] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || PODMAN_OWN.test(k)) {
      if (k === 'DOCKER_HOST') args.push('-e', `${k}=${v}`);
      continue;
    }
    podmanEnv[k] = v;
    args.push('-e', k);
  }
  args.push('--rootfs', `${root}:O`, ...run.command);

  if (run.network) await execQuiet(config.podman, networkCreateArgs(), podmanEnv);
  const closeProxy = run.docker ? await startDockerProxy({ socket, upstream: config.api, id: run.id, dir: run.dir, log: run.log ?? ((m) => console.warn(m)) }) : null;
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(config.podman, args, { env: podmanEnv, stdio: ['ignore', run.inherit ? 'inherit' : 'pipe', run.inherit ? 'inherit' : 'pipe'] });
      let stdout = '';
      let stderr = '';
      const cap = (s: string, more: Buffer) => (s.length > 16 * 1024 * 1024 ? s : s + more.toString('utf8'));
      child.stdout?.on('data', (d: Buffer) => (stdout = cap(stdout, d)));
      child.stderr?.on('data', (d: Buffer) => (stderr = cap(stderr, d)));
      const timer = setTimeout(() => {
        void execQuiet(config.podman, ['rm', '-f', '-t', '0', name], podmanEnv);
        child.kill('SIGKILL');
      }, run.timeout);
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) return resolve({ stdout, stderr });
        const said = stderr.trim().split('\n').filter((l) => l.trim()).slice(-3).join('\n');
        reject(new Error(said || `It exited with ${code}.`));
      });
    });
  } finally {
    await closeProxy?.();
  }
}

function execQuiet(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, stdio: 'ignore' });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });
}

/** Run one of a server's hooks in the sandbox, with its environment and its own containers. */
export function runHookSandboxed(
  config: SandboxConfig,
  o: { id: string; dir: string; hook: Hook; env: Record<string, string>; compose: string | null; inherit?: boolean; log?: (message: string) => void },
): Promise<{ stdout: string; stderr: string }> {
  return runSandboxed(config, {
    id: o.id,
    dir: o.dir,
    command: ['bash', path.join(o.dir, 'hooks', o.hook)],
    env: o.env,
    docker: true,
    network: true,
    compose: o.compose,
    timeout: 15 * 60_000,
    inherit: o.inherit,
    log: o.log,
  });
}

/**
 * Source exports.sh as Umbrel does: each app's in turn (its dependencies',
 * then its own), with derive_entropy keyed for whichever app's it is. The
 * keys are HMAC's inner and outer pads, so the key itself is never on a
 * command line; the HMAC is done with coreutils.
 */
const EXPORTS_SCRIPT = `
set -a
derive_entropy () {
  local -
  set +a
  local din_app din_i din_o din_ipad="" din_opad="" din_inner
  while read -r din_app din_i din_o; do
    if [ "$din_app" = "$EXPORTS_APP_ID" ]; then din_ipad=$din_i; din_opad=$din_o; fi
  done <<< "$DIN_ENTROPY"
  if [ -z "$din_ipad" ]; then echo "derive_entropy: no key for $EXPORTS_APP_ID" >&2; return 1; fi
  din_inner=$( { printf '%s' "$din_ipad" | basenc --base16 -d; printf '%s' "$1"; } | sha256sum | cut -c1-64 | tr a-f A-F )
  { printf '%s' "$din_opad" | basenc --base16 -d; printf '%s' "$din_inner" | basenc --base16 -d; } | sha256sum | cut -c1-64
}
while [ "$#" -ge 2 ]; do
  EXPORTS_APP_ID="$1"
  EXPORTS_APP_DIR="$2"
  EXPORTS_APP_FILE="$2/umbrel-app.yml"
  EXPORTS_APP_DATA_DIR="$2/data"
  EXPORTS_TOR_DATA_DIR="$TOR_DATA_DIR/app-$1"
  app_entropy_identifier="app-$1-seed"
  if [ -f "$2/exports.sh" ]; then . "$2/exports.sh" >&2 || true; fi
  shift 2
done
unset DIN_ENTROPY DIN_INSTALLED_APPS EXPORTS_APP_ID EXPORTS_APP_DIR EXPORTS_APP_FILE EXPORTS_APP_DATA_DIR EXPORTS_TOR_DATA_DIR app_entropy_identifier
env -0
`;

/** Variables of the shell's and the sandbox's own, which aren't what exports.sh set. */
const NOT_EXPORTED = /^(_|PWD|OLDPWD|SHLVL|BASH.*|SHELLOPTS|HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE|IFS|PS[1-4]|COLUMNS|LINES|OPTIND|OPTERR|PPID|UID|EUID|GROUPS|PATH|HOME|TERM|container|SSL_CERT_FILE|NIX_SSL_CERT_FILE|DOCKER_HOST|DIN_.*)$/;

/**
 * What exports.sh sets for a server: the variables its own and its
 * dependencies' set or changed, given `env`. `sources` are the apps whose
 * exports.sh to source, in order, each with its folder and its entropy pads.
 */
export async function runExportsSandboxed(
  config: SandboxConfig,
  o: { id: string; dir: string; env: Record<string, string>; sources: { id: string; dir: string; ipad: string; opad: string }[] },
): Promise<Record<string, string>> {
  const input = { ...o.env, DIN_ENTROPY: o.sources.map((s) => `${s.id} ${s.ipad} ${s.opad}`).join('\n') };
  const { stdout } = await runSandboxed(config, {
    id: o.id,
    dir: o.dir,
    readOnly: true,
    also: o.sources.map((s) => s.dir),
    command: ['bash', '-c', EXPORTS_SCRIPT, 'exports', ...o.sources.flatMap((s) => [s.id, s.dir])],
    env: input,
    network: false,
    timeout: 30_000,
  });
  const out: Record<string, string> = {};
  for (const entry of stdout.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    const value = entry.slice(eq + 1);
    if (NOT_EXPORTED.test(key) || o.env[key] === value) continue;
    out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The Docker API a hook gets
// ---------------------------------------------------------------------------

/** Capabilities a container has anyway, which adding again gives nothing. */
const DEFAULT_CAPS = new Set([
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
]);

/** What can be asked of a container's HostConfig: each is checked below where it could reach beyond the container. Anything else set is refused. */
const HOST_CONFIG_KEYS = new Set([
  'Binds', 'Mounts', 'NetworkMode', 'PortBindings', 'RestartPolicy', 'AutoRemove', 'VolumesFrom', 'CapAdd', 'CapDrop', 'CgroupnsMode', 'Dns', 'DnsOptions', 'DnsSearch',
  'ExtraHosts', 'GroupAdd', 'IpcMode', 'Links', 'OomScoreAdj', 'PidMode', 'ReadonlyRootfs', 'SecurityOpt', 'Tmpfs', 'UTSMode', 'UsernsMode', 'ShmSize', 'Sysctls',
  'Isolation', 'ConsoleSize', 'Init', 'Memory', 'MemoryReservation', 'MemorySwap', 'MemorySwappiness', 'NanoCpus', 'CpuShares', 'CpuPeriod', 'CpuQuota', 'CpuRealtimePeriod',
  'CpuRealtimeRuntime', 'CpusetCpus', 'CpusetMems', 'CpuCount', 'CpuPercent', 'PidsLimit', 'Ulimits', 'BlkioWeight', 'OomKillDisable', 'LogConfig', 'KernelMemory',
  'KernelMemoryTCP', 'Cgroup',
]);

type Json = Record<string, unknown>;

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || v === false || v === 0 || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

interface Upstream {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function upstreamCall(socket: string, method: string, p: string, body?: Buffer): Promise<Upstream> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, method, path: p, headers: body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 500, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

function readBody(req: http.IncomingMessage, limit = 4 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** What the proxy does with a request: send it on (perhaps changed), or refuse it. */
type Decision =
  | { allow: true; path?: string; body?: Buffer; onResponse?: (json: unknown) => void }
  | { allow: false; why: string };

/**
 * Answer the Docker API on `socket` for one hook's run, passing on to
 * Podman's at `upstream` what server `id`'s scripts may do, as above.
 * Resolves to a function that closes it.
 */
export async function startDockerProxy(o: { socket: string; upstream: string; id: string; dir: string; log: (message: string) => void }): Promise<() => Promise<void>> {
  const { id, dir } = o;
  const execs = new Set<string>();
  const prefixed = (name: string) => name.startsWith(`${id}_`) || name.startsWith(`${id}-`);
  const refuse = (why: string): Decision => ({ allow: false, why });

  async function own(ref: string): Promise<boolean> {
    if (!ref) return false;
    try {
      const r = await upstreamCall(o.upstream, 'GET', `/containers/${encodeURIComponent(ref)}/json`);
      if (r.status !== 200) return false;
      const j = JSON.parse(r.body.toString('utf8')) as Json;
      const labels = ((j.Config as Json | undefined)?.Labels ?? {}) as Record<string, string>;
      return labels[PROJECT_LABEL] === id;
    } catch {
      return false;
    }
  }

  /** A folder it binds: inside the server's, given as where it really is. */
  function bindSource(source: string): string | null {
    if (!path.isAbsolute(source) || !within(dir, source)) return null;
    try {
      return fs.realpathSync(source);
    } catch {
      return path.resolve(source);
    }
  }

  async function networkAllowed(mode: string): Promise<boolean> {
    if (['', 'default', 'bridge', 'none', NETWORK].includes(mode) || prefixed(mode)) return true;
    if (mode.startsWith('container:')) return own(mode.slice('container:'.length));
    return false;
  }

  async function checkCreate(body: Json): Promise<string | null> {
    const hc = (body.HostConfig ?? {}) as Json;
    body.HostConfig = hc;
    for (const [k, v] of Object.entries(hc)) {
      if (!HOST_CONFIG_KEYS.has(k) && !isEmpty(v)) return `it sets ${k}`;
    }
    const caps = (Array.isArray(hc.CapAdd) ? hc.CapAdd : []).map((c) => String(c).toUpperCase().replace(/^CAP_/, ''));
    const extra = caps.filter((c) => !DEFAULT_CAPS.has(c));
    if (extra.length) return `it adds the capabilities ${extra.join(', ')}`;
    if (!(await networkAllowed(typeof hc.NetworkMode === 'string' ? hc.NetworkMode : ''))) return `it uses the network ${String(hc.NetworkMode)}`;
    for (const key of ['PidMode', 'IpcMode', 'UTSMode'] as const) {
      const mode = typeof hc[key] === 'string' ? (hc[key] as string) : '';
      if (['', 'private', 'shareable'].includes(mode)) continue;
      if (mode.startsWith('container:') && (await own(mode.slice('container:'.length)))) continue;
      return `it sets ${key} to ${mode}`;
    }
    const userns = typeof hc.UsernsMode === 'string' ? hc.UsernsMode : '';
    if (userns && userns !== 'private' && userns !== 'auto' && !/^keep-id(:[a-z]+=\d+(,[a-z]+=\d+)*)?$/.test(userns)) return `it sets its user namespace to ${userns}`;
    if (hc.CgroupnsMode && hc.CgroupnsMode !== 'private') return `it shares this computer's cgroups`;
    if (hc.Cgroup) return 'it joins another cgroup';
    for (const opt of Array.isArray(hc.SecurityOpt) ? hc.SecurityOpt.map(String) : []) {
      if (!/^no-new-privileges(:true|=true)?$/.test(opt)) return `it sets the security option ${opt}`;
    }
    for (const group of Array.isArray(hc.GroupAdd) ? hc.GroupAdd.map(String) : []) {
      if (group === 'keep-groups') return 'it keeps this computer’s groups';
    }
    const log = (hc.LogConfig ?? {}) as Json;
    if (!isEmpty(log.Config)) return 'it sets where its logs go';
    if (log.Type && !['json-file', 'journald', 'k8s-file', 'none', 'passthrough'].includes(String(log.Type))) return `it logs with ${String(log.Type)}`;
    // Folders and volumes: the server's own.
    if (Array.isArray(hc.Binds)) {
      const binds: string[] = [];
      for (const bind of hc.Binds.map(String)) {
        const [source, ...rest] = bind.split(':');
        if (source.startsWith('/')) {
          const real = bindSource(source);
          if (!real) return `it binds ${source}, outside its folder`;
          binds.push([real, ...rest].join(':'));
        } else {
          if (!prefixed(source)) return `it uses the volume ${source}, which isn’t its own`;
          binds.push(bind);
        }
      }
      hc.Binds = binds;
    }
    for (const m of Array.isArray(hc.Mounts) ? (hc.Mounts as Json[]) : []) {
      const type = String(m.Type ?? '');
      if (type === 'bind') {
        const real = bindSource(String(m.Source ?? ''));
        if (!real) return `it binds ${String(m.Source)}, outside its folder`;
        m.Source = real;
      } else if (type === 'volume') {
        if (m.Source && !prefixed(String(m.Source))) return `it uses the volume ${String(m.Source)}, which isn’t its own`;
        const options = (m.VolumeOptions ?? {}) as Json;
        if (!isEmpty((options.DriverConfig as Json | undefined)?.Options) || !isEmpty((options.DriverConfig as Json | undefined)?.Name)) return 'it sets a volume’s driver';
      } else if (type !== 'tmpfs') {
        return `it mounts a ${type}`;
      }
    }
    for (const from of Array.isArray(hc.VolumesFrom) ? hc.VolumesFrom.map(String) : []) {
      if (!(await own(from.split(':')[0]))) return `it takes the volumes of ${from}, which isn’t its own`;
    }
    // Ports: on 127.0.0.1, as every server's are.
    if (hc.PortBindings && typeof hc.PortBindings === 'object') {
      for (const list of Object.values(hc.PortBindings as Record<string, Json[] | null>)) {
        for (const b of list ?? []) b.HostIp = '127.0.0.1';
      }
    }
    const endpoints = ((body.NetworkingConfig as Json | undefined)?.EndpointsConfig ?? {}) as Json;
    for (const name of Object.keys(endpoints)) {
      if (!(await networkAllowed(name))) return `it joins the network ${name}`;
    }
    body.Labels = { ...((body.Labels as Json | undefined) ?? {}), [PROJECT_LABEL]: id };
    return null;
  }

  const READ_ONLY = [
    /^\/_ping$/, /^\/version$/, /^\/info$/, /^\/events$/, /^\/containers\/json$/, /^\/images\/json$/, /^\/images\/.+\/(json|history)$/,
    /^\/networks$/, /^\/networks\/[^/]+$/, /^\/volumes$/, /^\/volumes\/[^/]+$/, /^\/distribution\/.+\/json$/,
  ];
  const CONTAINER_ACTIONS: Record<string, string[]> = {
    GET: ['json', 'logs', 'top', 'stats', 'changes', 'export', 'archive', 'attach/ws'],
    HEAD: ['archive'],
    PUT: ['archive'],
    POST: ['start', 'stop', 'restart', 'kill', 'wait', 'pause', 'unpause', 'resize', 'attach', 'update', 'exec'],
  };

  async function decide(method: string, url: URL, body: () => Promise<Buffer>): Promise<Decision> {
    const versioned = /^\/v\d+(\.\d+)*(?=\/)/.exec(url.pathname)?.[0] ?? '';
    const p = url.pathname.slice(versioned.length);
    if ((method === 'GET' || method === 'HEAD') && READ_ONLY.some((r) => r.test(p))) return { allow: true };
    if (method === 'POST' && p === '/images/create') {
      if (!url.searchParams.get('fromImage') || url.searchParams.has('fromSrc')) return refuse('only pulling an image is allowed');
      return { allow: true };
    }
    let m = /^\/images\/(.+)$/.exec(p);
    if (method === 'DELETE' && m) {
      url.searchParams.delete('force');
      return { allow: true, path: `${url.pathname}${url.search}` };
    }
    if (method === 'POST' && p === '/containers/create') {
      const name = url.searchParams.get('name') ?? '';
      if (name && !prefixed(name.replace(/^\//, ''))) return refuse(`its containers are named ${id}_…`);
      let json: Json;
      try {
        json = JSON.parse((await body()).toString('utf8')) as Json;
      } catch {
        return refuse('the container it asked for can’t be read');
      }
      const why = await checkCreate(json);
      if (why) return refuse(`a container it makes can’t ask for more than its compose file could: ${why}`);
      return { allow: true, body: Buffer.from(JSON.stringify(json)) };
    }
    m = /^\/containers\/([^/]+)(?:\/(.+))?$/.exec(p);
    if (m) {
      const ref = decodeURIComponent(m[1]);
      const action = m[2] ?? '';
      const allowed = action ? (CONTAINER_ACTIONS[method] ?? []).includes(action) : method === 'DELETE';
      if (!allowed) return refuse(`${method} ${action || 'container'} isn’t allowed`);
      if (!(await own(ref))) return refuse(`the container ${ref} isn’t ${id}’s`);
      if (action === 'exec') {
        let json: Json;
        try {
          json = JSON.parse((await body()).toString('utf8')) as Json;
        } catch {
          return refuse('the command it asked for can’t be read');
        }
        if (json.Privileged) return refuse('a command can’t run privileged');
        return {
          allow: true,
          body: Buffer.from(JSON.stringify(json)),
          onResponse: (r) => {
            const execId = (r as Json | null)?.Id;
            if (typeof execId === 'string') execs.add(execId);
          },
        };
      }
      if (action === 'start') {
        // Its folders again, in case one became a link since it was made.
        const r = await upstreamCall(o.upstream, 'GET', `/containers/${encodeURIComponent(ref)}/json`);
        const mounts = ((JSON.parse(r.body.toString('utf8')) as Json).Mounts ?? []) as Json[];
        for (const mount of mounts) {
          if (mount.Type === 'bind' && typeof mount.Source === 'string' && !bindSource(mount.Source)) return refuse(`it binds ${mount.Source}, outside its folder`);
        }
      }
      return { allow: true };
    }
    m = /^\/exec\/([^/]+)\/(start|resize|json)$/.exec(p);
    if (m) {
      if (!execs.has(decodeURIComponent(m[1]))) return refuse('that command isn’t one it started');
      return (m[2] === 'json' ? method === 'GET' : method === 'POST') ? { allow: true } : refuse(`${method} isn’t allowed there`);
    }
    if (method === 'POST' && p === '/networks/create') {
      let json: Json;
      try {
        json = JSON.parse((await body()).toString('utf8')) as Json;
      } catch {
        return refuse('the network it asked for can’t be read');
      }
      if (!prefixed(String(json.Name ?? ''))) return refuse(`its networks are named ${id}_…`);
      if (json.Driver && json.Driver !== 'bridge') return refuse(`it asks for a ${String(json.Driver)} network`);
      json.Labels = { ...((json.Labels as Json | undefined) ?? {}), [PROJECT_LABEL]: id };
      return { allow: true, body: Buffer.from(JSON.stringify(json)) };
    }
    m = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(p);
    if (method === 'POST' && m) {
      const network = decodeURIComponent(m[1]);
      if (network !== NETWORK && !prefixed(network)) return refuse(`the network ${network} isn’t its own`);
      let json: Json;
      try {
        json = JSON.parse((await body()).toString('utf8')) as Json;
      } catch {
        return refuse('the request can’t be read');
      }
      if (!(await own(String(json.Container ?? '')))) return refuse(`the container ${String(json.Container)} isn’t ${id}’s`);
      return { allow: true, body: Buffer.from(JSON.stringify(json)) };
    }
    m = /^\/(networks|volumes)\/([^/]+)$/.exec(p);
    if (method === 'DELETE' && m) {
      return prefixed(decodeURIComponent(m[2])) ? { allow: true } : refuse(`the ${m[1] === 'networks' ? 'network' : 'volume'} ${decodeURIComponent(m[2])} isn’t its own`);
    }
    if (method === 'POST' && p === '/volumes/create') {
      let json: Json;
      try {
        json = JSON.parse((await body()).toString('utf8')) as Json;
      } catch {
        return refuse('the volume it asked for can’t be read');
      }
      if (json.Name && !prefixed(String(json.Name))) return refuse(`its volumes are named ${id}_…`);
      if ((json.Driver && json.Driver !== 'local') || !isEmpty(json.DriverOpts)) return refuse('it sets a volume’s driver');
      json.Labels = { ...((json.Labels as Json | undefined) ?? {}), [PROJECT_LABEL]: id };
      return { allow: true, body: Buffer.from(JSON.stringify(json)) };
    }
    return refuse(`${method} ${p} isn’t allowed`);
  }

  const denied = (res: http.ServerResponse, why: string) => {
    o.log(`[servers] ${id}: refused its script: ${why}`);
    const text = JSON.stringify({ message: `Din doesn’t let ${id}’s scripts do that: ${why}` });
    res.writeHead(403, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://docker');
      let buffered: Buffer | null = null;
      const body = async () => (buffered ??= await readBody(req));
      const decision = await decide(req.method ?? 'GET', url, body);
      if (!decision.allow) {
        if (!buffered) req.resume();
        return denied(res, decision.why);
      }
      const headers = { ...req.headers };
      const sendBody = decision.body ?? buffered;
      if (sendBody) {
        delete headers['transfer-encoding'];
        headers['content-length'] = String(sendBody.length);
      }
      const up = http.request({ socketPath: o.upstream, method: req.method, path: decision.path ?? req.url, headers }, (upRes) => {
        if (decision.onResponse) {
          const chunks: Buffer[] = [];
          upRes.on('data', (c: Buffer) => chunks.push(c));
          upRes.on('end', () => {
            const all = Buffer.concat(chunks);
            try {
              decision.onResponse!(JSON.parse(all.toString('utf8')));
            } catch {
              // Not JSON: nothing to note.
            }
            res.writeHead(upRes.statusCode ?? 500, upRes.headers);
            res.end(all);
          });
          return;
        }
        res.writeHead(upRes.statusCode ?? 500, upRes.headers);
        // At once: Docker's client waits for /wait's headers before it
        // starts the container whose exit it waits for.
        res.flushHeaders();
        upRes.pipe(res);
      });
      up.on('error', (error) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: error.message }));
      });
      if (sendBody) up.end(sendBody);
      else req.pipe(up);
    })().catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error) }));
    });
  });

  // Attaching to a container or a command it started takes the connection
  // over (Upgrade: tcp): checked as above, then passed through as it is.
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://docker');
      const decision = await decide(req.method ?? 'GET', url, () => Promise.resolve(Buffer.alloc(0)));
      if (!decision.allow || decision.body) {
        o.log(`[servers] ${id}: refused its script: ${decision.allow ? 'that can’t take the connection over' : decision.why}`);
        socket.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n');
        return;
      }
      const up = net.connect(o.upstream);
      up.on('error', () => socket.destroy());
      socket.on('error', () => up.destroy());
      up.on('connect', () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        up.write(`${lines.join('\r\n')}\r\n\r\n`);
        if (head.length) up.write(head);
        socket.pipe(up);
        up.pipe(socket);
      });
    })().catch(() => socket.destroy());
  });

  await fsp.rm(o.socket, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.socket, () => resolve());
  });
  // The sandbox's root reaches it as a uid of its own; only it has the
  // socket, in Din's own folder.
  await fsp.chmod(o.socket, 0o666);
  return async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fsp.rm(o.socket, { force: true });
  };
}

// ---------------------------------------------------------------------------
// Run by a server's unit: `server-hooks.mjs hook <state> <id> <hook>`
// ---------------------------------------------------------------------------

async function main(args: string[]): Promise<number> {
  const [command, state, id, hook] = args;
  if (command !== 'hook' || !state || !id || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(id) || !HOOKS.includes(hook as Hook)) {
    console.error('usage: server-hooks hook <state> <id> <hook>');
    return 2;
  }
  const config = loadSandboxConfig(state);
  if (!config) {
    console.error(`${id}: its ${hook} hook needs the sandbox Din runs apps' scripts in, which isn't set up here.`);
    return 1;
  }
  const env = parseEnvFile(await fsp.readFile(path.join(state, id, 'env'), 'utf8'));
  const dir = env.APP_DATA_DIR;
  if (!dir || !fs.existsSync(path.join(dir, 'hooks', hook))) return 0;
  const compose = path.join(state, id, 'docker-compose.yml');
  try {
    await runHookSandboxed(config, { id, dir, hook: hook as Hook, env, compose: fs.existsSync(compose) ? compose : null, inherit: true, log: (m) => console.error(m) });
    return 0;
  } catch (error) {
    console.error(`${id}: its ${hook} hook failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && (() => {
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename);
  } catch {
    return false;
  }
})()) {
  void main(process.argv.slice(2)).then((code) => process.exit(code));
}

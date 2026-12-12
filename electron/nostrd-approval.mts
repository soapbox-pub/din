// Din as nostrd's approver: programs asking to sign as the user.
//
// On DinOS nostrd runs with an approver (services.nostrd.approverUnit,
// os/configuration.nix): a program of the user's that isn't Din - ngit in
// the Terminal, a script the Assistant runs, nak - has to be allowed before
// nostrd logs it in to an account, signs, encrypts or decrypts for it, or
// changes the accounts. nostrd trusts only Din's main process to answer (the
// one child of din-shell's compositor, which nothing else the user runs can
// become), sends it each request (approval_request) over the connection
// electron/nostrd.mts keeps, and waits for `approve`.
//
// Programs log in as revised NIP-5F has it: `get_public_key [permissions?]`,
// which nostrd sends here with no account, the permissions the program would
// like (NIP-55's {type, kind?}) as its params. The user picks one of their
// accounts and which of those permissions to grant, in the prompt, and the
// answer names both: `approve [id, "allow", account, permissions]`. nostrd
// then sends every request of that login with `granted`, what was granted,
// and `client_id`, its stable name for the program's login (one per secret).
// Requests always name their account; a program not logged in to it is
// refused by nostrd without asking here.
//
// nostrd only enforces; this decides. It reads who's asking from /proc, which
// it can as the same user, after checking the process is the one that
// connected (its start time, which nostrd read through a pidfd):
//
// - Din Drive, the system's din-drive run by the user's systemd (its mount)
//   or by Din itself (`din-drive init`, electron/drive.mts, run by the
//   services host), is logged in without asking to the account Din set its
//   drive up for, and let through for what a drive does: signing its own
//   kinds and NIP-44 to the account itself. Anything running as the user can
//   read ~/Drive anyway, so letting something that passes for it do that
//   gives little. Nothing else Din starts is let through for being Din's: the
//   Assistant's OpenCode server is one of them.
// - What a login was granted, while the login (client_id) is still used by
//   the program it was given to: the spec's SHOULD, that a secret be tied to
//   its program. A login is bound to its program's "always" key (below), or
//   to its process when the program has none; another program using it is
//   asked, and the prompt says whose login it is.
// - What the user allowed "until it quits" (a process, by pid and start
//   time), "for this conversation" (an Assistant conversation, while its
//   OpenCode server runs, as sudo's grants are: the server Din talks to,
//   assistant-process.mts, never a process by its name), or "always" (a program and
//   what it may do, as sites' grants are kept: signing per kind, encrypting
//   and decrypting per method, or all of that at once, ANY: "Always allow
//   ngit").
// - Everything else is asked, from a notification that opens the desktop's
//   prompt (ProgramSignerHost). Logging in, spending bitcoin and changing the
//   accounts are asked every time.
//
// "Always" rules, logins' bindings and the drive's account are kept in nostrd
// (approver_get_state/approver_set_state), which only this process can read
// or write: anywhere the user's files are, the programs they're about could
// add a rule for themselves.
//
// A program is named for an "always" rule by what it runs: one of the
// system's programs (in /run/current-system/sw/bin) by its name, so the rule
// survives updates, and anything else by its path. A script is named by the
// script, not its interpreter, and one with no script file (node -e) can't
// be allowed always. None of this stops a program of the user's that starts
// one that's allowed and traces it (ptrace lets a parent do that), so the
// prompt shows the whole command.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { assistantServerOf } from './assistant-process.mts';
import { servicesHostPid } from './services.mts';

type Reply = { result: unknown } | { error: { code: number; message: string } };

/** A permission as NIP-55 and nostrd have it: `{"type":"sign_event","kind":1}`. */
export interface Permission {
  type: string;
  kind?: number;
}

/** What nostrd sends (its README, "Approval"). */
interface NostrdApprovalRequest {
  id: string;
  uid: number;
  pid: number | null;
  pid_start: number | null;
  /** The hello's hints, in the program's own words: for showing only. */
  client: string | null;
  url: string | null;
  image: string | null;
  /** nostrd's stable name for the program's login. */
  client_id: string | null;
  method: string;
  params: unknown[];
  /** The account it would use (hex); null for a login. */
  account: string | null;
  /** What the login to `account` was granted. */
  granted: Permission[];
}

/** What the desktop shows (src/lib/programSigner.ts). */
export interface ProgramSignerRequest {
  requestId: number;
  /** The program, by name: "ngit", "nak", "sync.py". */
  program: string;
  /** Where it runs from, for the user to tell it from another of the name. */
  path: string;
  /** What it was started from: "Assistant", "Terminal", or another program. */
  via: string | null;
  /** Its command line. */
  command: string;
  /** The name the program gave itself, if any (nostrd's hello): unverified. */
  client: string | null;
  /** The web page it gave for itself (https only): unverified. */
  url: string | null;
  /** Its picture (https only): unverified. */
  image: string | null;
  /** nostrd's method: get_public_key, sign_event, nip44_decrypt, sign_psbt, set_active... */
  method: string;
  params: unknown[];
  /** The account it would use (hex); null for a login. */
  account: string | null;
  /** sign_event's kind. */
  kind: number | null;
  /** A login's: what it would like to do without asking, of what Din grants ahead. */
  permissions: Permission[];
  /** The program another program's login was given to, when this one is using it. */
  loginOf: string | null;
  /** Whether "Always allow" this kind (or method) is offered. */
  canAlways: boolean;
  /** Whether "Always allow" the program is offered: signing, encrypting and decrypting anything. */
  canAlwaysProgram: boolean;
  /** Whether "Until it quits" is offered. */
  canProcess: boolean;
  /** Whether "For this conversation" is offered: an Assistant conversation's. */
  canConversation: boolean;
}

export type ProgramSignerAnswer = 'once' | 'process' | 'conversation' | 'always' | 'program' | 'deny';

/** A login's answer: the account the user gave the program, and what they granted. */
export interface ProgramLoginAnswer {
  account: string;
  permissions: Permission[];
}

/** A program allowed always (Settings → Connected apps). */
export interface ProgramGrant {
  /** What it's called. */
  name: string;
  /** Where it was running from when allowed. */
  path: string;
  /** nostrd methods allowed, other than sign_event; ANY for everything in SIGNING. */
  methods: string[];
  /** sign_event, by kind. */
  kinds: number[];
  /** Unix ms. */
  createdAt: number;
  lastUsed: number;
}

/** A login, bound to the program it was given to. */
interface LoginBinding {
  /** The program's "always" key, or `process:<pid>:<start>` for one without. */
  program: string;
  /** What it was called. */
  name: string;
  /** Unix ms. */
  lastUsed: number;
}

interface State {
  version: 1;
  programs: Record<string, ProgramGrant>;
  /** Logins by nostrd's client_id. */
  logins: Record<string, LoginBinding>;
  /** The account Din set Din Drive up for (hex). */
  drive: string | null;
}

interface Client {
  pid: number;
  start: string;
  exe: string;
  argv: string[];
  name: string;
  /** The "always" rule's key, or null when it can't have one. */
  key: string | null;
  label: string;
  via: string | null;
  sessionID: string | null;
  /** The OpenCode server above it: pid and start time. */
  server: { pid: number; start: string } | null;
}

interface Pending {
  nostrdId: string;
  request: ProgramSignerRequest;
  nostrd: NostrdApprovalRequest;
  client: Client;
}

interface Options {
  call: (method: string, params: unknown[]) => Promise<Reply>;
  sendToShell: (channel: string, payload?: unknown) => void;
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
}

const SYSTEM_BIN = '/run/current-system/sw/bin';
const SESSION_ID = /^ses_[A-Za-z0-9]{1,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CLIENT_ID = /^[0-9a-f]{1,128}$/;
/** Runs a script it's given; the script is the program. */
const INTERPRETER = /^(node|bun|deno|python[0-9.]*|perl[0-9.]*|ruby[0-9.]*|php[0-9.]*|lua[0-9.]*|bash|sh|zsh|dash|fish)$/;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'env', 'timeout', 'nohup']);
/** What Din Drive signs (din-drive's src/model.rs): nodes, keys, info, versions, Blossom auth. */
const DRIVE_KINDS = new Set([30440, 30441, 30442, 1440, 24242]);
const SIGNING = new Set(['sign_event', 'nip04_encrypt', 'nip04_decrypt', 'nip44_encrypt', 'nip44_decrypt']);
/** In a grant's methods: everything in SIGNING, of any kind ("Always allow ngit"). */
const ANY = '*';
const LOGIN = 'get_public_key';
/** Each one is asked: a login, different money, or a different account, each time. */
const EVERY_TIME = new Set([LOGIN, 'sign_psbt', 'generate_account', 'import_account', 'set_active', 'set_password']);
/** A login's permissions read, at most. */
const MAX_PERMISSIONS = 100;
/** Logins remembered, at most: the least recently used go first. */
const MAX_LOGINS = 500;
const CHECK_GONE_MS = 3000;
const SAVE_DELAY_MS = 30_000;

let options: Options | null = null;
let state: State = { version: 1, programs: {}, logins: {}, drive: null };
let stateLoaded = false;
let saveTimer: NodeJS.Timeout | null = null;
let goneTimer: NodeJS.Timeout | null = null;
let nextId = 1;
/** Settings → Drive setting the drive up (`din-drive init`), how many at once. */
let driveSetups = 0;
const pending = new Map<number, Pending>();
/** Processes allowed until they quit: "pid:start". */
const processGrants = new Set<string>();
/** Conversations allowed while their server runs: session id → server. */
const sessionGrants = new Map<string, { pid: number; start: string }>();

function statOf(pid: number): string[] {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  } catch {
    return [];
  }
}

function parentOf(pid: number): number {
  return Number(statOf(pid)[1]) || 0;
}

function startOf(pid: number): string {
  return statOf(pid)[19] ?? '';
}

function argvOf(pid: number): string[] {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter((arg, i, all) => arg || i < all.length - 1);
  } catch {
    return [];
  }
}

function nameOf(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
  } catch {
    return '';
  }
}

function realpath(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function environ(pid: number, name: string): string | null {
  try {
    const prefix = `${name}=`;
    const entry = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((e) => e.startsWith(prefix));
    return entry ? entry.slice(prefix.length) : null;
  } catch {
    return null;
  }
}

function ancestors(pid: number): { pid: number; start: string; name: string; argv: string[] }[] {
  const list = [];
  for (let at = parentOf(pid), steps = 0; at > 1 && steps < 64; at = parentOf(at), steps++) {
    list.push({ pid: at, start: startOf(at), name: nameOf(at), argv: argvOf(at) });
  }
  return list;
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The system program `exe` is, by name, if it's one. */
function systemName(exe: string, argv0: string): string | null {
  const candidates = new Set([path.basename(exe), path.basename(argv0), path.basename(exe).replace(/^\.(.+)-wrapped$/, '$1')]);
  for (const name of candidates) {
    if (name && !name.includes('/') && realpath(path.join(SYSTEM_BIN, name)) === exe) return name;
  }
  return null;
}

/** A program as an "always" rule names it, and in words. */
function programKey(pid: number, exe: string, argv: string[]): { key: string | null; label: string; shown: string } {
  const system = systemName(exe, argv[0] ?? '');
  if (INTERPRETER.test(path.basename(exe))) {
    const script = argv.slice(1).find((arg) => !arg.startsWith('-'));
    const interpreter = system ?? exe;
    if (!script || argv.slice(1).some((arg) => arg === '-c' || arg === '-e' || arg === '--eval')) {
      return { key: null, label: system ?? path.basename(exe), shown: exe };
    }
    const file = realpath(path.resolve(realpath(`/proc/${pid}/cwd`) ?? '/', script));
    if (!file) return { key: null, label: path.basename(script), shown: script };
    return { key: `script:${interpreter}:${file}`, label: path.basename(file), shown: file };
  }
  if (system) return { key: `system:${system}`, label: system, shown: path.join(SYSTEM_BIN, system) };
  return { key: `path:${exe}`, label: path.basename(exe), shown: exe };
}

/**
 * What started it, in words: the Assistant or the Terminal anywhere above
 * it, or else the first program above that isn't a shell.
 */
function viaOf(above: { name: string; argv: string[] }[], assistant: boolean): string | null {
  if (assistant) return 'Assistant';
  if (above.some((p) => p.argv.some((arg) => path.basename(arg) === 'pty-host.py'))) return 'Terminal';
  const first = above.find((p) => !SHELLS.has(p.name) && p.name !== 'systemd' && p.name !== 'electron');
  return first ? first.name : null;
}

/** Who's asking, as /proc has it, or null if it isn't the process that connected. */
function identify(request: NostrdApprovalRequest): Client | null {
  const { pid, pid_start: start } = request;
  if (!pid || start === null || startOf(pid) !== String(start)) return null;
  let exe: string;
  try {
    exe = fs.readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
  const argv = argvOf(pid);
  const { key, label, shown } = programKey(pid, exe, argv);
  const above = ancestors(pid);
  // The server Din's Assistant talks to, not anything called opencode, which
  // could name a conversation and use its grants (assistant-process.mts).
  const server = assistantServerOf(pid);
  const session = environ(pid, 'OPENCODE_SESSION_ID');
  const via = viaOf(above, server !== null);
  // Still the one that connected, now that everything's read.
  if (startOf(pid) !== String(start)) return null;
  return {
    pid,
    start: String(start),
    exe: shown,
    argv,
    name: label,
    key,
    label,
    via,
    sessionID: server && session && SESSION_ID.test(session) ? session : null,
    server: server ? { pid: server.pid, start: server.start } : null,
  };
}

function kindOf(request: NostrdApprovalRequest): number | null {
  if (request.method !== 'sign_event') return null;
  const event = request.params[0];
  const kind = typeof event === 'object' && event !== null ? (event as { kind?: unknown }).kind : undefined;
  return typeof kind === 'number' && Number.isInteger(kind) && kind >= 0 && kind <= 65535 ? kind : null;
}

/** Whether a permission is one Din grants ahead of time: signing a kind, or encrypting and decrypting. */
function grantable(permission: Permission): boolean {
  if (permission.type === 'sign_event') return permission.kind !== undefined;
  return SIGNING.has(permission.type);
}

function permissionKey(permission: Permission): string {
  return permission.kind !== undefined ? `${permission.type}:${permission.kind}` : permission.type;
}

/**
 * Permissions as NIP-55 has them, checked: what Din doesn't grant ahead of
 * time (signing without a kind, spending, anything unknown) is dropped, as a
 * site's connect() permissions are, and so are duplicates.
 */
function parsePermissions(value: unknown, onlyGrantable: boolean): Permission[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: Permission[] = [];
  for (const entry of value.slice(0, MAX_PERMISSIONS)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { type, kind } = entry as { type?: unknown; kind?: unknown };
    if (typeof type !== 'string') continue;
    const permission: Permission = { type };
    if (typeof kind === 'number' && Number.isInteger(kind) && kind >= 0 && kind <= 65535) permission.kind = kind;
    else if (kind !== undefined && kind !== null) continue;
    if (type !== 'sign_event') delete permission.kind;
    if (onlyGrantable && !grantable(permission)) continue;
    const key = permissionKey(permission);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(permission);
  }
  return out;
}

function covers(permissions: Permission[], method: string, kind: number | null): boolean {
  if (!SIGNING.has(method)) return false;
  return permissions.some((p) => p.type === method && (method !== 'sign_event' || (kind !== null && p.kind === kind)));
}

/** What a login is bound to: its program's "always" key, or, for one without, its process. */
function bindingOf(client: Client): string {
  return client.key ?? `process:${client.pid}:${client.start}`;
}

/** The login's binding, if it's been given to a program. */
function loginBinding(request: NostrdApprovalRequest): LoginBinding | undefined {
  return request.client_id ? state.logins[request.client_id] : undefined;
}

/** Whether the program asking is the one its login was given to. */
function ownLogin(client: Client, request: NostrdApprovalRequest): boolean {
  return loginBinding(request)?.program === bindingOf(client);
}

/** Din Drive: the system's din-drive, run by the user's systemd, or by Din's services host. */
function isDrive(client: Client): boolean {
  if (client.key !== 'system:din-drive') return false;
  const parent = parentOf(client.pid);
  return isDinsOwn(parent) || (nameOf(parent) === 'systemd' && parentOf(parent) === 1);
}

/** Whether a process is the one that runs Din's own commands (electron/system.mts's worker). */
function isDinsOwn(pid: number): boolean {
  return pid === process.pid || (pid !== 0 && pid === servicesHostPid());
}

function driveMayDo(request: NostrdApprovalRequest, kind: number | null): boolean {
  // Its own account's, once Din knows which that is.
  if (state.drive && request.account !== state.drive) return false;
  if (request.method === 'sign_event') return kind !== null && DRIVE_KINDS.has(kind);
  if (request.method === 'nip44_encrypt' || request.method === 'nip44_decrypt') {
    return typeof request.params[0] === 'string' && request.account !== null && request.params[0] === request.account;
  }
  return false;
}

/** What a drive's login is granted of what it asks for: its own kinds, and NIP-44. */
function drivePermissions(requested: Permission[]): Permission[] {
  return requested.filter((p) =>
    p.type === 'sign_event' ? p.kind !== undefined && DRIVE_KINDS.has(p.kind) : p.type === 'nip44_encrypt' || p.type === 'nip44_decrypt',
  );
}

/** Whether an account has a drive on this computer: din-drive keeps its drive.db under the account's pubkey. */
function hasDriveState(account: string): boolean {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
  try {
    return fs.statSync(path.join(data, 'din-drive', account, 'drive.db')).isFile();
  } catch {
    return false;
  }
}

/**
 * The account Din Drive's login gets: while Settings → Drive sets it up, the
 * one Din is signed in to (nostrd's active account); after, the one it was
 * set up for. A drive set up before Din kept that falls back on the active
 * account, or the only account with a drive here, as its login got before
 * NIP-5F had logins. Null to ask the user.
 */
async function driveAccount(client: Client): Promise<string | null> {
  const reply = await options?.call('status', []);
  if (!reply || 'error' in reply) return null;
  const status = reply.result as { active?: unknown; accounts?: unknown } | null;
  const accounts = Array.isArray(status?.accounts) ? status.accounts.filter((a): a is string => typeof a === 'string' && HEX64.test(a)) : [];
  const active = typeof status?.active === 'string' && accounts.includes(status.active) ? status.active : null;
  if (driveSetups > 0 && isDinsOwn(parentOf(client.pid))) return active;
  if (state.drive) return accounts.includes(state.drive) ? state.drive : null;
  if (active && hasDriveState(active)) return active;
  const withDrive = accounts.filter(hasDriveState);
  return withDrive.length === 1 ? withDrive[0] : null;
}

/** Settings → Drive is about to run `din-drive init` (electron/drive.mts). Call what it returns when it's done. */
export function expectDriveSetup(): () => void {
  driveSetups++;
  let done = false;
  return () => {
    if (done) return;
    done = true;
    driveSetups--;
  };
}

function ruleCovers(grant: ProgramGrant | undefined, method: string, kind: number | null): boolean {
  if (!grant || EVERY_TIME.has(method)) return false;
  if (grant.methods.includes(ANY) && SIGNING.has(method)) return true;
  return method === 'sign_event' ? kind !== null && grant.kinds.includes(kind) : grant.methods.includes(method);
}

function sessionAllowed(client: Client): boolean {
  if (!client.sessionID || !client.server) return false;
  const granted = sessionGrants.get(client.sessionID);
  if (!granted) return false;
  if (startOf(granted.pid) !== granted.start) {
    sessionGrants.delete(client.sessionID);
    return false;
  }
  return granted.pid === client.server.pid && granted.start === client.server.start;
}

/** What to do without asking: allow, or ask. Logins are always asked (but Din Drive's, decided apart). */
function decide(client: Client, request: NostrdApprovalRequest, kind: number | null): 'allow' | 'ask' {
  if (request.method === LOGIN) return 'ask';
  if (isDrive(client) && driveMayDo(request, kind)) return 'allow';
  if (EVERY_TIME.has(request.method)) return 'ask';
  if (SIGNING.has(request.method)) {
    if (covers(request.granted, request.method, kind) && ownLogin(client, request)) {
      touchLogin(request);
      return 'allow';
    }
    if (processGrants.has(`${client.pid}:${client.start}`)) return 'allow';
    if (sessionAllowed(client)) return 'allow';
  }
  const grant = client.key ? state.programs[client.key] : undefined;
  if (ruleCovers(grant, request.method, kind)) {
    grant!.lastUsed = Date.now();
    scheduleSave();
    return 'allow';
  }
  return 'ask';
}

function touchLogin(request: NostrdApprovalRequest): void {
  const binding = loginBinding(request);
  if (!binding) return;
  binding.lastUsed = Date.now();
  scheduleSave();
}

/** Remember that a login was given to this program. */
function bindLogin(clientId: string | null, client: Client): void {
  if (!clientId) return;
  state.logins[clientId] = { program: bindingOf(client), name: client.name, lastUsed: Date.now() };
  const ids = Object.keys(state.logins);
  if (ids.length > MAX_LOGINS) {
    ids
      .sort((a, b) => state.logins[a].lastUsed - state.logins[b].lastUsed)
      .slice(0, ids.length - MAX_LOGINS)
      .forEach((id) => delete state.logins[id]);
  }
  void saveState().catch(() => {});
}

/**
 * Answer nostrd: `null` is no; anything else is yes, with what follows it
 * (a login's account and permissions). A yes nostrd refuses (an account it
 * no longer has) is a no, so the program isn't left waiting.
 */
function answerNostrd(id: string, allow: unknown[] | null): void {
  const call = options?.call;
  if (!call) return;
  if (!allow) {
    void call('approve', [id, 'deny']).catch(() => {});
    return;
  }
  void call('approve', [id, 'allow', ...allow])
    .then((reply) => {
      if ('error' in reply) return call('approve', [id, 'deny']);
    })
    .catch(() => {});
}

async function loadState(): Promise<void> {
  const reply = await options?.call('approver_get_state', []);
  if (!reply || 'error' in reply) return;
  const value = reply.result as Partial<State> | null;
  if (value && value.version === 1 && typeof value.programs === 'object' && value.programs) {
    const programs: Record<string, ProgramGrant> = {};
    for (const [key, grant] of Object.entries(value.programs)) {
      if (!grant || typeof grant.name !== 'string') continue;
      programs[key] = {
        name: grant.name,
        path: typeof grant.path === 'string' ? grant.path : '',
        methods: Array.isArray(grant.methods) ? grant.methods.filter((m): m is string => typeof m === 'string') : [],
        kinds: Array.isArray(grant.kinds) ? grant.kinds.filter((k): k is number => Number.isInteger(k)) : [],
        createdAt: Number(grant.createdAt) || Date.now(),
        lastUsed: Number(grant.lastUsed) || 0,
      };
    }
    const logins: Record<string, LoginBinding> = {};
    for (const [id, binding] of Object.entries(typeof value.logins === 'object' && value.logins ? value.logins : {})) {
      if (!CLIENT_ID.test(id) || !binding || typeof binding.program !== 'string') continue;
      logins[id] = {
        program: binding.program,
        name: typeof binding.name === 'string' ? binding.name : '',
        lastUsed: Number(binding.lastUsed) || 0,
      };
    }
    const drive = typeof value.drive === 'string' && HEX64.test(value.drive) ? value.drive : null;
    state = { version: 1, programs, logins, drive };
  }
  stateLoaded = true;
}

async function saveState(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  // Never over rules not read yet.
  if (!stateLoaded) return;
  await options?.call('approver_set_state', [state]);
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => void saveState().catch(() => {}), SAVE_DELAY_MS);
  saveTimer.unref();
}

function grantsChanged(): void {
  options?.sendToShell('programSigner:grants');
}

/** Answer a request the user was asked about, and take it off their screen. */
function settle(requestId: number, allow: unknown[] | null): void {
  const entry = pending.get(requestId);
  if (!entry) return;
  pending.delete(requestId);
  answerNostrd(entry.nostrdId, allow);
  options?.sendToShell('programSigner:cancel', { requestId });
  stopCheckingIfIdle();
}

function stopCheckingIfIdle(): void {
  if (pending.size === 0 && goneTimer) {
    clearInterval(goneTimer);
    goneTimer = null;
  }
}

/** Settle what a new grant now covers. */
function recheckPending(): void {
  for (const [requestId, entry] of pending) {
    if (decide(entry.client, entry.nostrd, entry.request.kind) === 'allow') settle(requestId, []);
  }
}

/** Decline what's waiting on a process that's gone: nobody's there for the answer. */
function checkGone(): void {
  for (const [requestId, entry] of pending) {
    if (startOf(entry.client.pid) !== entry.client.start) settle(requestId, null);
  }
}

/** Din Drive logging in: to its drive's account, unasked, when Din knows it. Resolves false to ask the user. */
async function logInDrive(client: Client, request: NostrdApprovalRequest): Promise<boolean> {
  const account = await driveAccount(client).catch(() => null);
  if (!account || startOf(client.pid) !== client.start) return false;
  if (state.drive !== account) {
    state.drive = account;
    void saveState().catch(() => {});
  }
  bindLogin(request.client_id, client);
  answerNostrd(request.id, [account, drivePermissions(parsePermissions(request.params[0], true))]);
  return true;
}

/** A request from nostrd (electron/nostrd.mts). */
export function onApprovalRequest(raw: unknown): void {
  const request = parseRequest(raw);
  if (!request) return;
  if (request.uid !== process.getuid?.()) {
    answerNostrd(request.id, null);
    return;
  }
  const client = identify(request);
  if (!client) {
    answerNostrd(request.id, null);
    return;
  }
  if (request.method === LOGIN && isDrive(client)) {
    void logInDrive(client, request).then((done) => done || ask(client, request));
    return;
  }
  if (decide(client, request, kindOf(request)) === 'allow') {
    answerNostrd(request.id, []);
    return;
  }
  ask(client, request);
}

/** Ask the user, from a notification (ProgramSignerHost). */
function ask(client: Client, request: NostrdApprovalRequest): void {
  const kind = kindOf(request);
  const binding = loginBinding(request);
  const requestId = nextId++;
  const shown: ProgramSignerRequest = {
    requestId,
    // Din Drive asking (a login Din couldn't answer for it): by its name in Din.
    program: isDrive(client) ? 'Din Drive' : client.name,
    path: client.exe,
    via: client.via,
    command: client.argv.map(quote).join(' '),
    client: request.client,
    url: request.url,
    image: request.image,
    method: request.method,
    params: request.method === LOGIN ? [] : request.params,
    account: request.account,
    kind,
    permissions: request.method === LOGIN ? parsePermissions(request.params[0], true) : [],
    loginOf: binding && binding.program !== bindingOf(client) ? binding.name || binding.program : null,
    canAlways: client.key !== null && !EVERY_TIME.has(request.method) && (request.method !== 'sign_event' || kind !== null),
    canAlwaysProgram: client.key !== null && SIGNING.has(request.method),
    canProcess: SIGNING.has(request.method),
    canConversation: SIGNING.has(request.method) && client.sessionID !== null,
  };
  pending.set(requestId, { nostrdId: request.id, request: shown, nostrd: request, client });
  goneTimer ??= setInterval(checkGone, CHECK_GONE_MS);
  options?.sendToShell('programSigner:request', shown);
}

/** nostrd stopped waiting (it timed out). */
export function onApprovalCancelled(id: unknown): void {
  for (const [requestId, entry] of pending) {
    if (entry.nostrdId === id) {
      pending.delete(requestId);
      options?.sendToShell('programSigner:cancel', { requestId });
    }
  }
  stopCheckingIfIdle();
}

/** The connection to nostrd closed: nothing waiting can be answered now. */
export function onApproverGone(): void {
  for (const requestId of [...pending.keys()]) {
    pending.delete(requestId);
    options?.sendToShell('programSigner:cancel', { requestId });
  }
  stopCheckingIfIdle();
}

/** Registered as nostrd's approver: read the rules. */
export function onApproverRegistered(): void {
  void loadState()
    .then(grantsChanged)
    .catch(() => {});
}

/** A display hint from the hello, if it's an https URL. */
function httpsHint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function parseRequest(raw: unknown): NostrdApprovalRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.method !== 'string' || typeof r.uid !== 'number') return null;
  return {
    id: r.id,
    uid: r.uid,
    pid: typeof r.pid === 'number' ? r.pid : null,
    pid_start: typeof r.pid_start === 'number' ? r.pid_start : null,
    client: typeof r.client === 'string' && r.client.trim() ? r.client.trim().slice(0, 64) : null,
    url: httpsHint(r.url),
    image: httpsHint(r.image),
    client_id: typeof r.client_id === 'string' && CLIENT_ID.test(r.client_id) ? r.client_id : null,
    method: r.method,
    params: Array.isArray(r.params) ? r.params : [],
    account: typeof r.account === 'string' && HEX64.test(r.account) ? r.account : null,
    granted: parsePermissions(r.granted, false),
  };
}

/** A login's answer, checked: an account, and only permissions it asked for. */
function parseLoginAnswer(request: ProgramSignerRequest, value: unknown): ProgramLoginAnswer | null {
  if (typeof value !== 'object' || value === null) return null;
  const { account, permissions } = value as { account?: unknown; permissions?: unknown };
  if (typeof account !== 'string' || !HEX64.test(account)) return null;
  const asked = new Set(request.permissions.map(permissionKey));
  return { account, permissions: parsePermissions(permissions, true).filter((p) => asked.has(permissionKey(p))) };
}

function answer(requestId: unknown, decision: unknown, login: unknown): void {
  const entry = typeof requestId === 'number' ? pending.get(requestId) : undefined;
  if (!entry) return;
  const { request, client } = entry;
  if (decision === 'deny') {
    settle(requestId as number, null);
    return;
  }
  if (request.method === LOGIN) {
    const chosen = decision === 'once' ? parseLoginAnswer(request, login) : null;
    if (!chosen) return;
    bindLogin(entry.nostrd.client_id, client);
    settle(requestId as number, [chosen.account, chosen.permissions]);
    return;
  }
  switch (decision) {
    case 'once':
      settle(requestId as number, []);
      return;
    case 'process':
      if (!request.canProcess) return;
      processGrants.add(`${client.pid}:${client.start}`);
      break;
    case 'conversation':
      if (!request.canConversation || !client.sessionID || !client.server) return;
      sessionGrants.set(client.sessionID, client.server);
      break;
    case 'always':
    case 'program': {
      if (!client.key || !(decision === 'program' ? request.canAlwaysProgram : request.canAlways)) return;
      const now = Date.now();
      const grant = state.programs[client.key] ?? { name: client.name, path: client.exe, methods: [], kinds: [], createdAt: now, lastUsed: now };
      if (decision === 'program') {
        // Everything it signs, encrypts and decrypts: the narrower rules ANY covers go.
        grant.methods = [ANY, ...grant.methods.filter((m) => !SIGNING.has(m) && m !== ANY)];
        grant.kinds = [];
      } else if (request.method === 'sign_event' && request.kind !== null) {
        if (!grant.kinds.includes(request.kind)) grant.kinds.push(request.kind);
      } else if (!grant.methods.includes(request.method)) {
        grant.methods.push(request.method);
      }
      grant.lastUsed = now;
      state.programs[client.key] = grant;
      void saveState().catch(() => {});
      grantsChanged();
      break;
    }
    default:
      return;
  }
  settle(requestId as number, []);
  recheckPending();
}

/** Forget a program, or one thing it may do (`kind` for sign_event). */
function revoke(key: unknown, method?: unknown, kind?: unknown): boolean {
  if (typeof key !== 'string' || !state.programs[key]) return false;
  if (method === undefined || method === null) {
    delete state.programs[key];
  } else {
    const grant = state.programs[key];
    if (method === 'sign_event' && typeof kind === 'number') grant.kinds = grant.kinds.filter((k) => k !== kind);
    else if (typeof method === 'string') grant.methods = grant.methods.filter((m) => m !== method);
    if (grant.kinds.length === 0 && grant.methods.length === 0) delete state.programs[key];
  }
  void saveState().catch(() => {});
  grantsChanged();
  return true;
}

/** Forget a conversation's grant (it was deleted), or every one. */
export function revokeSignerSession(sessionID?: string): void {
  if (sessionID === undefined) sessionGrants.clear();
  else sessionGrants.delete(sessionID);
}

export function registerProgramSigner(opts: Options): void {
  options = opts;
  ipcMain.handle('programSigner:pending', (event): ProgramSignerRequest[] => {
    opts.assertShellSender(event);
    return [...pending.values()].map((entry) => entry.request);
  });
  ipcMain.handle('programSigner:answer', (event, requestId: unknown, decision: unknown, login: unknown) => {
    opts.assertShellSender(event);
    answer(requestId, decision, login);
  });
  ipcMain.handle('programSigner:grants', (event): { available: boolean; programs: Record<string, ProgramGrant> } => {
    opts.assertShellSender(event);
    return { available: stateLoaded, programs: state.programs };
  });
  ipcMain.handle('programSigner:revoke', (event, key: unknown, method: unknown, kind: unknown) => {
    opts.assertShellSender(event);
    return revoke(key, method, kind);
  });
}

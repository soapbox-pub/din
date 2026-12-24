// Installing AppImages: giving a file that runs from wherever it is a place
// of its own, a launcher entry and so a pin in the Dock.
//
// An installed one is $XDG_DATA_HOME/din/appimages/<id>.AppImage, beside the
// icon it carries, with a desktop entry of Din's in the user's applications
// folder (<id>.desktop), as the App Store's are (electron/nostr-flatpaks.mts,
// which shares what's here). The entry is all the state there is: ENTRY_MARK
// in it says a file was installed as it, STORE_MARK that the App Store did.
//
// AppImages have no identity to go by. The nearest is the name of the desktop
// entry inside (`org.localsend.localsend_app`, but as often `whitenoise`),
// which anyone can claim, so it's only ever a place to install to:
//
//   - an app the system or Flatpak has under that id is never shadowed: the
//     AppImage goes beside it, as <id>-appimage;
//   - the App Store's app under it is the store's to update;
//   - another AppImage installed as it is replaced only when the user says so.
//
// Some are signed (type 2's .sha256_sig, with the key in .sig_key): the key
// comes in the file, so it says nothing about who made it, but one whose
// installed copy was signed with a key, and whose next isn't, didn't come
// from the same hands. That's refused unless the user insists.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync, { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { appImageEntryAndIcon, trash } from './files.mts';

function dataHome(): string {
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
}

export const appImageDir = (): string => path.join(dataHome(), 'din/appimages');
export const appImageFile = (id: string): string => path.join(appImageDir(), `${id}.AppImage`);
export const userApplications = (): string => path.join(dataHome(), 'applications');
export const entryFile = (id: string): string => path.join(userApplications(), `${id}.desktop`);
/** A launcher of the user's own that an installed AppImage's took the place of, kept to put back. */
const replacedFile = (id: string): string => path.join(appImageDir(), `${id}.replaced`);

/** The key in the entry of an AppImage installed from a file, naming its id. */
export const ENTRY_MARK = 'X-Din-AppImage';
/** The key in the entry of an AppImage the App Store installed. */
export const STORE_MARK = 'X-Din-Nostr-App';
/** The key naming the launcher it replaced (replacedFile). */
const REPLACED_KEY = 'X-Din-Replaced';
/** The key an AppImage's version goes by, as AppImages' own entries have it. */
const VERSION_KEY = 'X-AppImage-Version';

/** What may be an id: a file name, and nothing that hides or leads elsewhere. */
const ID = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(() => true, () => false);
}

// ---------------------------------------------------------------------------
// Desktop entries
// ---------------------------------------------------------------------------

/** The [Desktop Entry] group's keys, as written. */
export function entryValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  let inEntry = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (inEntry) break;
      inEntry = line === '[Desktop Entry]';
      continue;
    }
    const eq = line.indexOf('=');
    if (inEntry && eq > 0) values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim().replace(/\p{Cc}/gu, ''));
  }
  return values;
}

/** Whether a program is on PATH, as a desktop entry's Exec finds it. */
function onPath(command: string): boolean {
  return (process.env.PATH ?? '').split(':').some((dir) => {
    if (!dir) return false;
    try {
      fsSync.accessSync(path.join(dir, command), fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** A string as a desktop entry's value. */
const entryValue = (text: string): string => text.replace(/\\/g, '\\\\');

/** A program's path as an argument in Exec, quoted. */
const execArg = (arg: string): string => `"${arg.replace(/[\\"`$]/g, '\\$&')}"`;

/** An Exec's words, as written (quotes and all). */
const execTokens = (exec: string): string[] => exec.match(/(?:"(?:[^"\\]|\\.)*"|[^\s"])+/g) ?? [];

/**
 * The arguments an AppImage's own entry gives its program, as written: its
 * Exec's program is inside the AppImage, but what follows (Electron's
 * --no-sandbox, a %U) goes after ours.
 */
function embeddedArgs(embedded: string | null): string {
  const exec = entryValues(embedded ?? '').get('Exec');
  if (!exec) return '';
  const first = /^("(?:[^"\\]|\\.)*"|\S+)\s*/.exec(exec);
  return first && first[1] !== 'env' ? exec.slice(first[0].length) : (/%[UuFf]/.exec(exec)?.[0] ?? '');
}

/** What a user added to an app's Exec, as written: before the program (env FOO=1), and after it (--foo). */
export interface LaunchOptions {
  before: string[];
  after: string[];
}

/** An Exec's words around the program at `at`, without the ones Din or the AppImage put there. */
function optionsAround(tokens: string[], at: number, embedded: string | null): LaunchOptions {
  const theirs = execTokens(embeddedArgs(embedded));
  const before = tokens.slice(0, at);
  if (/^(?:.*\/)?appimage-run$/.test(before.at(-1) ?? '')) before.pop();
  return { before, after: tokens.slice(at + 1).filter((arg) => !/^%[A-Za-z]$/.test(arg) && !theirs.includes(arg)) };
}

/**
 * The options the user added to an installed AppImage's entry, for the one
 * that replaces it to be opened with too (Signal's --password-store, without
 * which it can't unlock its messages). Read before the new one is in place:
 * what the installed one's own entry says isn't theirs.
 */
export async function addedOptions(id: string): Promise<LaunchOptions | null> {
  const text = await fs.readFile(entryFile(id), 'utf8').catch(() => null);
  const tokens = execTokens(entryValues(text ?? '').get('Exec') ?? '');
  const at = tokens.findIndex((arg) => arg === entryValue(execArg(appImageFile(id))) || arg === appImageFile(id));
  if (at < 0) return null;
  const { entry } = await appImageEntryAndIcon(appImageFile(id)).catch(() => ({ entry: null }));
  return optionsAround(tokens, at, entry);
}

/**
 * The options in a launcher the user made that runs an AppImage itself;
 * null for one that runs something else (a script), whose options are its own.
 */
function launcherOptions(text: string, embedded: string | null): LaunchOptions | null {
  const tokens = execTokens(entryValues(text).get('Exec') ?? '');
  const at = tokens.findIndex((arg) => /\.appimage"?$/i.test(arg));
  if (at < 0) return null;
  const options = optionsAround(tokens, at, embedded);
  const [env, ...set] = options.before;
  const onlyEnv = env === undefined || (env === 'env' && set.every((arg) => /^[A-Za-z_]\w*=/.test(arg)));
  return onlyEnv ? options : null;
}

/**
 * The desktop entry for an installed AppImage: its name, its icon, and what
 * its own entry says of it (the arguments its Exec gives the program, the
 * types it opens, the window class that ties its windows to it), running the
 * AppImage itself the way Din runs any (appimage-run where there is one, as
 * on DinOS). `marks` are Din's own keys; `options` what the user added to
 * the one it replaces.
 */
export function appImageEntry(options: {
  name: string;
  file: string;
  icon: string | null;
  embedded: string | null;
  marks: Record<string, string>;
  options?: LaunchOptions | null;
}): string {
  const { name, file, icon, embedded, marks } = options;
  const own = entryValues(embedded ?? '');
  const program = [...(onPath('appimage-run') ? ['appimage-run'] : []), execArg(file)].join(' ');
  const theirs = embeddedArgs(embedded);
  const has = execTokens(theirs);
  const added = options.options?.after.filter((arg) => !has.includes(arg)) ?? [];
  const before = options.options?.before ?? [];
  const exec = [...before, entryValue(program), ...added, ...(theirs ? [theirs] : [])].join(' ');
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${entryValue(name)}`,
    `Exec=${exec}`,
    `TryExec=${entryValue(file)}`,
    ...(icon ? [`Icon=${entryValue(icon)}`] : []),
    ...['Comment', 'Categories', 'Keywords', 'MimeType', 'StartupWMClass', VERSION_KEY].flatMap((key) => {
      const value = own.get(key);
      return value ? [`${key}=${value}`] : [];
    }),
    'Terminal=false',
    ...Object.entries(marks).map(([key, value]) => `${key}=${value}`),
    '',
  ];
  return lines.join('\n');
}

export async function writeAtomically(file: string, data: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.din-tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function removeAppImageIcons(id: string): Promise<void> {
  for (const ext of ['png', 'svg']) await fs.rm(path.join(appImageDir(), `${id}.${ext}`), { force: true });
}

// ---------------------------------------------------------------------------
// Reading an AppImage
// ---------------------------------------------------------------------------

/** ELF machines (e_machine) by Flatpak arch name. */
const ELF_MACHINES: Record<number, string> = { 0x3e: 'x86_64', 0xb7: 'aarch64' };
const MACHINES: Partial<Record<string, string>> = { x64: 'x86_64', arm64: 'aarch64' };

/**
 * The arch an AppImage is built for, or null when the file isn't one: an
 * ELF executable (its runtime) with the AppImage magic, "AI" and its type,
 * at byte 8.
 */
export async function appImageArch(file: string): Promise<string | null> {
  const handle = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(20);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    if (bytesRead < head.length || !head.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return null;
    if (head[8] !== 0x41 || head[9] !== 0x49 || (head[10] !== 1 && head[10] !== 2)) return null;
    // e_machine, in the file's byte order (EI_DATA: 1 little-endian).
    const machine = head[5] === 1 ? head.readUInt16LE(18) : head.readUInt16BE(18);
    return ELF_MACHINES[machine] ?? `machine ${machine}`;
  } finally {
    await handle.close();
  }
}

interface Section {
  start: number;
  end: number;
  data: Buffer;
}

const MAX_SECTIONS = 256;
const MAX_SECTION_BYTES = 64 * 1024;

/** The signature sections of an AppImage's runtime (64-bit little-endian, as all Din runs are). */
async function signatureSections(file: string): Promise<{ signature: Section; key: Section } | null> {
  const handle = await fs.open(file, 'r');
  try {
    const read = async (start: number, size: number): Promise<Buffer | null> => {
      const data = Buffer.alloc(size);
      return (await handle.read(data, 0, size, start)).bytesRead === size ? data : null;
    };
    const head = await read(0, 64);
    if (!head || head[4] !== 2 || head[5] !== 1) return null;
    const at = Number(head.readBigUInt64LE(40));
    const [size, count, namesAt] = [head.readUInt16LE(58), head.readUInt16LE(60), head.readUInt16LE(62)];
    if (size !== 64 || count === 0 || count > MAX_SECTIONS || namesAt >= count || !Number.isSafeInteger(at)) return null;
    const table = await read(at, size * count);
    if (!table) return null;
    const section = (i: number) => ({
      name: table.readUInt32LE(i * size),
      start: Number(table.readBigUInt64LE(i * size + 24)),
      size: Number(table.readBigUInt64LE(i * size + 32)),
    });
    const strings = section(namesAt);
    if (strings.size > MAX_SECTION_BYTES || !Number.isSafeInteger(strings.start)) return null;
    const names = await read(strings.start, strings.size);
    if (!names) return null;
    const found = new Map<string, Section>();
    for (let i = 0; i < count; i += 1) {
      const { name, start, size: bytes } = section(i);
      const end = names.indexOf(0, name);
      const label = end < 0 ? '' : names.toString('latin1', name, end);
      if (label !== '.sha256_sig' && label !== '.sig_key') continue;
      if (bytes > MAX_SECTION_BYTES || !Number.isSafeInteger(start)) return null;
      const data = await read(start, bytes);
      if (data) found.set(label, { start, end: start + bytes, data });
    }
    const signature = found.get('.sha256_sig');
    const key = found.get('.sig_key');
    // Most have the sections and nothing in them.
    return signature && key && signature.data.some((b) => b !== 0) ? { signature, key } : null;
  } finally {
    await handle.close();
  }
}

/** Who signed an AppImage, as far as the key it carries says. */
export type AppImageSigner =
  | { state: 'valid'; fingerprint: string; name: string }
  /** Signed, but the signature isn't of this file (it was changed, or badly made). */
  | { state: 'bad' }
  /** Signed, and there's no gpg here to check it with. */
  | { state: 'unchecked' };

function gpg(args: string[], home: string): Promise<{ code: unknown; stdout: string }> {
  return new Promise((resolve) => {
    execFile('gpg', ['--no-options', '--batch', '--no-tty', '--homedir', home, ...args], { timeout: 30_000 }, (error, stdout) =>
      resolve({ code: error ? (error as { code?: unknown }).code ?? 1 : 0, stdout }));
  });
}

/** Text without its trailing zero padding. */
function unpadded(data: Buffer): Buffer {
  let end = data.length;
  while (end > 0 && data[end - 1] === 0) end -= 1;
  return data.subarray(0, end);
}

/** Check a signature of `digest` with the key beside it, in a keyring of its own. */
async function checkSignature(digest: string, signature: Buffer, key: Buffer): Promise<AppImageSigner> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'din-appimage-gpg-'));
  try {
    const at = (name: string): string => path.join(home, name);
    await fs.writeFile(at('digest'), digest);
    await fs.writeFile(at('signature'), unpadded(signature));
    await fs.writeFile(at('key'), unpadded(key));
    if ((await gpg(['--import', at('key')], home)).code === 'ENOENT') return { state: 'unchecked' };
    const { stdout } = await gpg(['--no-auto-key-retrieve', '--status-fd', '1', '--verify', at('signature'), at('digest')], home);
    const status = stdout.split('\n').filter((l) => l.startsWith('[GNUPG:] ')).map((l) => l.slice(9));
    // VALIDSIG's last field is the primary key's fingerprint; gpg says it for a revoked key's too.
    const fingerprint = status.find((l) => l.startsWith('VALIDSIG '))?.trim().split(' ').pop();
    if (!fingerprint || !/^[0-9A-F]{40,64}$/.test(fingerprint) || status.some((l) => l.startsWith('REVKEYSIG ') || l.startsWith('BADSIG '))) {
      return { state: 'bad' };
    }
    const name = status.map((l) => /^(?:GOODSIG|EXPKEYSIG|EXPSIG) \S+ (.*)$/.exec(l)?.[1]).find(Boolean) ?? '';
    return { state: 'valid', fingerprint, name: name.replace(/\p{C}/gu, '').slice(0, 200) };
  } finally {
    // gpg may have started a keybox daemon or an agent on it.
    execFile('gpgconf', ['--homedir', home, '--kill', 'all'], () => {
      void fs.rm(home, { recursive: true, force: true }).catch(() => {});
    });
  }
}

/** A file's SHA-256, and who signed it: what's signed is that hash with the signature's sections zeroed. */
async function digestAndSigner(file: string): Promise<{ sha256: string; signer: AppImageSigner | null }> {
  const sections = await signatureSections(file).catch(() => null);
  const whole = crypto.createHash('sha256');
  const zeroed = sections ? crypto.createHash('sha256') : null;
  let at = 0;
  for await (const value of fsSync.createReadStream(file, { highWaterMark: 1024 * 1024 })) {
    const chunk = value as Buffer;
    whole.update(chunk);
    if (sections && zeroed) {
      let part = chunk;
      for (const { start, end } of [sections.signature, sections.key]) {
        if (start >= at + chunk.length || end <= at) continue;
        if (part === chunk) part = Buffer.from(chunk);
        part.fill(0, Math.max(0, start - at), Math.min(chunk.length, end - at));
      }
      zeroed.update(part);
    }
    at += chunk.length;
  }
  return {
    sha256: whole.digest('hex'),
    signer: sections && zeroed ? await checkSignature(zeroed.digest('hex'), sections.signature.data, sections.key.data) : null,
  };
}

/** A version's numbers: 2026.12.21+3 is [2026, 12, 21, 3]. */
const versionParts = (version: string): number[] => (version.match(/\d+/g) ?? []).map(Number);

/** The version in a file's name (LocalSend-1.18.2-linux-x86-64), or null. */
const versionInName = (name: string): string | null => /(?:^|[-_ v])(\d+(?:\.\d+)+(?:[+-]\d+)?)/i.exec(name)?.[1] ?? null;

/** How a version stands to another: newer, older, or null where they don't say. */
function versionChange(from: string | null, to: string | null): 'newer' | 'older' | null {
  if (!from || !to) return null;
  const [a, b] = [versionParts(from), versionParts(to)];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) > (a[i] ?? 0) ? 'newer' : 'older';
  }
  return null;
}

/** What Din needs of the installed apps' entries, from electron/native-apps.mts. */
export interface KnownEntry {
  /** The desktop file id, with its extension. */
  id: string;
  name: string;
  argv: string[];
  startupWmClass: string | null;
  file?: string;
}

/** What an AppImage is, and what installing it would do. */
export interface AppImageInfo {
  path: string;
  name: string;
  comment: string | null;
  /** Its icon as a data: URL. */
  icon: string | null;
  version: string | null;
  size: number;
  sha256: string;
  signer: AppImageSigner | null;
  /** What it installs as (its desktop file id, without the extension). */
  id: string;
  /** What's installed under that id. */
  installed: {
    name: string;
    version: string | null;
    /** Whether it's this very file. */
    same: boolean;
    change: 'newer' | 'older' | null;
    /** Installed by the App Store, which updates it. */
    store: boolean;
    /** The installed one is signed, and this one isn't by the same key. */
    signerChanged: boolean;
    /** Both are signed with the same key. */
    sameSigner: boolean;
  } | null;
  /** A launcher the user made for the app; `required` when the new one's takes its file name. */
  launcher: { name: string; command: string; required: boolean } | null;
  /** Why it can't be installed, if it can't. */
  problem: string | null;
}

/** A name for an AppImage with no entry inside, from its file's: "Foo-1.2-x86_64.AppImage" is Foo. */
function nameOfFile(name: string): string {
  const bare = name.replace(/\.appimage$/i, '');
  return bare.replace(/[-_ ](?:v?\d.*|linux.*|x86.*|amd64.*|aarch64.*|arm64.*)$/i, '') || bare;
}

interface Inspected {
  info: AppImageInfo;
  embedded: string | null;
  iconData: { data: Buffer; type: string } | null;
  launcherFile: string | null;
}

/**
 * Read an AppImage without running any of it. `fileName` is what it's called
 * where it came from; `known` the entries of the apps installed now.
 */
async function read(file: string, fileName: string, known: Map<string, KnownEntry>): Promise<Inspected> {
  const stats = await fs.stat(file);
  const built = stats.isFile() ? await appImageArch(file) : null;
  if (!built) throw new Error(`${fileName} isn’t an AppImage`);
  const [{ entry: embedded, entryName, icon }, { sha256, signer }] = await Promise.all([appImageEntryAndIcon(file), digestAndSigner(file)]);
  const own = entryValues(embedded ?? '');
  const name = own.get('Name')?.slice(0, 200) || nameOfFile(fileName);
  const version = own.get(VERSION_KEY)?.slice(0, 64) || versionInName(fileName);

  let id = (entryName ?? nameOfFile(fileName)).replace(/\.desktop$/, '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9_]+/, '').slice(0, 100);
  if (!ID.test(id)) id = 'appimage';
  // An app of the system's, or a Flatpak, stays what its id opens.
  const there = known.get(`${id}.desktop`);
  if (there?.file && !there.file.startsWith(userApplications() + path.sep)) id = `${id}-appimage`;

  let installed: AppImageInfo['installed'] = null;
  const text = await fs.readFile(entryFile(id), 'utf8').catch(() => null);
  const current = entryValues(text ?? '');
  const store = current.get(STORE_MARK) === id;
  const ours = store || current.get(ENTRY_MARK) === id;
  if (ours && (await exists(appImageFile(id)))) {
    const other = await digestAndSigner(appImageFile(id));
    const was = other.signer?.state === 'valid' ? other.signer.fingerprint : null;
    const now = signer?.state === 'valid' ? signer.fingerprint : null;
    const installedVersion = current.get(VERSION_KEY) ?? null;
    const same = other.sha256 === sha256;
    installed = {
      name: current.get('Name') ?? id,
      version: installedVersion,
      same,
      change: same ? null : versionChange(installedVersion, version),
      store,
      signerChanged: was !== null && was !== now,
      sameSigner: was !== null && was === now,
    };
  }

  // A launcher they made for it themselves: the same file name, or the same app by its name and window class.
  const wmClass = own.get('StartupWMClass')?.toLowerCase();
  let launcher: AppImageInfo['launcher'] = null;
  let launcherFile: string | null = null;
  if (!ours) {
    const sameFile = text === null ? null : entryFile(id);
    const mine = [...known.values()].find((e) =>
      e.file && (e.file === sameFile || (path.dirname(e.file) === userApplications()
        && !!wmClass && e.startupWmClass?.toLowerCase() === wmClass && e.name.toLowerCase() === name.toLowerCase()
        && !e.argv.some((arg) => path.dirname(arg) === appImageDir()))));
    launcherFile = sameFile ?? mine?.file ?? null;
    if (launcherFile) {
      launcher = {
        name: mine?.name ?? current.get('Name') ?? path.basename(launcherFile),
        command: mine?.argv.join(' ') ?? current.get('Exec') ?? '',
        required: launcherFile === entryFile(id),
      };
    }
  }

  const machine = MACHINES[process.arch];
  return {
    info: {
      path: file,
      name,
      comment: own.get('Comment')?.slice(0, 500) || null,
      icon: icon ? `data:${icon.type};base64,${icon.data.toString('base64')}` : null,
      version,
      size: stats.size,
      sha256,
      signer,
      id,
      installed,
      launcher,
      problem: built !== machine
        ? `It’s built for ${built} computers, and this one is ${machine ?? process.arch}.`
        : store && !installed?.same
          ? `${installed?.name ?? name} is installed from the App Store, which updates it. Remove it there first to install this file.`
          : null,
    },
    embedded,
    iconData: icon,
    launcherFile,
  };
}

/** What an AppImage is, and what installing it would do, without running any of it. */
export async function inspectAppImage(file: string, known: Map<string, KnownEntry>): Promise<AppImageInfo> {
  return (await read(file, path.basename(file), known)).info;
}

// ---------------------------------------------------------------------------
// Installing and removing
// ---------------------------------------------------------------------------

let queue: Promise<unknown> = Promise.resolve();

/** Run one change after any running now. */
function serially<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

export interface AppImageInstall {
  file: string;
  /** The hash of the file the user was shown, which is the one to install. */
  sha256: string;
  /** Put Din's launcher in place of the one the user made. */
  replaceLauncher: boolean;
  /** Install it though the installed one was signed by someone else. */
  allowSignerChange: boolean;
}

/**
 * Install an AppImage, or replace the installed one with it. It's copied
 * (which costs nothing on DinOS's Btrfs) and checked first, so what's
 * installed is what was shown; one in Downloads then goes from there, having
 * moved, and one anywhere else stays, since something may run it from there.
 */
export function installAppImage(request: AppImageInstall, known: Map<string, KnownEntry>): Promise<{ id: string; name: string; replaced: string | null }> {
  return serially(async () => {
    const { file } = request;
    await fs.mkdir(appImageDir(), { recursive: true });
    const staging = await fs.mkdtemp(path.join(appImageDir(), '.staging-'));
    try {
      const staged = path.join(staging, 'app.AppImage');
      await fs.copyFile(file, staged, fsConstants.COPYFILE_FICLONE);
      const { info, embedded, iconData, launcherFile } = await read(staged, path.basename(file), known);
      const { id, name, installed, launcher } = info;
      if (info.sha256 !== request.sha256) throw new Error(`${path.basename(file)} has changed. Open it again to see what it is now.`);
      if (info.problem) throw new Error(info.problem);
      if (installed?.signerChanged && !request.allowSignerChange) {
        throw new Error(`${name} isn’t signed by who signed the one installed.`);
      }
      if (launcher?.required && !request.replaceLauncher) {
        throw new Error(`Your own launcher for ${launcher.name} is in the way.`);
      }
      if (installed?.same) return { id, name, replaced: null };

      const old = installed ? await digestAndSigner(appImageFile(id)) : null;
      const was = entryValues(await fs.readFile(entryFile(id), 'utf8').catch(() => ''));
      let replaced = was.get(ENTRY_MARK) === id ? was.get(REPLACED_KEY) ?? null : null;
      const replacing = launcherFile && request.replaceLauncher ? launcherFile : null;
      const options = replacing
        ? launcherOptions(await fs.readFile(replacing, 'utf8'), embedded)
        : installed ? await addedOptions(id) : null;

      await fs.chmod(staged, 0o755);
      await removeAppImageIcons(id);
      const iconFile = iconData ? path.join(appImageDir(), `${id}.${iconData.type === 'image/svg+xml' ? 'svg' : 'png'}`) : null;
      if (iconData && iconFile) await writeAtomically(iconFile, iconData.data);
      // A running copy keeps the file it started from.
      await fs.rename(staged, appImageFile(id));
      if (replacing) {
        await fs.rename(replacing, replacedFile(id));
        replaced = path.basename(replacing);
      }
      await writeAtomically(entryFile(id), appImageEntry({
        name,
        file: appImageFile(id),
        icon: iconFile,
        // Its version, where only the file's name said it.
        embedded: info.version && embedded && !entryValues(embedded).has(VERSION_KEY)
          ? embedded.replace(/^\[Desktop Entry\][^\n]*$/m, `$&\n${VERSION_KEY}=${info.version}`)
          : embedded,
        marks: { [ENTRY_MARK]: id, ...(replaced ? { [REPLACED_KEY]: replaced } : {}) },
        options,
      }));
      if (old) forgetExtraction(old.sha256);

      // Where nothing says which folder Downloads is, Electron says home: not all of that.
      const named = app.getPath('downloads');
      const downloads = path.resolve(named) === os.homedir() ? path.join(named, 'Downloads') : named;
      if (file.startsWith(downloads + path.sep) && (await fs.lstat(file)).isFile()) await fs.rm(file, { force: true });
      return { id, name, replaced: replacing ? path.basename(replacing) : null };
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  });
}

/**
 * Remove an AppImage installed from a file: the file goes to the Trash (it
 * may be the only copy), and a launcher it replaced comes back. Its settings
 * stay, as they do for any app.
 */
export function uninstallAppImage(id: string): Promise<void> {
  return serially(async () => {
    const entry = entryValues(await fs.readFile(entryFile(id), 'utf8').catch(() => ''));
    if (!ID.test(id) || entry.get(ENTRY_MARK) !== id) throw new Error('That app wasn’t installed from an AppImage');
    const file = appImageFile(id);
    if (await exists(file)) {
      const { sha256 } = await digestAndSigner(file);
      await trash(file);
      forgetExtraction(sha256);
    }
    await fs.rm(entryFile(id), { force: true });
    await removeAppImageIcons(id);
    const replaced = entry.get(REPLACED_KEY);
    if (replaced && path.basename(replaced) === replaced && replaced.endsWith('.desktop') && (await exists(replacedFile(id)))) {
      const back = path.join(userApplications(), replaced);
      if (!(await exists(back))) await fs.rename(replacedFile(id), back);
    }
  });
}

/** Whether a program is running from a folder. */
function inUse(dir: string): boolean {
  return fsSync.readdirSync('/proc').some((pid) => {
    if (!/^\d+$/.test(pid)) return false;
    try {
      return fsSync.readlinkSync(`/proc/${pid}/exe`).startsWith(dir + path.sep);
    } catch {
      return false;
    }
  });
}

/**
 * Delete what appimage-run unpacked of an AppImage that's gone (it keeps one
 * folder per file it has ever run, by its hash, and never deletes any), once
 * nothing runs from it. Tried again later for one that's still closing.
 */
function forgetExtraction(sha256: string, delays = [10_000, 60_000, 600_000]): void {
  const dir = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'appimage-run', sha256);
  if (!/^[0-9a-f]{64}$/.test(sha256) || !fsSync.existsSync(dir)) return;
  const [next, ...rest] = delays;
  if (!inUse(dir)) void fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  else if (next) setTimeout(() => forgetExtraction(sha256, rest), next).unref();
}

// ---------------------------------------------------------------------------
// Opening one that isn't installed
// ---------------------------------------------------------------------------

/** The files the user has chosen to open as they are, so they aren't asked again. */
const openedFile = (): string => path.join(appImageDir(), 'opened.json');
const MAX_OPENED = 500;

/** A file as it is now: another under its name, or it changed, is another. It may move. */
function fileKey(file: string): string {
  const { ino, size, mtimeMs } = fsSync.statSync(file);
  return `${ino}:${size}:${Math.floor(mtimeMs)}`;
}

function openedKeys(): string[] {
  try {
    const parsed: unknown = JSON.parse(fsSync.readFileSync(openedFile(), 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** Whether the user has chosen to open this file without installing it. */
export function openedBefore(file: string): boolean {
  return openedKeys().includes(fileKey(file));
}

export async function rememberOpened(file: string): Promise<void> {
  const key = fileKey(file);
  await writeAtomically(openedFile(), JSON.stringify([...openedKeys().filter((k) => k !== key), key].slice(-MAX_OPENED)));
}

/** The id an AppImage's very contents are installed as, or null. */
export async function installedAs(file: string): Promise<string | null> {
  const { size } = await fs.stat(file);
  const names = (await fs.readdir(appImageDir()).catch(() => [] as string[])).filter((n) => n.endsWith('.AppImage'));
  let sha256: string | null = null;
  for (const name of names) {
    const other = path.join(appImageDir(), name);
    if (other !== file) {
      if ((await fs.stat(other).catch(() => null))?.size !== size) continue;
      sha256 ??= await hashOf(file);
      if ((await hashOf(other)) !== sha256) continue;
    }
    return name.slice(0, -'.AppImage'.length);
  }
  return null;
}

async function hashOf(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fsSync.createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

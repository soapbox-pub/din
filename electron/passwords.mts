// Passwords: Din's password manager (window.dinos.passwords, the Passwords
// app's `passwords` bridge, and the Web Browser's autofill).
//
// The vault is a KeePass file, KDBX 4, at ~/.local/share/din/Passwords.kdbx,
// so KeePassXC, Strongbox and the rest open it too. Only this process ever
// holds it open: the desktop and the app get items through these handlers,
// and pages only the one login the user picks, filled by
// passwords-preload.cjs.
//
// Unlocking at login: deriving the vault's key from its password (Argon2,
// in passwords-kdf.mts's worker) gives a key that opens the file, and that
// key - not the password, which is usually the computer's - is kept: sealed
// with dindaemon's key beside the vault on DinOS (keptKey), out of reach of
// the user's other programs, or elsewhere in the login keyring
// (secret-service.mts), which the boot screen's password unlocks. Having
// it gives what having the file does with a lot of guessing; it can't be
// turned back into the password. To keep it valid the vault is
// saved with the same KDF salt each time (KeePass draws a new one), and a new
// one only when its password changes. A save by another app does draw one,
// and then the next unlock asks for the password once.
//
// Settings → Password re-keys the vault with the computer's other passwords
// (lock.mts calls computerPasswordChanged), when the vault's password is the
// computer's old one.
//
// The vault is made with the computer's password, unasked, wherever Din is
// given that password first. At the first boot after the Installer, Din never
// sees it: din-keyring (os/din-keyring.py), creating the login keyring with the
// boot screen's password, derives a key for a new vault from it, with this
// file's KDF and a salt of its own, and leaves that in the keyring
// (NEW_KEY_ATTRIBUTES); the vault is made from it here, with that salt, so the
// password opens it like any other. Setup after erasing gives Din the
// password itself (erase.mts calls computerPasswordSet). A computer that got
// neither has Passwords' setup screen offer the computer's password, which
// din-password checks.
//
// Autofill: the preload reports focus on a login field. If the vault has
// logins for the frame's site (or could make one up, for a new password),
// the desktop draws the choices below the field, and the pick comes back
// here, where the login's site is checked against the frame's actual URL
// before anything is sent to it. A submitted login the vault doesn't have
// becomes an offer to save it, which the desktop shows.
//
// A verification code field gets the codes from the user's texts and mail lately
// instead (verification-codes.mts), vault or no vault; the one picked goes to the
// frame that asked, if it's still on the same site. A code arriving while the
// cursor is in such a field brings the suggestions up there.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { spawn } from 'node:child_process';
import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, clipboard, ipcMain, webContents } from 'electron';
import type { WebContents, WebFrameMain } from 'electron';
import type { Kdbx, KdbxEntry, KdbxGroup } from 'kdbxweb';
import { getDomain, getDomainWithoutSuffix } from 'tldts-experimental';
import type { KdfRequest } from './passwords-kdf.mts';
import { parseCsvExport, parseJsonExport, type ImportedItem, type ParsedExport } from './passwords-import.mts';
import { onCode, recentCodes, type CodeSource, type VerificationCode } from './verification-codes.mts';
import { CARD_FIELDS, CARD_TAG, cardSummary, digitsOf, formatExpiry, luhn, parseCard, parseExpiry, readCard, type CardDetails, type CardSummary } from './passwords-cards.mts';
import { sealingMethod, seal, unseal } from './sealing.mts';
import { deleteSecret, lookupSecret, storeSecret, type SecretLookup } from './secret-service.mts';

const require = createRequire(import.meta.url);

const KDF_WORKER = path.join(import.meta.dirname, `passwords-kdf${path.extname(import.meta.filename)}`);
const DATA_HOME = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const VAULT_FILE = path.join(DATA_HOME, 'din', 'Passwords.kdbx');
const KEYRING_ATTRIBUTES = { application: 'din', 'din-secret': 'passwords-key', file: VAULT_FILE };
/** Where dindaemon seals the vault's key: beside the vault (keptKey). */
const SEALED_KEY_FILE = path.join(DATA_HOME, 'din', 'Passwords.key');
/** A key for a vault not made yet, from din-keyring; os/din-keyring.py names it the same. */
const NEW_KEY_ATTRIBUTES = { application: 'din', 'din-secret': 'passwords-new-key', file: VAULT_FILE };
const PASSWORD_HELPER = process.env.DIN_PASSWORD;
const LIVE_MARK = '/run/din/live';
const SETUP_MARK = '/var/lib/din/setup';

/** New vaults' Argon2id: 64 MiB, about half a second. */
const KDF_MEMORY = 64 * 1024 * 1024;
const KDF_ITERATIONS = 8;
const KDF_PARALLELISM = 2;

/** The tag KeePass apps show; Passwords' Favorites. */
const FAVORITE_TAG = 'Favorite';
const STANDARD_FIELDS = new Set(['Title', 'UserName', 'Password', 'URL', 'Notes', 'otp']);
/** A passkey's fields, as KeePassXC keeps them (and Strongbox's two of its own): never shown or edited as fields. */
const PASSKEY_FIELD = /^KP(EX|XC)_PASSKEY_/;
/** The tag KeePassXC gives an item with a passkey. */
const PASSKEY_TAG = 'Passkey';
const MAX_TEXT = 64 * 1024;
const CLIPBOARD_CLEAR_MS = 90_000;
const OFFER_TTL_MS = 10 * 60_000;

// ---------------------------------------------------------------------------
// What the desktop and the app see (src/lib/passwords.ts mirrors these)
// ---------------------------------------------------------------------------

export interface PasswordsState {
  exists: boolean;
  locked: boolean;
  /** Where the vault is. */
  file: string;
  /** Whether it opens at login, from its kept key (keptKey). */
  autoUnlock: boolean;
  /** Sites (origins) the browser never offers to save a password for. */
  never: string[];
  /** Whether the computer has a password a new vault can be made with (`createWithComputerPassword`). */
  computerPassword: boolean;
}

export interface PasswordSummary {
  id: string;
  title: string;
  username: string;
  url: string;
  groupId: string;
  kind: 'login' | 'note' | 'card';
  favorite: boolean;
  /** Whether it has a verification code (TOTP). */
  otp: boolean;
  /** Whether that's all it has: an authenticator app's code on its own, with nothing to sign in with. */
  codeOnly: boolean;
  /** Whether it has a passkey. */
  passkey: boolean;
  /** A card's network, last four digits and expiry (passwords-cards.mts). */
  card: CardSummary | null;
  trashed: boolean;
  created: number;
  modified: number;
}

export interface PasswordField {
  name: string;
  value: string;
  protected: boolean;
}

export interface PasswordItem extends PasswordSummary {
  password: string;
  notes: string;
  /** An otpauth:// URI or a bare base32 secret, as KeePassXC keeps it. */
  otpUri: string;
  fields: PasswordField[];
  tags: string[];
  /** Its passkey: the site (relying party) it signs in to, and the account. */
  passkeyDetails: { rpId: string; username: string } | null;
  /** A card's details; its fields aren't in `fields`. */
  cardDetails: CardDetails | null;
}

export interface PasswordItemInput {
  id?: string;
  groupId?: string;
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  otpUri: string;
  fields: PasswordField[];
  favorite: boolean;
  /** A card: written to its fields (CARD_FIELDS), and tagged one. */
  card?: CardDetails | null;
}

export interface PasswordGroup {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  /** The recycle bin, which Passwords calls Recently Deleted. */
  trash: boolean;
}

export interface PasswordList {
  rootId: string;
  items: PasswordSummary[];
  groups: PasswordGroup[];
}

export interface GenerateOptions {
  /** `apple`: three hyphenated groups of six, like Safari's. */
  style?: 'apple' | 'random';
  length?: number;
  numbers?: boolean;
  symbols?: boolean;
}

type CopyField = 'username' | 'password' | 'otp' | 'url' | 'notes' | 'cardNumber' | 'cardExpiry' | 'cardCode' | 'cardholder' | { field: string };

export interface ImportOptions {
  /** The file's name, which a KeePass file's folder is named after. */
  name: string;
  /** A KeePass file's password. */
  password?: string;
  /** A KeePass file's key file. */
  keyFile?: ArrayBuffer | Uint8Array;
}

export interface ImportResult {
  /** Where it came from: "KeePass", "Google Passwords", "Bitwarden"… */
  source: string;
  added: number;
  /** Already in the vault. */
  skipped: number;
  /** Verification codes put on logins the vault already had, rather than added as items. */
  attached: number;
  /** Verification codes left out, of a kind Passwords can't work out. */
  unsupported: number;
  /** The folder a KeePass file's items went in; null when they went in at the top. */
  folderId: string | null;
}

// ---------------------------------------------------------------------------
// Key derivation
// ---------------------------------------------------------------------------

interface DerivedKey {
  /** The KDF salt it was derived with, base64. */
  salt: string;
  key: Uint8Array;
}

/** The open vault's derived key; KDF runs with its salt answer with it. */
let knownKey: DerivedKey | null = null;
/** The last key actually derived. */
let lastDerived: DerivedKey | null = null;
/** Derive for real even with `knownKey`'s salt (checking a password). */
let bypassKnownKey = false;

function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

function runKdf(request: KdfRequest): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(KDF_WORKER, { workerData: request });
    worker.once('message', (message: { key?: Uint8Array; error?: string }) => {
      void worker.terminate();
      if (message.key) resolve(message.key);
      else reject(new Error(message.error ?? 'Couldn\'t derive the key'));
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`The key derivation stopped (${code})`));
    });
  });
}

let kdbxwebModule: typeof import('kdbxweb') | null = null;

/**
 * KeePass's library, loaded the first time a vault is opened, made or
 * imported: a computer that never uses Passwords doesn't hold it.
 */
function kdbx(): typeof import('kdbxweb') {
  if (kdbxwebModule) return kdbxwebModule;
  const kdbxweb = require('kdbxweb') as typeof import('kdbxweb');
  kdbxweb.CryptoEngine.setArgon2Impl(async (password, salt, memory, iterations, length, parallelism, type, version) => {
    if (version !== 0x13) throw new Error('This vault uses an old version of Argon2. Open it in KeePassXC and save it again.');
    const saltId = Buffer.from(salt).toString('base64');
    if (knownKey && !bypassKnownKey && knownKey.salt === saltId) return arrayBuffer(knownKey.key);
    const key = await runKdf({
      password: new Uint8Array(password),
      salt: new Uint8Array(salt),
      memory,
      iterations,
      length,
      parallelism,
      type,
    });
    lastDerived = { salt: saltId, key };
    return arrayBuffer(key);
  });
  kdbxwebModule = kdbxweb;
  return kdbxweb;
}

// ---------------------------------------------------------------------------
// The vault
// ---------------------------------------------------------------------------

interface OpenVault {
  db: Kdbx;
  /** The file as last read or written here (mtime and size), to notice other apps' saves. */
  stamp: string | null;
}

let vault: OpenVault | null = null;
/** Locked by the user: stays so until the password is typed. */
let lockedByUser = false;
let settings: { autoUnlock: boolean; never: string[] } = { autoUnlock: true, never: [] };
let options: Options | null = null;

/** Vault operations, one at a time. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

function settingsFile(): string {
  return path.join(app.getPath('userData'), 'passwords.json');
}

async function loadSettings(): Promise<void> {
  try {
    const saved = JSON.parse(await fs.readFile(settingsFile(), 'utf8')) as Partial<typeof settings>;
    settings = {
      autoUnlock: saved.autoUnlock !== false,
      never: Array.isArray(saved.never) ? saved.never.filter((o): o is string => typeof o === 'string') : [],
    };
  } catch {
    // None yet.
  }
}

async function saveSettings(): Promise<void> {
  await fs.writeFile(settingsFile(), JSON.stringify(settings, null, 2));
}

async function fileStamp(): Promise<string | null> {
  try {
    const stat = await fs.stat(VAULT_FILE);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

async function readVaultFile(): Promise<ArrayBuffer> {
  const data = await fs.readFile(VAULT_FILE);
  return arrayBuffer(data);
}

async function writeVaultFile(data: ArrayBuffer): Promise<void> {
  await fs.mkdir(path.dirname(VAULT_FILE), { recursive: true, mode: 0o700 });
  const temp = `${VAULT_FILE}.${process.pid}.tmp`;
  const handle = await fs.open(temp, 'w', 0o600);
  try {
    await handle.writeFile(Buffer.from(data));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temp, VAULT_FILE);
}

function kdfSalt(db: Kdbx): string | null {
  const salt = db.header.kdfParameters?.get('S');
  return salt instanceof ArrayBuffer ? Buffer.from(salt).toString('base64') : null;
}

function usesArgon2(db: Kdbx): boolean {
  if (db.versionMajor < 4) return false;
  const uuid = db.header.kdfParameters?.get('$UUID');
  if (!(uuid instanceof ArrayBuffer)) return false;
  const id = Buffer.from(uuid).toString('base64');
  return id === kdbx().Consts.KdfId.Argon2id || id === kdbx().Consts.KdfId.Argon2d;
}

function useOurKdf(db: Kdbx): void {
  if (db.versionMajor < 4) db.upgrade();
  db.setKdf(kdbx().Consts.KdfId.Argon2id);
  const params = db.header.kdfParameters;
  if (!params) return;
  const { ValueType } = kdbx().VarDictionary;
  params.set('M', ValueType.UInt64, new (kdbx().Int64)(KDF_MEMORY));
  params.set('I', ValueType.UInt64, new (kdbx().Int64)(KDF_ITERATIONS));
  params.set('P', ValueType.UInt32, KDF_PARALLELISM);
}

/** Vaults whose next save should draw a new KDF salt (a new password). */
const freshSalt = new WeakSet<Kdbx>();

/** Keep the KDF salt across saves, so the key in the keyring keeps opening the file. */
function pinKdfSalt(db: Kdbx): void {
  const header = db.header;
  const generate = header.generateSalts.bind(header);
  header.generateSalts = () => {
    const salt = header.kdfParameters?.get('S');
    generate();
    if (freshSalt.has(db)) {
      freshSalt.delete(db);
      return;
    }
    if (salt instanceof ArrayBuffer) header.kdfParameters?.set('S', kdbx().VarDictionary.ValueType.Bytes, salt);
  };
}

function exists(): Promise<boolean> {
  return fileStamp().then((stamp) => stamp !== null);
}

async function state(): Promise<PasswordsState> {
  return {
    exists: await exists(),
    locked: !vault,
    file: VAULT_FILE,
    autoUnlock: settings.autoUnlock,
    never: [...settings.never],
    computerPassword: !!PASSWORD_HELPER && !existsSync(LIVE_MARK) && !existsSync(SETUP_MARK),
  };
}

let changeTimer: ReturnType<typeof setTimeout> | null = null;
/** Told when the vault locks, unlocks or changes (passkeys.mts). */
const changeListeners = new Set<() => void>();
function notifyChanged(): void {
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    void state().then((s) => options?.sendToShell('passwords:changed', s));
    for (const listener of changeListeners) listener();
  }, 50);
}

// The vault's key, kept to open it at login: sealed with dindaemon's key in
// a file beside the vault where there's dindaemon (DinOS), so nothing else
// running as the user can take it; in the login keyring elsewhere, where any
// program of the user's could. A key kept in the keyring from before
// dindaemon moves to the file the first time it's read.

async function writeSealedKey(secret: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(SEALED_KEY_FILE), { recursive: true, mode: 0o700 });
  const tmp = `${SEALED_KEY_FILE}.tmp`;
  await fs.writeFile(tmp, await seal(secret.toString('utf8')), { mode: 0o600 });
  await fs.rename(tmp, SEALED_KEY_FILE);
}

async function keptKey(): Promise<SecretLookup> {
  if (sealingMethod() !== 'dindaemon') return lookupSecret(KEYRING_ATTRIBUTES);
  let sealed: string | null = null;
  try {
    sealed = await fs.readFile(SEALED_KEY_FILE, 'utf8');
  } catch {
    // None yet: perhaps still in the keyring.
  }
  if (sealed !== null) {
    try {
      const secret = Buffer.from(await unseal(sealed.trim()), 'utf8');
      // One left in the keyring by a start without dindaemon.
      void deleteSecret(KEYRING_ATTRIBUTES);
      return { state: 'found', secret };
    } catch (error) {
      console.warn('[passwords] the kept key can’t be opened:', error);
      return { state: 'missing' };
    }
  }
  const found = await lookupSecret(KEYRING_ATTRIBUTES);
  if (found.state === 'found') {
    await writeSealedKey(found.secret);
    await deleteSecret(KEYRING_ATTRIBUTES);
  }
  return found;
}

async function keepKey(secret: Buffer): Promise<void> {
  if (sealingMethod() !== 'dindaemon') {
    await storeSecret('Passwords (Din)', KEYRING_ATTRIBUTES, secret);
    return;
  }
  await writeSealedKey(secret);
  await deleteSecret(KEYRING_ATTRIBUTES);
}

async function forgetKey(): Promise<void> {
  await fs.rm(SEALED_KEY_FILE, { force: true }).catch(() => {});
  await deleteSecret(KEYRING_ATTRIBUTES);
}

/** The kept copy of the open vault's key, refreshed. */
async function rememberKey(): Promise<void> {
  if (!settings.autoUnlock || !knownKey) return;
  await keepKey(Buffer.from(JSON.stringify({ salt: knownKey.salt, key: Buffer.from(knownKey.key).toString('base64') })));
}

function isWrongKey(error: unknown): boolean {
  return error instanceof kdbx().KdbxError && error.code === kdbx().Consts.ErrorCodes.InvalidKey;
}

function opened(db: Kdbx, stamp: string | null): void {
  pinKdfSalt(db);
  vault = { db, stamp };
  lockedByUser = false;
  const salt = kdfSalt(db);
  if (lastDerived && lastDerived.salt === salt) knownKey = lastDerived;
  notifyChanged();
}

async function unlockWithPassword(password: string): Promise<void> {
  if (vault) return;
  knownKey = null;
  lastDerived = null;
  const stamp = await fileStamp();
  if (!stamp) throw new Error('There are no passwords to unlock yet');
  const credentials = new (kdbx().Credentials)(kdbx().ProtectedValue.fromString(password));
  let db: Kdbx;
  try {
    db = await kdbx().Kdbx.load(await readVaultFile(), credentials);
  } catch (error) {
    if (isWrongKey(error)) throw new Error('That password is incorrect', { cause: error });
    throw error;
  }
  opened(db, stamp);
  if (!usesArgon2(db)) {
    // Older KeePass files use a KDF Din can't keep a key for; bring the file up to date.
    useOurKdf(db);
    await save();
  }
  void rememberKey();
}

type AutoUnlock = 'unlocked' | 'retry' | 'no';

/** A kept key: `{ salt, key }`, both base64. */
function parseKey(secret: Buffer): DerivedKey | null {
  try {
    const parsed = JSON.parse(secret.toString()) as { salt?: unknown; key?: unknown };
    if (typeof parsed.salt !== 'string' || typeof parsed.key !== 'string') return null;
    return { salt: parsed.salt, key: new Uint8Array(Buffer.from(parsed.key, 'base64')) };
  } catch {
    return null;
  }
}

/** The first boot's vault, made from the key din-keyring left for it. */
async function createFromKeyring(): Promise<AutoUnlock> {
  const found = await lookupSecret(NEW_KEY_ATTRIBUTES);
  if (found.state === 'locked' || found.state === 'unavailable') return 'retry';
  if (found.state !== 'found') return 'no';
  const key = parseKey(found.secret);
  const salt = key ? Buffer.from(key.salt, 'base64') : null;
  if (!key || !salt || salt.length !== 32 || key.key.length !== 32) {
    void deleteSecret(NEW_KEY_ATTRIBUTES);
    return 'no';
  }
  if (vault) return 'unlocked';
  if (await exists()) return 'no';
  knownKey = key;
  lastDerived = null;
  // The key stands in for the password, as in unlockFromKeyring: KDF runs
  // with its salt answer with it.
  const db = kdbx().Kdbx.create(new (kdbx().Credentials)(kdbx().ProtectedValue.fromString('')), 'Passwords');
  useOurKdf(db);
  db.header.kdfParameters?.set('S', kdbx().VarDictionary.ValueType.Bytes, arrayBuffer(salt));
  opened(db, null);
  try {
    await save();
  } catch (error) {
    vault = null;
    knownKey = null;
    console.warn('[passwords] making the vault from the keyring:', error);
    return 'no';
  }
  await rememberKey();
  void deleteSecret(NEW_KEY_ATTRIBUTES);
  return 'unlocked';
}

async function unlockFromKeyring(): Promise<AutoUnlock> {
  if (vault) return 'unlocked';
  if (!(await exists())) return createFromKeyring();
  if (!settings.autoUnlock || lockedByUser) return 'no';
  const found = await keptKey();
  if (found.state === 'locked' || found.state === 'unavailable') return 'retry';
  if (found.state !== 'found') return 'no';
  const key = parseKey(found.secret);
  if (!key) return 'no';
  if (vault) return 'unlocked';
  knownKey = key;
  lastDerived = null;
  try {
    const stamp = await fileStamp();
    // The key stands in for the password: KDF runs with its salt answer with it.
    const db = await kdbx().Kdbx.load(await readVaultFile(), new (kdbx().Credentials)(kdbx().ProtectedValue.fromString('')));
    lastDerived = key;
    opened(db, stamp);
    return 'unlocked';
  } catch (error) {
    knownKey = null;
    // Another app saved the vault with a new salt: the password opens it next.
    if (isWrongKey(error)) void forgetKey();
    else console.warn('[passwords] unlocking from the keyring:', error);
    return 'no';
  }
}

/** At login, the keyring may still be locked for a few seconds: try a while. */
function scheduleAutoUnlock(attempt = 0): void {
  void serial(unlockFromKeyring).then(
    (result) => {
      if (result === 'retry' && attempt < 45) setTimeout(() => scheduleAutoUnlock(attempt + 1), 2000);
    },
    () => {},
  );
}

function lock(): void {
  vault = null;
  knownKey = null;
  lastDerived = null;
  lockedByUser = true;
  hideSuggestions();
  for (const offer of offers.values()) clearTimeout(offer.timer);
  offers.clear();
  notifyChanged();
}

async function create(password: string): Promise<void> {
  if (vault || (await exists())) throw new Error('There\'s already a vault');
  if (!password) throw new Error('A password is needed');
  knownKey = null;
  lastDerived = null;
  const db = kdbx().Kdbx.create(new (kdbx().Credentials)(kdbx().ProtectedValue.fromString(password)), 'Passwords');
  useOurKdf(db);
  opened(db, null);
  await save();
}

/** Whether `password` is the computer's, by din-password (os/din-password.py). */
function isComputerPassword(password: string): Promise<boolean> {
  if (!PASSWORD_HELPER || password.includes('\n')) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn('sudo', ['-n', PASSWORD_HELPER, 'check'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.on('error', () => {});
    child.stdin.end(`${password}\n`);
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

async function createWithComputerPassword(password: string): Promise<void> {
  if (vault || (await exists())) throw new Error('There\'s already a vault');
  if (!(await isComputerPassword(password))) throw new Error('That isn\'t the computer\'s password');
  await create(password);
}

/**
 * The computer has its first password (Setup, after erasing: erase.mts):
 * the vault is made with it, if there isn't one.
 */
export function computerPasswordSet(password: string): Promise<void> {
  return serial(async () => {
    if (vault || (await exists())) return;
    await create(password);
  }).catch((error: unknown) => console.warn('[passwords] making the vault:', error));
}

/** Read in what another app saved meanwhile. */
async function mergeFromDisk(open: OpenVault): Promise<boolean> {
  try {
    const remote = await kdbx().Kdbx.load(await readVaultFile(), open.db.credentials);
    open.db.merge(remote);
    open.stamp = await fileStamp();
    return true;
  } catch (error) {
    console.warn('[passwords] reading another app\'s changes:', error);
    return false;
  }
}

async function refresh(): Promise<void> {
  if (!vault) return;
  const stamp = await fileStamp();
  if (stamp && stamp !== vault.stamp) await mergeFromDisk(vault);
}

async function save(): Promise<void> {
  const open = vault;
  if (!open) throw new Error('Passwords is locked');
  const stamp = await fileStamp();
  if (stamp && open.stamp !== stamp && !(await mergeFromDisk(open))) {
    throw new Error('Another app changed Passwords.kdbx with a different password. Lock Passwords and unlock it again.');
  }
  const data = await open.db.save();
  await writeVaultFile(data);
  open.stamp = await fileStamp();
  const salt = kdfSalt(open.db);
  if (lastDerived && lastDerived.salt === salt && knownKey?.salt !== salt) {
    knownKey = lastDerived;
    await rememberKey();
  }
  notifyChanged();
}

/** Whether `password` is the open vault's. */
async function isVaultPassword(password: string): Promise<boolean> {
  const open = vault;
  if (!open || !knownKey || !open.db.header.kdfParameters) return false;
  const credentials = new (kdbx().Credentials)(kdbx().ProtectedValue.fromString(password));
  await credentials.ready;
  bypassKnownKey = true;
  let key: ArrayBuffer;
  try {
    key = await kdbx().KeyEncryptorKdf.encrypt(await credentials.getHash(), open.db.header.kdfParameters);
  } finally {
    bypassKnownKey = false;
  }
  const expected = Buffer.from(knownKey.key);
  const actual = Buffer.from(key);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

async function setVaultPassword(password: string): Promise<void> {
  const open = vault;
  if (!open) throw new Error('Passwords is locked');
  await open.db.credentials.setPassword(kdbx().ProtectedValue.fromString(password));
  freshSalt.add(open.db);
  await save();
}

/**
 * The computer's password changed (Settings → Password, lock.mts): the vault
 * follows if its password was the old one.
 */
export function computerPasswordChanged(old: string, next: string): Promise<void> {
  return serial(async () => {
    if (!(await exists())) return;
    const wasLocked = !vault;
    if (wasLocked) {
      try {
        await unlockWithPassword(old);
      } catch {
        return;
      }
    } else if (!(await isVaultPassword(old))) {
      return;
    }
    await setVaultPassword(next);
    if (wasLocked && lockedByUser) lock();
  }).catch((error: unknown) => console.warn('[passwords] following the new password:', error));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

function fieldText(entry: KdbxEntry, name: string): string {
  const value = entry.fields.get(name);
  if (value === undefined) return '';
  return typeof value === 'string' ? value : value.getText();
}

function setField(entry: KdbxEntry, name: string, value: string, isProtected: boolean): void {
  entry.fields.set(name, isProtected ? kdbx().ProtectedValue.fromString(value) : value);
}

function otpOf(entry: KdbxEntry): string {
  return fieldText(entry, 'otp') || fieldText(entry, 'TOTP Seed');
}

/** The sites a login is for: its URL, and KeePass2Android's extra ones. */
function urlsOf(entry: KdbxEntry): string[] {
  const urls = [fieldText(entry, 'URL')];
  for (const name of entry.fields.keys()) {
    if (/^KP2A_URL(_\d+)?$/.test(name)) urls.push(fieldText(entry, name));
  }
  return urls.filter(Boolean);
}

/** An item's own fields: neither KeePass's standard ones nor a passkey's. */
function extraFields(entry: KdbxEntry): Map<string, string> {
  const fields = new Map<string, string>();
  for (const name of entry.fields.keys()) {
    if (!STANDARD_FIELDS.has(name) && !PASSKEY_FIELD.test(name)) fields.set(name, fieldText(entry, name));
  }
  return fields;
}

/** The card an item holds, and the fields it's in (passwords-cards.mts). */
function cardOf(entry: KdbxEntry): { card: CardDetails; used: Set<string> } | null {
  // A login with a password isn't a card, whatever its fields.
  if (fieldText(entry, 'Password') || fieldText(entry, 'UserName')) return null;
  return readCard(extraFields(entry), entry.tags.includes(CARD_TAG));
}

function recycleBin(db: Kdbx): KdbxGroup | undefined {
  const id = db.meta.recycleBinUuid;
  return db.meta.recycleBinEnabled && id && !id.empty ? db.getGroup(id) : undefined;
}

function inTrash(db: Kdbx, group: KdbxGroup | undefined): boolean {
  const bin = recycleBin(db);
  for (let g = group; g; g = g.parentGroup) if (bin && g === bin) return true;
  return false;
}

/** A verification code on its own, as an authenticator app's import leaves those whose login the vault hasn't. */
function isCodeOnly(entry: KdbxEntry): boolean {
  return !!otpOf(entry) && !fieldText(entry, 'Password') && !hasPasskey(entry);
}

function summary(db: Kdbx, entry: KdbxEntry): PasswordSummary {
  const username = fieldText(entry, 'UserName');
  const url = fieldText(entry, 'URL');
  const card = cardOf(entry);
  const hasSecret = !!(username || url || fieldText(entry, 'Password') || otpOf(entry));
  // A note, or a card or such brought in from another app: fields and no login.
  const hasNote = !!fieldText(entry, 'Notes')
    || [...entry.fields.keys()].some((name) => !STANDARD_FIELDS.has(name) && !PASSKEY_FIELD.test(name));
  return {
    id: entry.uuid.id,
    title: fieldText(entry, 'Title'),
    username,
    url,
    groupId: entry.parentGroup?.uuid.id ?? '',
    kind: card ? 'card' : hasSecret || !hasNote ? 'login' : 'note',
    favorite: entry.tags.includes(FAVORITE_TAG),
    otp: !!otpOf(entry),
    codeOnly: isCodeOnly(entry),
    passkey: hasPasskey(entry),
    card: card ? cardSummary(card.card) : null,
    trashed: inTrash(db, entry.parentGroup),
    created: entry.times.creationTime?.getTime() ?? 0,
    modified: entry.lastModTime,
  };
}

function item(db: Kdbx, entry: KdbxEntry): PasswordItem {
  const card = cardOf(entry);
  const fields: PasswordField[] = [];
  for (const [name, value] of entry.fields) {
    if (STANDARD_FIELDS.has(name) || PASSKEY_FIELD.test(name) || card?.used.has(name)) continue;
    fields.push({ name, value: typeof value === 'string' ? value : value.getText(), protected: typeof value !== 'string' });
  }
  return {
    ...summary(db, entry),
    password: fieldText(entry, 'Password'),
    notes: fieldText(entry, 'Notes'),
    otpUri: otpOf(entry),
    fields,
    tags: entry.tags.filter((t) => t !== FAVORITE_TAG && t !== CARD_TAG),
    passkeyDetails: hasPasskey(entry)
      ? { rpId: fieldText(entry, PASSKEY.rpId), username: passkeyUsername(entry) }
      : null,
    cardDetails: card?.card ?? null,
  };
}

function openVault(): Kdbx {
  if (!vault) throw new Error('Passwords is locked');
  return vault.db;
}

function findEntry(db: Kdbx, id: unknown): KdbxEntry {
  if (typeof id === 'string') {
    for (const entry of db.getDefaultGroup().allEntries()) if (entry.uuid.id === id) return entry;
  }
  throw new Error('That item is gone');
}

function findGroup(db: Kdbx, id: unknown): KdbxGroup {
  const group = typeof id === 'string' ? db.getGroup(id) : undefined;
  if (!group) throw new Error('That folder is gone');
  return group;
}

function list(db: Kdbx): PasswordList {
  const root = db.getDefaultGroup();
  const bin = recycleBin(db);
  const groups: PasswordGroup[] = [];
  const walk = (group: KdbxGroup, depth: number) => {
    for (const child of group.groups) {
      groups.push({
        id: child.uuid.id,
        name: child.name ?? '',
        parentId: group === root ? null : group.uuid.id,
        depth,
        trash: child === bin,
      });
      if (child !== bin) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  const items = [...root.allEntries()].map((entry) => summary(db, entry));
  return { rootId: root.uuid.id, items, groups };
}

function text(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length > MAX_TEXT) throw new Error(`Not a usable ${name}`);
  return value;
}

function parseInput(raw: unknown): PasswordItemInput {
  if (!raw || typeof raw !== 'object') throw new Error('Not an item');
  const r = raw as Record<string, unknown>;
  const fields = Array.isArray(r.fields) ? r.fields : [];
  const card = r.card ? parseCard(r.card) : null;
  const cardNames = new Set<string>(card ? Object.values(CARD_FIELDS) : []);
  return {
    id: typeof r.id === 'string' ? r.id : undefined,
    groupId: typeof r.groupId === 'string' ? r.groupId : undefined,
    title: text(r.title, 'title'),
    username: text(r.username, 'username'),
    password: text(r.password, 'password'),
    url: text(r.url, 'website'),
    notes: text(r.notes, 'note'),
    otpUri: text(r.otpUri ?? '', 'verification code'),
    favorite: r.favorite === true,
    card,
    fields: fields.map((f: unknown) => {
      const field = (f ?? {}) as Record<string, unknown>;
      const name = text(field.name, 'field name').trim();
      if (!name || STANDARD_FIELDS.has(name) || PASSKEY_FIELD.test(name) || cardNames.has(name)) throw new Error(`"${name}" can't be a field's name`);
      return { name, value: text(field.value, 'field'), protected: field.protected === true };
    }),
  };
}

function trimHistory(db: Kdbx, entry: KdbxEntry): void {
  const max = db.meta.historyMaxItems ?? 10;
  if (max >= 0 && entry.history.length > max) entry.removeHistory(0, entry.history.length - max);
}

function saveItem(db: Kdbx, input: PasswordItemInput): string {
  let entry: KdbxEntry;
  if (input.id) {
    entry = findEntry(db, input.id);
    entry.pushHistory();
    trimHistory(db, entry);
  } else {
    const group = input.groupId ? findGroup(db, input.groupId) : db.getDefaultGroup();
    entry = db.createEntry(inTrash(db, group) ? db.getDefaultGroup() : group);
  }
  // A card's details were read from these (another app's names, perhaps); they're written as Passwords' below.
  const cardFields = input.card ? cardOf(entry)?.used ?? new Set<string>() : new Set<string>();
  setField(entry, 'Title', input.title, false);
  setField(entry, 'UserName', input.username, false);
  setField(entry, 'Password', input.password, true);
  setField(entry, 'URL', input.url, false);
  setField(entry, 'Notes', input.notes, false);
  if (input.otpUri.trim()) setField(entry, 'otp', input.otpUri.trim(), true);
  else entry.fields.delete('otp');
  const keep = new Set(input.fields.map((f) => f.name));
  for (const name of [...entry.fields.keys()]) {
    // A passkey stays: the editor never sees its fields.
    if (!STANDARD_FIELDS.has(name) && !PASSKEY_FIELD.test(name) && (!keep.has(name) || cardFields.has(name))) entry.fields.delete(name);
  }
  for (const field of input.fields) setField(entry, field.name, field.value, field.protected);
  if (input.card) writeCard(entry, input.card);
  setFavorite(entry, input.favorite);
  entry.times.update();
  if (input.id && input.groupId && entry.parentGroup?.uuid.id !== input.groupId) {
    const group = findGroup(db, input.groupId);
    if (!inTrash(db, group)) db.move(entry, group);
  }
  return entry.uuid.id;
}

function writeCard(entry: KdbxEntry, card: CardDetails): void {
  const put = (name: string, value: string, isProtected: boolean) => {
    if (value) setField(entry, name, value, isProtected);
    else entry.fields.delete(name);
  };
  put(CARD_FIELDS.holder, card.holder, false);
  put(CARD_FIELDS.number, card.number, true);
  put(CARD_FIELDS.expiry, formatExpiry(card, true), false);
  put(CARD_FIELDS.code, card.code, true);
  if (!entry.tags.includes(CARD_TAG)) entry.tags = [...entry.tags, CARD_TAG];
}

function setFavorite(entry: KdbxEntry, favorite: boolean): void {
  const has = entry.tags.includes(FAVORITE_TAG);
  if (favorite && !has) entry.tags = [...entry.tags, FAVORITE_TAG];
  if (!favorite && has) entry.tags = entry.tags.filter((t) => t !== FAVORITE_TAG);
}

function restore(db: Kdbx, entry: KdbxEntry): void {
  const previous = entry.previousParentGroup ? db.getGroup(entry.previousParentGroup) : undefined;
  db.move(entry, previous && !inTrash(db, previous) ? previous : db.getDefaultGroup());
}

// ---------------------------------------------------------------------------
// Batches: many changes, checked first, then made and saved once
// ---------------------------------------------------------------------------

/**
 * One change in a batch. A folder made in it is named by `ref` ("new:<ref>")
 * where later operations take a folder's id, so one batch can make a folder
 * and put items in it.
 */
export type PasswordsOperation =
  | { op: 'save'; item: PasswordItemInput }
  | { op: 'move'; id: string; groupId: string }
  | { op: 'favorite'; id: string; favorite: boolean }
  | { op: 'trash'; id: string }
  | { op: 'restore'; id: string }
  | { op: 'createGroup'; name: string; parentId?: string; ref?: string }
  | { op: 'renameGroup'; id: string; name: string }
  | { op: 'deleteGroup'; id: string };

export interface PasswordsBatchResult {
  /** Each operation's id: the item saved, or the folder made; '' for the rest. */
  ids: string[];
}

const MAX_BATCH = 10_000;

function parseOperations(raw: unknown): PasswordsOperation[] {
  if (!Array.isArray(raw) || raw.length > MAX_BATCH) throw new Error('Not a batch');
  const str = (v: unknown, name: string) => {
    if (typeof v !== 'string' || !v) throw new Error(`An operation is missing its ${name}`);
    return v;
  };
  return raw.map((o: unknown): PasswordsOperation => {
    const r = (o ?? {}) as Record<string, unknown>;
    switch (r.op) {
      case 'save': return { op: 'save', item: parseInput(r.item) };
      case 'move': return { op: 'move', id: str(r.id, 'id'), groupId: str(r.groupId, 'folder') };
      case 'favorite': return { op: 'favorite', id: str(r.id, 'id'), favorite: r.favorite === true };
      case 'trash': return { op: 'trash', id: str(r.id, 'id') };
      case 'restore': return { op: 'restore', id: str(r.id, 'id') };
      case 'createGroup': return {
        op: 'createGroup',
        name: text(r.name, 'name'),
        parentId: typeof r.parentId === 'string' && r.parentId ? r.parentId : undefined,
        ref: typeof r.ref === 'string' && r.ref ? r.ref : undefined,
      };
      case 'renameGroup': return { op: 'renameGroup', id: str(r.id, 'id'), name: text(r.name, 'name') };
      case 'deleteGroup': return { op: 'deleteGroup', id: str(r.id, 'id') };
      default: throw new Error(`Not an operation: ${String(r.op)}`);
    }
  });
}

/**
 * Check every operation against the vault before any is made, so a batch
 * with a bad id changes nothing: kdbxweb can't take changes back.
 */
function checkBatch(db: Kdbx, ops: PasswordsOperation[]): void {
  const refs = new Set<string>();
  const entry = (id: string) => findEntry(db, id);
  const group = (id: string | undefined, what: string) => {
    if (id === undefined) return;
    if (id.startsWith('new:')) {
      if (!refs.has(id.slice(4))) throw new Error(`${what}: no folder ${id} is made before it`);
      return;
    }
    const g = findGroup(db, id);
    if (inTrash(db, g)) throw new Error(`${what}: that folder is in Recently Deleted`);
  };
  ops.forEach((o, i) => {
    const what = `Operation ${i + 1} (${o.op})`;
    try {
      switch (o.op) {
        case 'save':
          if (o.item.id) entry(o.item.id);
          group(o.item.groupId, what);
          break;
        case 'move':
          entry(o.id);
          group(o.groupId, what);
          break;
        case 'favorite':
        case 'trash':
        case 'restore':
          entry(o.id);
          break;
        case 'createGroup':
          group(o.parentId, what);
          if (o.ref) refs.add(o.ref);
          break;
        case 'renameGroup':
          group(o.id, what);
          break;
        case 'deleteGroup': {
          if (o.id.startsWith('new:')) break;
          const g = findGroup(db, o.id);
          if (g === db.getDefaultGroup() || g === recycleBin(db)) throw new Error('that folder can\'t be deleted');
          break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(message.startsWith(what) ? message : `${what}: ${message}`, { cause: error });
    }
  });
}

function applyBatch(db: Kdbx, ops: PasswordsOperation[]): PasswordsBatchResult {
  checkBatch(db, ops);
  const made = new Map<string, string>();
  const groupId = (id: string) => (id.startsWith('new:') ? made.get(id.slice(4)) ?? id : id);
  const ids = ops.map((o): string => {
    switch (o.op) {
      case 'save':
        return saveItem(db, o.item.groupId ? { ...o.item, groupId: groupId(o.item.groupId) } : o.item);
      case 'move':
        db.move(findEntry(db, o.id), findGroup(db, groupId(o.groupId)));
        return '';
      case 'favorite': {
        const entry = findEntry(db, o.id);
        setFavorite(entry, o.favorite);
        entry.times.update();
        return '';
      }
      case 'trash': {
        const entry = findEntry(db, o.id);
        // Already deleted: left there. Deleting for good isn't a batch's.
        if (!inTrash(db, entry.parentGroup)) db.remove(entry);
        return '';
      }
      case 'restore': {
        const entry = findEntry(db, o.id);
        if (inTrash(db, entry.parentGroup)) restore(db, entry);
        return '';
      }
      case 'createGroup': {
        const parent = o.parentId ? findGroup(db, groupId(o.parentId)) : db.getDefaultGroup();
        const id = db.createGroup(parent, o.name.trim() || 'New Folder').uuid.id;
        if (o.ref) made.set(o.ref, id);
        return id;
      }
      case 'renameGroup': {
        const group = findGroup(db, groupId(o.id));
        group.name = o.name.trim() || group.name;
        group.times.update();
        return '';
      }
      case 'deleteGroup': {
        const group = findGroup(db, groupId(o.id));
        if (!inTrash(db, group)) db.remove(group);
        return '';
      }
    }
  });
  return { ids };
}

// ---------------------------------------------------------------------------
// Importing
// ---------------------------------------------------------------------------

const MAX_IMPORT = 32 * 1024 * 1024;
/** KDBX's first signature, 0x9AA2D903, little-endian. */
const KDBX_SIGNATURE = [0x03, 0xd9, 0xa2, 0x9a];

function bytesOf(value: unknown, name: string): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value instanceof Uint8Array) return value;
  throw new Error(`Not a usable ${name}`);
}

/** What makes two items the same, so importing a file twice adds nothing the second time. */
function sameness(title: string, username: string, password: string, url: string, notes: string): string {
  if (!username && !password && !url) return `note\0${title}\0${notes}`;
  return `login\0${siteOf(url)?.host ?? url.trim()}\0${username}\0${password}`;
}

function entrySameness(entry: KdbxEntry): string {
  return sameness(fieldText(entry, 'Title'), fieldText(entry, 'UserName'), fieldText(entry, 'Password'), fieldText(entry, 'URL'), fieldText(entry, 'Notes'));
}

function liveSameness(db: Kdbx): Set<string> {
  const keys = new Set<string>();
  for (const entry of db.getDefaultGroup().allEntries()) {
    if (!inTrash(db, entry.parentGroup)) keys.add(entrySameness(entry));
  }
  return keys;
}

/** A folder by its path of names from the top, made if it's not there. */
function folderAt(db: Kdbx, names: string[]): KdbxGroup {
  const bin = recycleBin(db);
  let group = db.getDefaultGroup();
  for (const name of names) group = group.groups.find((g) => g !== bin && g.name === name) ?? db.createGroup(group, name);
  return group;
}

/** An item from another app's export into the vault, unless the vault has it. */
function addImported(db: Kdbx, item: ImportedItem, keys: Set<string>): boolean {
  const title = item.title || siteOf(item.url)?.host || '';
  const key = sameness(title, item.username, item.password, item.url, item.notes);
  if (keys.has(key)) return false;
  keys.add(key);
  createImported(db, item, title);
  return true;
}

function createImported(db: Kdbx, item: ImportedItem, title: string): void {
  const entry = db.createEntry(folderAt(db, item.folder));
  setField(entry, 'Title', title, false);
  setField(entry, 'UserName', item.username, false);
  setField(entry, 'Password', item.password, true);
  setField(entry, 'URL', item.url, false);
  setField(entry, 'Notes', item.notes, false);
  if (item.otp) setField(entry, 'otp', item.otp, true);
  for (const field of item.fields) {
    let name = field.name;
    for (let n = 2; STANDARD_FIELDS.has(name) || entry.fields.has(name); n++) name = `${field.name} ${n}`;
    setField(entry, name, field.value, field.protected);
  }
  entry.tags = [...new Set(item.tags.filter((t) => t !== FAVORITE_TAG))];
  setFavorite(entry, item.favorite);
  entry.times.update();
  if (item.created) entry.times.creationTime = item.created;
  if (item.modified) entry.times.lastModTime = item.modified;
}

/** An otpauth:// URI's secret (or a bare one), written one way: what makes two codes the same. */
function otpSecret(uri: string): string {
  let secret = uri;
  if (uri.startsWith('otpauth://')) {
    try {
      secret = new URL(uri).searchParams.get('secret') ?? '';
    } catch {
      return '';
    }
  }
  return secret.replace(/[\s=-]/g, '').toUpperCase();
}

/** A name to compare: "Binance.US" and "binanceus" are one, and "Mercury (Work)" is Mercury. */
function plainName(name: string): string {
  return name.replace(/\([^)]*\)/g, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The logins an authenticator app's code is for: those of the same account
 * on the site its service is named after. More than one is the same account
 * saved twice; logins on different sites say it isn't clear, and none is it.
 */
function loginsForCode(entries: KdbxEntry[], item: ImportedItem): KdbxEntry[] {
  const service = plainName(item.title);
  const accounts = [item.username, /[^\s:@]+@[^\s:@]+\.[^\s:@]+/.exec(item.username)?.[0] ?? ''].filter(Boolean).map((a) => a.toLowerCase());
  if (!service || accounts.length === 0) return [];
  const domains = new Set<string>();
  const found = entries.filter((entry) => {
    if (otpOf(entry) || !accounts.includes(fieldText(entry, 'UserName').trim().toLowerCase())) return false;
    const site = siteOf(fieldText(entry, 'URL'));
    if (!site) return false;
    const label = getDomainWithoutSuffix(site.host, { allowPrivateDomains: true });
    if (![fieldText(entry, 'Title'), site.host, site.domain ?? '', label ?? ''].some((name) => plainName(name) === service)) return false;
    domains.add(site.domain ?? site.host);
    return true;
  });
  return domains.size === 1 ? found : [];
}

/**
 * An authenticator app's codes into the vault: each onto the login it's for,
 * where the vault has it, so it's filled in and read along with it; the rest
 * as items of their own. Codes the vault has are skipped.
 */
function addCodes(db: Kdbx, codes: ImportedItem[]): { added: number; attached: number } {
  const live = [...db.getDefaultGroup().allEntries()].filter((entry) => !inTrash(db, entry.parentGroup));
  const secrets = new Set(live.map((entry) => otpSecret(otpOf(entry))));
  const fresh = codes.filter((code) => {
    const secret = otpSecret(code.otp);
    if (secrets.has(secret)) return false;
    secrets.add(secret);
    return true;
  });
  const matches = fresh.map((code) => loginsForCode(live, code));
  const claims = new Map<KdbxEntry, number>();
  for (const entry of matches.flat()) claims.set(entry, (claims.get(entry) ?? 0) + 1);
  let attached = 0;
  fresh.forEach((code, i) => {
    const logins = matches[i];
    // Two codes for one login: which is its own can't be told, so neither goes on it.
    if (logins.length === 0 || logins.some((entry) => claims.get(entry) !== 1)) {
      createImported(db, code, code.title);
      return;
    }
    attached++;
    for (const entry of logins) {
      entry.pushHistory();
      trimHistory(db, entry);
      setField(entry, 'otp', code.otp, true);
      if (code.notes) setField(entry, 'Notes', [fieldText(entry, 'Notes'), code.notes].filter(Boolean).join('\n\n'), false);
      entry.tags = [...new Set([...entry.tags, ...code.tags])];
      if (code.favorite) setFavorite(entry, true);
      entry.times.update();
    }
  });
  return { added: fresh.length - attached, attached };
}

async function readKdbx(data: Uint8Array, opts: Record<string, unknown>): Promise<Kdbx> {
  const pw = typeof opts.password === 'string' && opts.password ? kdbx().ProtectedValue.fromString(password(opts.password)) : null;
  const keyFile = opts.keyFile ? arrayBuffer(bytesOf(opts.keyFile, 'key file')) : null;
  if (!pw && !keyFile) throw new Error('A KeePass file needs its password');
  const derived = lastDerived;
  // Even a copy of this vault, with its salt, is opened with what was typed.
  bypassKnownKey = true;
  try {
    return await kdbx().Kdbx.load(arrayBuffer(data), new (kdbx().Credentials)(pw, keyFile));
  } catch (error) {
    if (isWrongKey(error)) throw new Error(keyFile ? 'That password or key file is incorrect' : 'That password is incorrect', { cause: error });
    throw error;
  } finally {
    bypassKnownKey = false;
    lastDerived = derived;
  }
}

/** A KeePass file's items and folders, into a folder of their own named after the file. */
function copyKdbx(db: Kdbx, source: Kdbx, name: string, keys: Set<string>): { added: number; skipped: number; folder: KdbxGroup | null } {
  const sourceBin = recycleBin(source);
  const top = db.createGroup(db.getDefaultGroup(), path.basename(name, path.extname(name)) || source.meta.name || 'Imported');
  let added = 0;
  let skipped = 0;
  const copy = (from: KdbxGroup, to: KdbxGroup) => {
    for (const entry of from.entries) {
      const key = entrySameness(entry);
      if (keys.has(key)) {
        skipped++;
        continue;
      }
      keys.add(key);
      const modified = entry.times.lastModTime;
      db.importEntry(entry, to, source).times.lastModTime = modified;
      added++;
    }
    for (const child of from.groups) {
      if (child === sourceBin) continue;
      const group = db.createGroup(to, child.name ?? '');
      copy(child, group);
      // A folder left empty because the vault had all of it goes; one that was empty stays.
      if (group.entries.length === 0 && group.groups.length === 0 && [...child.allEntries()].length > 0) db.move(group, undefined);
    }
  };
  copy(source.getDefaultGroup(), top);
  if (added > 0) return { added, skipped, folder: top };
  db.move(top, undefined);
  return { added, skipped, folder: null };
}

/** Passwords' Import: a KeePass file, or another app's CSV or JSON export. */
async function importFile(raw: unknown, rawOpts: unknown): Promise<ImportResult> {
  const data = bytesOf(raw, 'file');
  if (data.byteLength > MAX_IMPORT) throw new Error('That file is too big to be a passwords export');
  const opts = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {}) as Record<string, unknown>;
  const name = typeof opts.name === 'string' ? opts.name.slice(0, 255) : '';
  openVault();
  if (KDBX_SIGNATURE.every((b, i) => data[i] === b)) {
    const source = await readKdbx(data, opts);
    await refresh();
    const db = openVault();
    const { added, skipped, folder } = copyKdbx(db, source, name, liveSameness(db));
    await save();
    return { source: 'KeePass', added, skipped, attached: 0, unsupported: 0, folderId: folder?.uuid.id ?? null };
  }
  const text = new TextDecoder().decode(data);
  const parsed: ParsedExport = /^\uFEFF?\s*[[{]/.test(text) ? parseJsonExport(text) : parseCsvExport(text);
  if (parsed.items.length === 0) {
    throw new Error(parsed.unsupported > 0 ? 'Passwords can’t work out the kinds of codes in that file' : 'There are no passwords in that file');
  }
  await refresh();
  const db = openVault();
  const keys = liveSameness(db);
  const codes = addCodes(db, parsed.items.filter((item) => item.kind === 'code'));
  let added = codes.added;
  for (const item of parsed.items) if (item.kind !== 'code' && addImported(db, item, keys)) added++;
  const { attached } = codes;
  if (added + attached > 0) await save();
  return { source: parsed.source, added, skipped: parsed.items.length - added - attached, attached, unsupported: parsed.unsupported, folderId: null };
}

// ---------------------------------------------------------------------------
// Sites, codes, generating, copying
// ---------------------------------------------------------------------------

interface Site {
  protocol: string;
  host: string;
  /** The registrable domain, where there is one. */
  domain: string | null;
}

function siteOf(url: string): Site | null {
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (!host) return null;
  return { protocol: parsed.protocol, host, domain: getDomain(host, { allowPrivateDomains: true }) };
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';
}

/**
 * Whether a login saved for `saved` may be filled on `page`: the same host,
 * or the same registrable domain (one login for example.com and
 * accounts.example.com), and never from https to http.
 */
function siteMatches(saved: string, page: string): boolean {
  const s = siteOf(saved);
  const p = siteOf(page);
  if (!s || !p) return false;
  if (s.protocol === 'https:' && p.protocol === 'http:' && !isLocalHost(p.host)) return false;
  return s.host === p.host || (s.domain !== null && s.domain === p.domain);
}

function loginsFor(db: Kdbx, pageUrl: string): KdbxEntry[] {
  const bin = recycleBin(db);
  const logins: KdbxEntry[] = [];
  for (const entry of db.getDefaultGroup().allEntries()) {
    if (bin && inTrash(db, entry.parentGroup)) continue;
    if (urlsOf(entry).some((url) => siteMatches(url, pageUrl))) logins.push(entry);
  }
  // Exact hosts first, then by name.
  const host = siteOf(pageUrl)?.host;
  const exact = (e: KdbxEntry) => (urlsOf(e).some((u) => siteOf(u)?.host === host) ? 0 : 1);
  return logins.sort((a, b) => exact(a) - exact(b) || fieldText(a, 'Title').localeCompare(fieldText(b, 'Title')));
}

const LETTERS = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const SYMBOLS = '!#$%&*+-=?@^_~';

function pick(alphabet: string): string {
  return alphabet[randomInt(alphabet.length)];
}

export function generatePassword(opts: GenerateOptions = {}): string {
  if (opts.style !== 'random') {
    // Safari's shape: xxxxxx-xxxxxx-xxxxxx, one capital, one digit.
    const chars = Array.from({ length: 18 }, () => pick(LETTERS));
    const upper = randomInt(18);
    let digit = randomInt(17);
    if (digit >= upper) digit++;
    chars[upper] = chars[upper].toUpperCase();
    chars[digit] = pick(DIGITS);
    return [chars.slice(0, 6), chars.slice(6, 12), chars.slice(12)].map((g) => g.join('')).join('-');
  }
  const length = Math.min(128, Math.max(8, Math.round(opts.length ?? 20)));
  const sets = [LETTERS, LETTERS.toUpperCase()];
  if (opts.numbers !== false) sets.push(DIGITS);
  if (opts.symbols) sets.push(SYMBOLS);
  const all = sets.join('');
  // One of each kind asked for, the rest from all of them, shuffled.
  const chars = sets.map(pick);
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function base32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of text.toUpperCase().replace(/[\s=-]/g, '')) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error('Not a base32 secret');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The current code of an otpauth:// URI or bare secret (src/shared/totp.ts does the same for display). */
function totp(uri: string, now = Date.now()): string {
  let secret = uri;
  let digits = 6;
  let period = 30;
  let algorithm = 'sha1';
  if (uri.startsWith('otpauth://')) {
    const params = new URL(uri).searchParams;
    secret = params.get('secret') ?? '';
    digits = Number(params.get('digits')) || 6;
    period = Number(params.get('period')) || 30;
    algorithm = (params.get('algorithm') ?? 'SHA1').toLowerCase();
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / period)));
  const hmac = createHmac(algorithm, base32(secret)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

let clipboardTimer: ReturnType<typeof setTimeout> | null = null;

/** Put a value on the clipboard; a secret is taken off again in a minute and a half, if it's still there. */
async function copy(value: string, secret: boolean): Promise<void> {
  if (clipboardTimer) clearTimeout(clipboardTimer);
  clipboardTimer = null;
  await clipboard.writeText(value);
  if (!secret) return;
  clipboardTimer = setTimeout(async () => {
    clipboardTimer = null;
    if (await clipboard.readText() === value) clipboard.clear();
  }, CLIPBOARD_CLEAR_MS);
}

function copyField(entry: KdbxEntry, field: CopyField): Promise<void> {
  if (field === 'username') return copy(fieldText(entry, 'UserName'), false);
  if (field === 'password') return copy(fieldText(entry, 'Password'), true);
  if (field === 'otp') return copy(totp(otpOf(entry)), true);
  if (field === 'url') return copy(fieldText(entry, 'URL'), false);
  if (field === 'notes') return copy(fieldText(entry, 'Notes'), false);
  if (field === 'cardNumber' || field === 'cardExpiry' || field === 'cardCode' || field === 'cardholder') {
    const card = cardOf(entry)?.card;
    if (!card) throw new Error('Not a card');
    if (field === 'cardNumber') return copy(card.number, true);
    if (field === 'cardCode') return copy(card.code, true);
    if (field === 'cardExpiry') return copy(formatExpiry(card), false);
    return copy(card.holder, false);
  }
  if (field && typeof field === 'object' && typeof field.field === 'string' && entry.fields.has(field.field)) {
    return copy(fieldText(entry, field.field), typeof entry.fields.get(field.field) !== 'string');
  }
  throw new Error('Not a field');
}

// ---------------------------------------------------------------------------
// Passkeys
// ---------------------------------------------------------------------------
//
// The vault's side of the browser's passkeys (electron/passkeys.mts makes
// and uses them). A passkey is kept as KeePassXC keeps one, in fields of an
// item, so KeePassXC, Strongbox and KeePassDX sign in with the same ones:
// the private key as a PKCS#8 PEM, the credential ID and user handle in
// unpadded base64url, the relying party's ID, and the account's name.

const PASSKEY = {
  username: 'KPEX_PASSKEY_USERNAME',
  credentialId: 'KPEX_PASSKEY_CREDENTIAL_ID',
  privateKey: 'KPEX_PASSKEY_PRIVATE_KEY_PEM',
  rpId: 'KPEX_PASSKEY_RELYING_PARTY',
  userHandle: 'KPEX_PASSKEY_USER_HANDLE',
  backupEligible: 'KPEX_PASSKEY_FLAG_BE',
  backedUp: 'KPEX_PASSKEY_FLAG_BS',
  /** Strongbox's names for the credential ID and the account. */
  strongboxCredentialId: 'KPEX_PASSKEY_GENERATED_USER_ID',
  strongboxUsername: 'KPXC_PASSKEY_USERNAME',
} as const;

function passkeyCredentialId(entry: KdbxEntry): string {
  return fieldText(entry, PASSKEY.strongboxCredentialId) || fieldText(entry, PASSKEY.credentialId);
}

function passkeyUsername(entry: KdbxEntry): string {
  return fieldText(entry, PASSKEY.strongboxUsername) || fieldText(entry, PASSKEY.username);
}

function hasPasskey(entry: KdbxEntry): boolean {
  return !!fieldText(entry, PASSKEY.privateKey) && !!fieldText(entry, PASSKEY.rpId) && !!passkeyCredentialId(entry);
}

/** KeePassXC writes its flags as "1" (older versions "true"); a passkey without them is backed up, as KeePassXC assumes. */
function passkeyFlag(entry: KdbxEntry, name: string): boolean {
  if (!entry.fields.has(name)) return true;
  const value = fieldText(entry, name).toLowerCase();
  return value === '1' || value === 'true';
}

export interface StoredPasskey {
  /** The vault item it's in. */
  entryId: string;
  title: string;
  username: string;
  rpId: string;
  /** base64url, unpadded. */
  credentialId: string;
  /** base64url, unpadded. */
  userHandle: string;
  privateKeyPem: string;
  backupEligible: boolean;
  backedUp: boolean;
}

export interface NewPasskey {
  rpId: string;
  /** What the site calls itself, for a new item's title. */
  rpName: string;
  /** The page's origin, for a new item's website. */
  origin: string;
  username: string;
  credentialId: string;
  userHandle: string;
  privateKeyPem: string;
}

function storedPasskey(entry: KdbxEntry): StoredPasskey {
  return {
    entryId: entry.uuid.id,
    title: fieldText(entry, 'Title'),
    username: passkeyUsername(entry) || fieldText(entry, 'UserName'),
    rpId: fieldText(entry, PASSKEY.rpId),
    credentialId: passkeyCredentialId(entry),
    userHandle: fieldText(entry, PASSKEY.userHandle),
    privateKeyPem: fieldText(entry, PASSKEY.privateKey),
    backupEligible: passkeyFlag(entry, PASSKEY.backupEligible),
    backedUp: passkeyFlag(entry, PASSKEY.backedUp),
  };
}

/** The passkeys for a relying party, out of the trash, by account. */
function passkeysFor(db: Kdbx, rpId: string): StoredPasskey[] {
  const found: StoredPasskey[] = [];
  for (const entry of db.getDefaultGroup().allEntries()) {
    if (!hasPasskey(entry) || inTrash(db, entry.parentGroup)) continue;
    if (fieldText(entry, PASSKEY.rpId).toLowerCase() !== rpId) continue;
    found.push(storedPasskey(entry));
  }
  return found.sort((a, b) => a.username.localeCompare(b.username) || a.title.localeCompare(b.title));
}

function writePasskey(entry: KdbxEntry, passkey: NewPasskey): void {
  for (const name of [...entry.fields.keys()]) if (PASSKEY_FIELD.test(name)) entry.fields.delete(name);
  setField(entry, PASSKEY.username, passkey.username, false);
  setField(entry, PASSKEY.credentialId, passkey.credentialId, true);
  setField(entry, PASSKEY.privateKey, passkey.privateKeyPem, true);
  setField(entry, PASSKEY.rpId, passkey.rpId, false);
  setField(entry, PASSKEY.userHandle, passkey.userHandle, true);
  setField(entry, PASSKEY.backupEligible, '1', false);
  setField(entry, PASSKEY.backedUp, '1', false);
  if (!entry.tags.includes(PASSKEY_TAG)) entry.tags = [...entry.tags, PASSKEY_TAG];
}

/**
 * Keep a new passkey: in place of the one the vault has for the same
 * account on the site (an authenticator keeps one per account), else with
 * the account's password, else in an item of its own.
 */
function addPasskey(db: Kdbx, passkey: NewPasskey): string {
  const live = [...db.getDefaultGroup().allEntries()].filter((e) => !inTrash(db, e.parentGroup));
  const same = live.find(
    (e) => hasPasskey(e) && fieldText(e, PASSKEY.rpId).toLowerCase() === passkey.rpId && fieldText(e, PASSKEY.userHandle) === passkey.userHandle,
  );
  const login = same ?? (passkey.username
    ? loginsFor(db, passkey.origin).find((e) => !hasPasskey(e) && fieldText(e, 'UserName') === passkey.username)
    : undefined);
  let entry: KdbxEntry;
  if (login) {
    entry = login;
    entry.pushHistory();
    trimHistory(db, entry);
  } else {
    entry = db.createEntry(db.getDefaultGroup());
    setField(entry, 'Title', passkey.rpName || passkey.rpId, false);
    setField(entry, 'UserName', passkey.username, false);
    setField(entry, 'Password', '', true);
    setField(entry, 'URL', passkey.origin, false);
    setField(entry, 'Notes', '', false);
  }
  writePasskey(entry, passkey);
  entry.times.update();
  return entry.uuid.id;
}

function removePasskey(db: Kdbx, entry: KdbxEntry): void {
  entry.pushHistory();
  trimHistory(db, entry);
  for (const name of [...entry.fields.keys()]) if (PASSKEY_FIELD.test(name)) entry.fields.delete(name);
  entry.tags = entry.tags.filter((t) => t !== PASSKEY_TAG);
  entry.times.update();
}

/** What passkeys.mts reaches the vault through, one operation at a time with the rest. */
export const passkeyVault = {
  async status(): Promise<'open' | 'locked' | 'missing'> {
    if (vault) return 'open';
    return (await exists()) ? 'locked' : 'missing';
  },
  /** The relying party's passkeys; null while the vault is locked. */
  find(rpId: string): Promise<StoredPasskey[] | null> {
    return serial(async () => {
      await refresh();
      return vault ? passkeysFor(vault.db, rpId) : null;
    });
  },
  store(passkey: NewPasskey): Promise<string> {
    return serial(async () => {
      await refresh();
      const id = addPasskey(openVault(), passkey);
      await save();
      return id;
    });
  },
  onChanged(listener: () => void): () => void {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  },
};

// ---------------------------------------------------------------------------
// Autofill
// ---------------------------------------------------------------------------

type FieldKind = 'username' | 'password' | 'new-password' | 'one-time-code' | 'card';
const FIELD_KINDS: readonly string[] = ['username', 'password', 'new-password', 'one-time-code', 'card'];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Suggestions the desktop is showing below a field. */
interface Suggestion {
  requestId: number;
  contents: WebContents;
  frame: WebFrameMain;
  url: string;
  generated: string | null;
  kind: FieldKind;
}

let suggestion: Suggestion | null = null;
let nextRequestId = 1;

/** Logins a page submitted that the vault doesn't have, waiting on the user. */
interface Offer {
  id: number;
  contents: WebContents;
  url: string;
  origin: string;
  username: string;
  password: string;
  updateId: string | null;
  /** A card the page took, to save as a card rather than a login. */
  card: CardDetails | null;
  timer: ReturnType<typeof setTimeout>;
}

const offers = new Map<number, Offer>();

/** The card fields the user typed in a page's frames lately, by what each takes (cc-number, cc-exp…). */
const typedCards = new WeakMap<WebContents, { fields: Map<string, string>; at: number }>();
const CARD_KINDS = new Set(['cc-name', 'cc-given-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc']);
/** A card typed longer ago than this isn't the one a submit is for. */
const TYPED_CARD_TTL_MS = 30 * 60_000;
/** How long after a submit the frames' last card fields have to arrive (each frame is its own process). */
const CARD_SUBMIT_SETTLE_MS = 400;
let nextOfferId = 1;
const watched = new WeakSet<WebContents>();

function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function sendToFrame(frame: WebFrameMain, channel: string, payload: unknown): void {
  try {
    if (!frame.detached) frame.send(channel, payload);
  } catch {
    // The frame went away.
  }
}

function sameFrame(a: WebFrameMain | null | undefined, b: WebFrameMain): boolean {
  return !!a && a.processId === b.processId && a.routingId === b.routingId;
}

function hideSuggestions(requestId?: number): void {
  const s = suggestion;
  if (!s || (requestId !== undefined && requestId !== s.requestId)) return;
  suggestion = null;
  options?.sendToShell('passwords:hide', { requestId: s.requestId });
  sendToFrame(s.frame, 'passwords:shown', { visible: false, highlighted: false });
}

function dropOffers(contents: WebContents): void {
  for (const [id, offer] of offers) {
    if (offer.contents !== contents) continue;
    clearTimeout(offer.timer);
    offers.delete(id);
    options?.sendToShell('passwords:offer-gone', { offerId: id });
  }
}

/** Suggestions go when their page does. */
function watch(contents: WebContents): void {
  if (watched.has(contents)) return;
  watched.add(contents);
  contents.on('did-start-navigation', (event) => {
    if (suggestion?.contents === contents && !event.isSameDocument) hideSuggestions();
  });
  contents.once('destroyed', () => {
    if (suggestion?.contents === contents) hideSuggestions();
    dropOffers(contents);
  });
}

function parseRect(raw: unknown): Rect | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 4 ? v : null);
  const x = n(r.x);
  const y = n(r.y);
  const width = n(r.width);
  const height = n(r.height);
  return x === null || y === null || width === null || height === null ? null : { x, y, width, height };
}

function webSender(event: Electron.IpcMainEvent): { contents: WebContents; frame: WebFrameMain; url: string } | null {
  const contents = event.sender;
  const frame = event.senderFrame;
  if (!frame || contents.isDestroyed() || !options?.isAutofillGuest(contents)) return null;
  const url = frame.url;
  return isWebUrl(url) ? { contents, frame, url } : null;
}

/** Where the list goes: the field's place in the page, or in its own frame when that isn't known. */
interface Placement {
  rect: Rect;
  mainFrame: boolean;
}

const LOCATE_TIMEOUT_MS = 300;
let nextLocateId = 1;
const locating = new Map<number, { frame: WebFrameMain; resolve: (rect: Rect | null) => void }>();

/**
 * Where a field in a frame of its own is in the page (a checkout's card
 * fields, in the payment provider's frame): the frame's place in the page,
 * which only the page can say, found there by the frame's name or address,
 * and the field's place in the frame. Only for a frame right in the page;
 * deeper ones, and a page that doesn't answer in time, give null.
 */
function locateInPage(contents: WebContents, frame: WebFrameMain, rect: Rect): Promise<Rect | null> {
  const top = contents.mainFrame;
  if (!frame.parent || !sameFrame(frame.parent, top)) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = nextLocateId++;
    const done = (box: Rect | null) => {
      clearTimeout(timer);
      locating.delete(id);
      resolve(
        box && {
          x: box.x + rect.x * box.width,
          y: box.y + rect.y * box.height,
          width: rect.width * box.width,
          height: rect.height * box.height,
        },
      );
    };
    const timer = setTimeout(() => done(null), LOCATE_TIMEOUT_MS);
    locating.set(id, { frame: top, resolve: done });
    sendToFrame(top, 'passwords:locate-frame', { id, name: frame.name, url: frame.url });
  });
}

async function placement(sender: { contents: WebContents; frame: WebFrameMain }, rect: Rect): Promise<Placement> {
  if (sender.frame === sender.contents.mainFrame) return { rect, mainFrame: true };
  const inPage = await locateInPage(sender.contents, sender.frame, rect);
  return inPage ? { rect: inPage, mainFrame: true } : { rect, mainFrame: false };
}

/** The vault's cards, as the list shows them: never a number or code. */
function cardsIn(db: Kdbx): { id: string; title: string; brand: string; last4: string; expiry: string }[] {
  const cards = [];
  for (const entry of db.getDefaultGroup().allEntries()) {
    if (inTrash(db, entry.parentGroup)) continue;
    const card = cardOf(entry)?.card;
    if (!card?.number) continue;
    cards.push({ id: entry.uuid.id, title: fieldText(entry, 'Title'), ...cardSummary(card), modified: entry.lastModTime });
  }
  return cards.sort((a, b) => b.modified - a.modified).map(({ modified: _, ...card }) => card);
}

async function onField(event: Electron.IpcMainEvent, raw: unknown): Promise<void> {
  const sender = webSender(event);
  if (!sender || options?.isOutOfSight(sender.contents)) return;
  const r = (raw ?? {}) as Record<string, unknown>;
  const kind = typeof r.kind === 'string' && FIELD_KINDS.includes(r.kind) ? (r.kind as FieldKind) : null;
  const fieldRect = parseRect(r.rect);
  if (!kind || !fieldRect) return;
  const place = await placement(sender, fieldRect);
  if (kind === 'one-time-code') return suggestCodes(sender, place);
  await serial(refresh).catch(() => {});
  const db = vault?.db;
  if (!db && !(await exists())) return hideSuggestions();
  const items = db && (kind === 'username' || kind === 'password')
    ? loginsFor(db, sender.url).filter((e) => !isCodeOnly(e)).map((e) => ({ id: e.uuid.id, title: fieldText(e, 'Title'), username: fieldText(e, 'UserName') }))
    : [];
  const cards = db && kind === 'card' ? cardsIn(db) : [];
  const generated = db && kind === 'new-password' ? generatePassword() : null;
  if (db && items.length === 0 && cards.length === 0 && !generated) return hideSuggestions();
  if (suggestion) hideSuggestions();
  watch(sender.contents);
  const requestId = nextRequestId++;
  suggestion = { requestId, contents: sender.contents, frame: sender.frame, url: sender.url, generated, kind };
  options?.sendToShell('passwords:suggest', {
    requestId,
    wcId: sender.contents.id,
    mainFrame: place.mainFrame,
    rect: place.rect,
    kind,
    // A card goes to whoever the page is: the shop, not its payment provider's frame.
    site: siteOf(kind === 'card' ? sender.contents.mainFrame.url : sender.url)?.host ?? '',
    items,
    cards,
    locked: !db,
    generated,
    codes: [],
  });
  sendToFrame(sender.frame, 'passwords:shown', { visible: true, highlighted: false });
}

/** The codes from the user's texts and mail lately, below a verification code field. */
function suggestCodes(sender: { contents: WebContents; frame: WebFrameMain; url: string }, place: Placement): void {
  const codes = recentCodes();
  if (codes.length === 0) return hideSuggestions();
  if (suggestion) hideSuggestions();
  watch(sender.contents);
  const requestId = nextRequestId++;
  suggestion = { requestId, contents: sender.contents, frame: sender.frame, url: sender.url, generated: null, kind: 'one-time-code' };
  options?.sendToShell('passwords:suggest', {
    requestId,
    wcId: sender.contents.id,
    mainFrame: place.mainFrame,
    rect: place.rect,
    kind: 'one-time-code',
    site: siteOf(sender.url)?.host ?? '',
    items: [],
    cards: [],
    locked: false,
    generated: null,
    // Only the code itself and who sent it: never the rest of the text or message.
    codes: codes.map((c) => ({ id: c.id, source: c.source, code: c.code, from: c.from, time: c.time })),
  });
  sendToFrame(sender.frame, 'passwords:shown', { visible: true, highlighted: false });
}

/**
 * A card goes to the frame that asked, and to the page's other frames of
 * that frame's site or the page's own: a payment form split over frames
 * (Stripe's card number, expiry and code, a frame each) fills whole, while
 * another site's frame (an ad) gets nothing. Each fills only the card
 * fields it shows (passwords-preload.cjs).
 */
function fillCard(contents: WebContents, asking: WebFrameMain, card: CardDetails): void {
  const origins = new Set([originOf(asking.url), originOf(contents.mainFrame.url)]);
  for (const frame of contents.mainFrame.framesInSubtree) {
    if (!isWebUrl(frame.url) || !origins.has(originOf(frame.url))) continue;
    sendToFrame(frame, 'passwords:fill-card', { ...card, asking: sameFrame(frame, asking) });
  }
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** A code arrived: a page whose code field has the cursor asks again, for it. */
function codeArrived(): void {
  for (const contents of webContents.getAllWebContents()) {
    if (contents.isDestroyed() || !options?.isAutofillGuest(contents)) continue;
    for (const frame of contents.mainFrame.framesInSubtree) {
      if (isWebUrl(frame.url)) sendToFrame(frame, 'passwords:code-arrived', null);
    }
  }
}

function onSubmitted(event: Electron.IpcMainEvent, raw: unknown): void {
  const sender = webSender(event);
  const db = vault?.db;
  if (!sender || !db || options?.isOutOfSight(sender.contents)) return;
  const r = (raw ?? {}) as Record<string, unknown>;
  const username = typeof r.username === 'string' ? r.username.trim().slice(0, 1024) : '';
  const password = typeof r.password === 'string' && r.password.length <= 1024 ? r.password : '';
  if (!password) return;
  const origin = sender.frame.origin;
  if (settings.never.includes(origin)) return;
  const logins = loginsFor(db, sender.url);
  if (logins.some((e) => fieldText(e, 'UserName') === username && fieldText(e, 'Password') === password)) return;
  const update = logins.find((e) => fieldText(e, 'UserName') === username) ?? null;
  dropOffers(sender.contents);
  watch(sender.contents);
  const id = nextOfferId++;
  const offer: Offer = {
    id,
    contents: sender.contents,
    url: sender.url,
    origin,
    username,
    password,
    updateId: update ? update.uuid.id : null,
    card: null,
    timer: setTimeout(() => {
      offers.delete(id);
      options?.sendToShell('passwords:offer-gone', { offerId: id });
    }, OFFER_TTL_MS),
  };
  offers.set(id, offer);
  options?.sendToShell('passwords:offer', {
    offerId: id,
    wcId: sender.contents.id,
    site: siteOf(sender.url)?.host ?? '',
    username,
    update: !!update,
  });
}

/** A frame's card fields the user typed in, kept for when the page submits. */
function onCardFields(event: Electron.IpcMainEvent, raw: unknown): void {
  const sender = webSender(event);
  if (!sender) return;
  const list = Array.isArray((raw as { fields?: unknown } | null)?.fields) ? (raw as { fields: unknown[] }).fields : [];
  const now = Date.now();
  let typed = typedCards.get(sender.contents);
  if (!typed || now - typed.at > TYPED_CARD_TTL_MS) typedCards.set(sender.contents, (typed = { fields: new Map(), at: now }));
  typed.at = now;
  for (const f of list.slice(0, 16)) {
    const { kind, value } = (f ?? {}) as { kind?: unknown; value?: unknown };
    if (typeof kind === 'string' && CARD_KINDS.has(kind) && typeof value === 'string' && value.length <= 200) typed.fields.set(kind, value.trim());
  }
}

/** The card the user typed in a page's frames, if it's a whole one: a number that checks out. */
function typedCard(contents: WebContents): CardDetails | null {
  const typed = typedCards.get(contents);
  if (!typed || Date.now() - typed.at > TYPED_CARD_TTL_MS) return null;
  const get = (kind: string) => typed.fields.get(kind) ?? '';
  const number = digitsOf(get('cc-number'));
  if (number.length < 12 || number.length > 19 || !luhn(number)) return null;
  let expiry = parseExpiry(get('cc-exp'));
  if (!expiry.expMonth) {
    const month = Number.parseInt(digitsOf(get('cc-exp-month')), 10);
    const y = digitsOf(get('cc-exp-year'));
    const year = y.length === 4 ? y : y.length === 2 ? `20${y}` : '';
    expiry = { expMonth: month >= 1 && month <= 12 ? String(month).padStart(2, '0') : '', expYear: year };
  }
  const code = digitsOf(get('cc-csc'));
  const holder = get('cc-name') || [get('cc-given-name'), get('cc-family-name')].filter(Boolean).join(' ');
  return { holder: holder.slice(0, 200), number, ...expiry, code: /^\d{3,4}$/.test(code) ? code : '' };
}

/** A page submitted: offer to save the card typed in it, unless the vault has it. */
function onCardSubmit(event: Electron.IpcMainEvent): void {
  const sender = webSender(event);
  if (!sender) return;
  const contents = sender.contents;
  setTimeout(() => {
    const db = vault?.db;
    if (!db || contents.isDestroyed() || options?.isOutOfSight(contents)) return;
    const card = typedCard(contents);
    if (!card) return;
    typedCards.delete(contents);
    for (const entry of db.getDefaultGroup().allEntries()) {
      if (inTrash(db, entry.parentGroup)) continue;
      if (cardOf(entry)?.card.number === card.number) return;
    }
    // Where the card was asked for: the page, not its payment provider's frame.
    const url = contents.getURL();
    const origin = isWebUrl(url) ? originOf(url) : null;
    if (!origin) return;
    dropOffers(contents);
    watch(contents);
    const id = nextOfferId++;
    offers.set(id, {
      id,
      contents,
      url,
      origin,
      username: '',
      password: '',
      updateId: null,
      card,
      timer: setTimeout(() => {
        offers.delete(id);
        options?.sendToShell('passwords:offer-gone', { offerId: id });
      }, OFFER_TTL_MS),
    });
    options?.sendToShell('passwords:offer', {
      offerId: id,
      wcId: contents.id,
      site: siteOf(url)?.host ?? '',
      username: '',
      update: false,
      card: cardSummary(card),
    });
  }, CARD_SUBMIT_SETTLE_MS);
}

/** What the desktop picked from the suggestions. */
type Choice = { type: 'login'; id: string } | { type: 'card'; id: string } | { type: 'generated' } | { type: 'code'; id: string } | { type: 'dismiss' };

function choose(requestId: unknown, raw: unknown): void {
  const s = suggestion;
  if (!s || requestId !== s.requestId) return;
  const choice = (raw ?? {}) as Choice;
  hideSuggestions();
  if (s.frame.detached || s.contents.isDestroyed()) return;
  // The frame may have moved on since it asked.
  const url = s.frame.url;
  if (choice.type === 'login') {
    const db = vault?.db;
    if (!db) return;
    const entry = findEntry(db, choice.id);
    if (!urlsOf(entry).some((saved) => siteMatches(saved, url))) return;
    sendToFrame(s.frame, 'passwords:fill', {
      username: fieldText(entry, 'UserName'),
      password: fieldText(entry, 'Password'),
      generated: false,
    });
  } else if (choice.type === 'card') {
    const db = vault?.db;
    // Still the page it was offered to.
    if (!db || s.kind !== 'card' || !isWebUrl(url) || originOf(url) !== originOf(s.url)) return;
    let card: CardDetails | undefined;
    try {
      card = cardOf(findEntry(db, choice.id))?.card;
    } catch {
      return;
    }
    if (card?.number) fillCard(s.contents, s.frame, card);
  } else if (choice.type === 'code') {
    // Still the page it was offered to, and still a code from a text or email lately.
    const code = recentCodes().find((c) => c.id === choice.id);
    if (!code || !isWebUrl(url) || originOf(url) !== originOf(s.url)) return;
    sendToFrame(s.frame, 'passwords:fill-code', { code: code.code });
  } else if (choice.type === 'generated' && s.generated && siteOf(url)?.host === siteOf(s.url)?.host) {
    sendToFrame(s.frame, 'passwords:fill', { username: null, password: s.generated, generated: true });
  }
}

/** A page's frames on a login's site, which alone may get what it holds. */
function framesFor(wcId: unknown, entry: KdbxEntry): WebFrameMain[] {
  const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
  if (!contents || contents.isDestroyed() || !options?.isAutofillGuest(contents)) return [];
  const urls = urlsOf(entry);
  return contents.mainFrame.framesInSubtree.filter((frame) => isWebUrl(frame.url) && urls.some((saved) => siteMatches(saved, frame.url)));
}

/** What a fill put in a page: the frames asked, and which fields took it in any of them. */
export interface FillResult {
  frames: number;
  username: boolean;
  password: boolean;
  code: boolean;
}

let fillRequests = 0;
const fillAnswers = new Map<number, { frames: WebFrameMain[]; got: Set<WebFrameMain>; result: FillResult; done: () => void }>();

/**
 * Send each frame its fill and wait for what each says went in: a frame
 * that found no form says so, and one that never answers (gone, or a page
 * without the preload) is waited for a couple of seconds at most.
 */
function fillFrames(frames: WebFrameMain[], channel: string, message: Record<string, unknown>): Promise<FillResult> {
  const result: FillResult = { frames: frames.length, username: false, password: false, code: false };
  if (frames.length === 0) return Promise.resolve(result);
  const request = ++fillRequests;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      fillAnswers.delete(request);
      resolve(result);
    };
    const timer = setTimeout(done, 2500);
    fillAnswers.set(request, { frames, got: new Set(), result, done });
    for (const frame of frames) sendToFrame(frame, channel, { ...message, request });
  });
}

function onFilled(event: Electron.IpcMainEvent, raw: unknown): void {
  const r = (raw ?? {}) as Record<string, unknown>;
  const pending = typeof r.request === 'number' ? fillAnswers.get(r.request) : undefined;
  const frame = pending?.frames.find((f) => sameFrame(event.senderFrame, f));
  if (!pending || !frame || pending.got.has(frame)) return;
  pending.got.add(frame);
  if (r.username === true) pending.result.username = true;
  if (r.password === true) pending.result.password = true;
  if (r.code === true) pending.result.code = true;
  if (pending.got.size === pending.frames.length) pending.done();
}

/** Fill a login into whichever of a page's frames are on its site (the toolbar's Fill, and din browser fill-login). */
function fillPage(wcId: unknown, id: unknown): Promise<FillResult> {
  const entry = findEntry(openVault(), id);
  return fillFrames(framesFor(wcId, entry), 'passwords:fill', {
    username: fieldText(entry, 'UserName'),
    password: fieldText(entry, 'Password'),
    generated: false,
  });
}

/**
 * Fill a login's current verification code into a page's code field, in
 * the frames on its site (din browser fill-login --code). Throws when the
 * login has no code.
 */
function fillPageCode(wcId: unknown, id: unknown): Promise<FillResult> {
  const entry = findEntry(openVault(), id);
  const uri = otpOf(entry);
  if (!uri) throw new Error('That login has no verification code');
  return fillFrames(framesFor(wcId, entry), 'passwords:fill-code', { code: totp(uri) });
}

/** What filling a code from a text or an email did, and whose code it was. */
export interface CodeFillResult extends FillResult {
  /** Who sent it and when, without the code: null when none came. */
  sent: { source: CodeSource; from: string; time: number } | null;
}

/**
 * Fill the newest verification code from the user's texts or mail (those
 * the autofill offers, verification-codes.mts) into a page's code field,
 * in its frames of the page's own origin (din browser fill-login --code, on
 * a page whose code went to the phone or an inbox rather than Passwords).
 * With none lately, waits up to `wait` ms for one to arrive.
 */
async function fillPageRecentCode(wcId: unknown, wait: unknown): Promise<CodeFillResult> {
  const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
  if (!contents || contents.isDestroyed() || !options?.isAutofillGuest(contents)) {
    return { frames: 0, username: false, password: false, code: false, sent: null };
  }
  let found: VerificationCode | undefined = recentCodes()[0];
  if (!found) {
    const ms = typeof wait === 'number' && wait > 0 ? Math.min(wait, 5 * 60_000) : 0;
    found = await new Promise<VerificationCode | undefined>((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(undefined);
      }, ms);
      const off = onCode((code) => {
        clearTimeout(timer);
        off();
        resolve(code);
      });
    });
  }
  if (!found || contents.isDestroyed()) return { frames: 0, username: false, password: false, code: false, sent: null };
  const origin = originOf(contents.mainFrame.url);
  const frames = contents.mainFrame.framesInSubtree.filter((frame) => isWebUrl(frame.url) && originOf(frame.url) === origin);
  const result = await fillFrames(frames, 'passwords:fill-code', { code: found.code });
  return { ...result, sent: { source: found.source, from: found.from, time: found.time } };
}

async function answerOffer(offerId: unknown, answer: unknown, username: unknown): Promise<void> {
  const offer = typeof offerId === 'number' ? offers.get(offerId) : undefined;
  if (!offer) return;
  clearTimeout(offer.timer);
  offers.delete(offer.id);
  if (answer === 'never' && !offer.card) {
    if (!settings.never.includes(offer.origin)) settings.never.push(offer.origin);
    await saveSettings();
    notifyChanged();
    return;
  }
  if (answer !== 'save') return;
  await serial(async () => {
    const db = openVault();
    await refresh();
    const name = typeof username === 'string' ? username.trim().slice(0, 1024) : offer.username;
    if (offer.card) {
      const { brand, last4 } = cardSummary(offer.card);
      saveItem(db, {
        title: `${brand} ${last4}`,
        username: '',
        password: '',
        url: '',
        notes: '',
        otpUri: '',
        fields: [],
        favorite: false,
        card: offer.card,
      });
    } else if (offer.updateId) {
      const entry = findEntry(db, offer.updateId);
      entry.pushHistory();
      trimHistory(db, entry);
      setField(entry, 'UserName', name, false);
      setField(entry, 'Password', offer.password, true);
      entry.times.update();
    } else {
      saveItem(db, {
        title: siteOf(offer.url)?.host ?? offer.origin,
        username: name,
        password: offer.password,
        url: offer.origin,
        notes: '',
        otpUri: '',
        fields: [],
        favorite: false,
      });
    }
    await save();
  });
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

interface Options {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  /** Whether a call came from the desktop itself rather than an app's bridge port. */
  isBridgeEvent: (event: Electron.IpcMainInvokeEvent) => boolean;
  sendToShell: (channel: string, payload: unknown) => void;
  /** Web pages the browser autofills: tabs (private ones too) and installed web apps. */
  isAutofillGuest: (contents: WebContents) => boolean;
  /**
   * Tabs in the Assistant's windows, out of the user's sight: they're still
   * filled (din browser fill-login), but nothing is drawn for them, which
   * would show on the user's screen over a page they can't see.
   */
  isOutOfSight: (contents: WebContents) => boolean;
}

function password(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 1024) throw new Error('Not a usable password');
  return value;
}

export function registerPasswordsHandlers(opts: Options): void {
  options = opts;
  const { assertShellSender } = opts;
  /** The desktop's own channels, which no app's bridge reaches. */
  const assertDesktop = (event: Electron.IpcMainInvokeEvent) => {
    assertShellSender(event);
    if (opts.isBridgeEvent(event)) throw new Error('Not for apps');
  };
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(`passwords:${channel}`, (event, ...args: unknown[]) => {
      assertShellSender(event);
      return fn(...args);
    });
  };
  const edit = (fn: (db: Kdbx, ...args: unknown[]) => unknown) => (...args: unknown[]) =>
    serial(async () => {
      await refresh();
      const result = fn(openVault(), ...args);
      await save();
      return result;
    });

  void loadSettings().then(() => scheduleAutoUnlock());
  onCode(codeArrived);

  handle('state', () => serial(async () => {
    if (!vault) await unlockFromKeyring();
    return state();
  }));
  handle('create', (pw) => serial(() => create(password(pw))));
  handle('createWithComputerPassword', (pw) => serial(() => createWithComputerPassword(password(pw))));
  handle('unlock', (pw) => serial(() => unlockWithPassword(password(pw))));
  handle('lock', () => lock());
  handle('setAutoUnlock', (on) => serial(async () => {
    settings.autoUnlock = on === true;
    await saveSettings();
    if (settings.autoUnlock) await rememberKey();
    else await forgetKey();
    notifyChanged();
  }));
  handle('forgetNever', async (origin) => {
    settings.never = settings.never.filter((o) => o !== origin);
    await saveSettings();
    notifyChanged();
  });
  handle('changePassword', (old, next) => serial(async () => {
    if (!(await isVaultPassword(password(old)))) throw new Error('The current password is incorrect');
    await setVaultPassword(password(next));
  }));
  handle('list', () => serial(async () => {
    await refresh();
    return list(openVault());
  }));
  handle('get', (id) => serial(async () => {
    await refresh();
    const db = openVault();
    return item(db, findEntry(db, id));
  }));
  handle('save', edit((db, raw) => saveItem(db, parseInput(raw))));
  handle('batch', edit((db, raw) => applyBatch(db, parseOperations(raw))));
  handle('setFavorite', edit((db, id, on) => {
    const entry = findEntry(db, id);
    setFavorite(entry, on === true);
    entry.times.update();
  }));
  handle('move', edit((db, id, groupId) => {
    const group = findGroup(db, groupId);
    if (inTrash(db, group)) throw new Error('Not a folder');
    db.move(findEntry(db, id), group);
  }));
  handle('trash', edit((db, id) => {
    const entry = findEntry(db, id);
    if (inTrash(db, entry.parentGroup)) db.move(entry, undefined);
    else db.remove(entry);
  }));
  handle('restore', edit((db, id) => restore(db, findEntry(db, id))));
  handle('removePasskey', edit((db, id) => removePasskey(db, findEntry(db, id))));
  handle('deleteForever', edit((db, id) => db.move(findEntry(db, id), undefined)));
  handle('emptyTrash', edit((db) => {
    const bin = recycleBin(db);
    if (!bin) return;
    for (const group of [...bin.groups]) db.move(group, undefined);
    for (const entry of [...bin.entries]) db.move(entry, undefined);
  }));
  handle('createGroup', edit((db, name, parentId) => {
    const parent = parentId ? findGroup(db, parentId) : db.getDefaultGroup();
    return db.createGroup(parent, text(name, 'name').trim() || 'New Folder').uuid.id;
  }));
  handle('renameGroup', edit((db, id, name) => {
    const group = findGroup(db, id);
    group.name = text(name, 'name').trim() || group.name;
    group.times.update();
  }));
  handle('deleteGroup', edit((db, id) => {
    const group = findGroup(db, id);
    if (group === db.getDefaultGroup() || group === recycleBin(db)) throw new Error('That folder can\'t be deleted');
    if (inTrash(db, group)) db.move(group, undefined);
    else db.remove(group);
  }));
  handle('import', (data, opts) => serial(() => importFile(data, opts)));
  handle('generate', (raw) => generatePassword((raw ?? {}) as GenerateOptions));
  handle('copy', (id, field) => serial(async () => {
    const db = openVault();
    await copyField(findEntry(db, id), field as CopyField);
  }));

  // The browser's: what the toolbar shows for a page, and the autofill.
  ipcMain.handle('passwords:site-logins', (event, url: unknown) => {
    assertDesktop(event);
    const db = vault?.db;
    if (!db || typeof url !== 'string' || !isWebUrl(url)) return [];
    return loginsFor(db, url).map((entry) => summary(db, entry));
  });
  ipcMain.handle('passwords:fill-page', (event, wcId: unknown, id: unknown) => {
    assertDesktop(event);
    return fillPage(wcId, id);
  });
  ipcMain.handle('passwords:fill-page-code', (event, wcId: unknown, id: unknown) => {
    assertDesktop(event);
    return fillPageCode(wcId, id);
  });
  ipcMain.handle('passwords:fill-page-recent-code', (event, wcId: unknown, wait: unknown) => {
    assertDesktop(event);
    return fillPageRecentCode(wcId, wait);
  });
  ipcMain.handle('passwords:choose', (event, requestId: unknown, choice: unknown) => {
    assertDesktop(event);
    choose(requestId, choice);
  });
  ipcMain.handle('passwords:highlight', (event, requestId: unknown, highlighted: unknown) => {
    assertDesktop(event);
    if (suggestion && suggestion.requestId === requestId) {
      sendToFrame(suggestion.frame, 'passwords:shown', { visible: true, highlighted: highlighted === true });
    }
  });
  ipcMain.handle('passwords:answer-offer', (event, offerId: unknown, answer: unknown, username: unknown) => {
    assertDesktop(event);
    return answerOffer(offerId, answer, username);
  });

  // From passwords-preload.cjs, in web pages' frames.
  ipcMain.on('passwords:field', (event, raw: unknown) => void onField(event, raw));
  ipcMain.on('passwords:blur', (event) => {
    if (suggestion && sameFrame(event.senderFrame, suggestion.frame)) hideSuggestions();
  });
  // The page lost the keyboard: maybe to a click on the suggestions, which
  // only the desktop knows (getFocusedWebContents still names the page then),
  // so it decides whether they stay.
  ipcMain.on('passwords:page-blur', (event) => {
    const s = suggestion;
    if (s && sameFrame(event.senderFrame, s.frame)) options?.sendToShell('passwords:page-blur', { requestId: s.requestId });
  });
  ipcMain.on('passwords:key', (event, key: unknown) => {
    const s = suggestion;
    if (!s || !sameFrame(event.senderFrame, s.frame)) return;
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === 'Escape') {
      options?.sendToShell('passwords:key', { requestId: s.requestId, key });
    }
  });
  ipcMain.on('passwords:filled', (event, raw: unknown) => onFilled(event, raw));
  ipcMain.on('passwords:submitted', (event, raw: unknown) => onSubmitted(event, raw));
  ipcMain.on('passwords:card-fields', (event, raw: unknown) => onCardFields(event, raw));
  ipcMain.on('passwords:card-submit', (event) => onCardSubmit(event));
  ipcMain.on('passwords:frame-located', (event, raw: unknown) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const pending = typeof r.id === 'number' ? locating.get(r.id) : undefined;
    if (pending && sameFrame(event.senderFrame, pending.frame)) pending.resolve(parseRect(r.rect));
  });
}

// The Ankh accounts bridge (window.dinos.ankh, for the shell): accounts of the
// Ankh protocol (https://github.com/ankh-protocol/ankh), beside Nostr's.
//
// nostrd keeps them where it runs, which is always on DinOS, so Din never has
// their keys. Elsewhere Din keeps them itself: in this process and its worker
// alone, sealed on disk with the login keyring (electron/sealing.mts), and
// never in the desktop's page. Where there's no keyring to seal them with, it
// keeps none and says why. If nostrd turns up later, they move there.
//
// The work is done on a thread (electron/ankh-worker.mts), started when it's
// first needed and stopped when it isn't. With nostrd, telling which accounts
// there are doesn't need it.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, ipcMain, net } from 'electron';
import type { AnkhAccount, AnkhStatus } from './ankh-local.mts';
import type { AnkhFailure, AnkhReply, AnkhRequest, FetchAnswer, FetchRequest } from './ankh-worker.mts';
import { callNostrd, nostrdKeepsAnkh, onNostrdEvent } from './nostrd.mts';
import { needsReseal, seal, sealingMethod, unseal } from './sealing.mts';

const WORKER = path.join(import.meta.dirname, `ankh-worker${path.extname(import.meta.filename)}`);
/** The thread stops after this long unused. */
const IDLE_MS = 5 * 60_000;
/** Accounts' keys are looked up at their homes this often, and sooner after that failed. */
const LOOK_UP_MS = 12 * 60 * 60_000;
const TRY_AGAIN_MS = 10 * 60_000;
/** Not while the desktop starts. */
const FIRST_LOOK_MS = 2 * 60_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

type Where = 'nostrd' | 'local';

/** What the shell is told of the accounts. */
export interface AnkhState extends AnkhStatus {
  /** What keeps them. */
  where: Where;
  /** Why none can be added here, if so. */
  problem: 'no-keyring' | 'signer-down' | null;
  /** Whether removing one takes the computer's password. */
  password: boolean;
}

class Failure extends Error {
  readonly code: string;
  constructor({ code, message }: AnkhFailure) {
    super(message);
    this.code = code;
  }
}

const fileOf = () => path.join(app.getPath('userData'), 'ankh.json');

// ---------------------------------------------------------------------------
// The accounts kept here

async function load(): Promise<string | null> {
  let sealed: unknown;
  try {
    sealed = (JSON.parse(await fs.readFile(fileOf(), 'utf8')) as { sealed?: unknown }).sealed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Failure({ code: 'unavailable', message: 'The Ankh accounts can’t be read.' });
  }
  if (typeof sealed !== 'string') throw new Failure({ code: 'unavailable', message: 'The Ankh accounts can’t be read.' });
  let text: string;
  try {
    text = await unseal(sealed);
  } catch (error) {
    throw new Failure({ code: 'unavailable', message: `The Ankh accounts can’t be opened. ${error instanceof Error ? error.message : ''}`.trim() });
  }
  if (needsReseal(sealed)) await save(text).catch((error: unknown) => console.error('ankh: could not seal the accounts again:', error));
  return text;
}

/** Plain text is what sealing falls back to, and an account is worth more than that. */
function expectKeyring(): void {
  if (sealingMethod() !== 'plain') return;
  throw new Failure({ code: 'no-keyring', message: 'This computer has no keyring to keep an Ankh account in.' });
}

async function save(text: string): Promise<void> {
  expectKeyring();
  const file = fileOf();
  const temporary = `${file}.tmp`;
  const handle = await fs.open(temporary, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, sealed: await seal(text) }));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
}

const keptHere = () => fs.access(fileOf()).then(() => true, () => false);

// ---------------------------------------------------------------------------
// What the thread asks

async function askNostrd(method: string, params: unknown[]): Promise<unknown> {
  const reply = await callNostrd(method, params);
  if ('result' in reply) return reply.result;
  const { code, message, ankh } = reply.error;
  const byNumber: Record<number, string> = { 3: 'invalid', 4: 'not-found', 6: 'wrong-password', 7: 'not-allowed' };
  throw new Failure({ code: ankh ?? byNumber[code] ?? (/locked/.test(message) ? 'locked' : 'unavailable'), message });
}

async function fetchFor({ url, method, headers, body }: FetchRequest): Promise<FetchAnswer> {
  // Relays alone are asked, and theirs are https (the engine's isRelayForAll).
  if (!url.startsWith('https://')) throw new Error('Not a relay’s address');
  const response = await net.fetch(url, {
    method,
    headers,
    ...(body === null ? {} : { body }),
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > MAX_ANSWER_BYTES) throw new Error('The relay’s answer is too long');
    chunks.push(chunk);
  }
  const answered: Record<string, string> = {};
  for (const name of ['content-type', 'retry-after']) {
    const value = response.headers.get(name);
    if (value !== null) answered[name] = value;
  }
  return { status: response.status, headers: answered, body: Buffer.concat(chunks).toString('utf8') };
}

function answer({ op, args }: AnkhRequest): Promise<unknown> {
  switch (op) {
    case 'load':
      return load();
    case 'save':
      return save(args[0] as string);
    case 'nostrd':
      return askNostrd(args[0] as string, args[1] as unknown[]);
    case 'fetch':
      return fetchFor(args[0] as FetchRequest);
    default:
      return Promise.reject(new Error(`no ${op}`));
  }
}

const failureOf = (error: unknown): AnkhFailure => ({
  code: error instanceof Failure ? error.code : 'unavailable',
  message: error instanceof Error ? error.message : String(error),
});

// ---------------------------------------------------------------------------
// The thread

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
let idleTimer: NodeJS.Timeout | null = null;

function startWorker(): Worker {
  const started = new Worker(WORKER);
  started.on('message', (message: AnkhRequest | AnkhReply) => {
    if ('reply' in message) {
      const asked = pending.get(message.reply);
      pending.delete(message.reply);
      if (message.error) asked?.reject(new Failure(message.error));
      else asked?.resolve(message.result);
      return;
    }
    answer(message).then(
      (result) => started.postMessage({ reply: message.id, result } satisfies AnkhReply),
      (error: unknown) => started.postMessage({ reply: message.id, error: failureOf(error) } satisfies AnkhReply),
    );
  });
  const stopped = (error: Error) => {
    if (worker !== started) return;
    worker = null;
    for (const asked of pending.values()) asked.reject(error);
    pending.clear();
  };
  started.on('error', (error) => {
    console.error('ankh: the thread failed:', error);
    stopped(error);
  });
  started.on('exit', () => stopped(new Error('The Ankh thread stopped')));
  return started;
}

function stopWhenIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (pending.size) return stopWhenIdle();
    const stopping = worker;
    worker = null;
    void stopping?.terminate();
  }, IDLE_MS);
  idleTimer.unref();
}

function work<T>(where: Where, op: string, ...args: unknown[]): Promise<T> {
  worker ??= startWorker();
  stopWhenIdle();
  const id = nextId++;
  const target = worker;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    target.postMessage({ id, where, op, args });
  });
}

// ---------------------------------------------------------------------------
// The accounts, wherever they are

let emit: () => void = () => {};
let moving: Promise<void> | null = null;

/** Moves accounts kept here into nostrd. They stay here if that fails, for the next time. */
function moveIn(): Promise<void> {
  moving ??= (async () => {
    if (!(await keptHere())) return;
    await work('nostrd', 'move');
    await fs.rm(fileOf(), { force: true });
    emit();
  })()
    .catch((error: unknown) => console.error('ankh: moving the accounts into nostrd failed:', error))
    .finally(() => (moving = null));
  return moving;
}

/** What keeps the accounts. Throws while nostrd should and can't be reached. */
async function whereKept(): Promise<Where> {
  const kept = await nostrdKeepsAnkh();
  if (kept === 'down') throw new Failure({ code: 'signer-down', message: 'The signer isn’t running.' });
  return kept === 'yes' ? 'nostrd' : 'local';
}

/** One of nostrd's methods, by whichever keeps the accounts. */
function call<T>(where: Where, method: string, params: unknown[]): Promise<T> {
  return (where === 'nostrd' ? askNostrd(method, params) : work(where, 'call', method, params)) as Promise<T>;
}

async function state(): Promise<AnkhState> {
  const none = { locked: false, active: null, accounts: [], password: false };
  const kept = await nostrdKeepsAnkh();
  if (kept === 'down') return { ...none, where: 'nostrd', problem: 'signer-down' };
  if (kept === 'yes') {
    const [status, signer] = await Promise.all([
      call<AnkhStatus>('nostrd', 'ankh_status', []),
      askNostrd('status', []) as Promise<{ has_password?: boolean }>,
    ]);
    if (!status.locked) void moveIn();
    return { ...status, where: 'nostrd', problem: null, password: signer.has_password ?? true };
  }
  const problem = sealingMethod() === 'plain' ? 'no-keyring' : null;
  if (!(await keptHere())) return { ...none, where: 'local', problem };
  return { ...(await call<AnkhStatus>('local', 'ankh_status', [])), where: 'local', problem, password: false };
}

// ---------------------------------------------------------------------------
// Looking after keys

const nextLook = new Map<string, number>();

async function lookUp(identity: string, where: Where, fresh = false): Promise<AnkhAccount> {
  // Until it says otherwise, as another look would do the same at the same time.
  nextLook.set(identity, Date.now() + TRY_AGAIN_MS);
  const account = await work<AnkhAccount>(where, 'refresh', identity, fresh);
  nextLook.set(identity, Date.now() + LOOK_UP_MS);
  // nostrd says so itself.
  if (where === 'local') emit();
  return account;
}

async function lookAfter(): Promise<void> {
  const { where, locked, accounts } = await state();
  if (locked) return;
  for (const { identity, ended } of accounts) {
    if (ended || (nextLook.get(identity) ?? 0) > Date.now()) continue;
    await lookUp(identity, where).catch((error: unknown) => console.warn('ankh: could not look up an account’s key:', failureOf(error).message));
  }
}

// ---------------------------------------------------------------------------
// The shell

/** nostrd's methods that the shell may have run as they are. */
const PASSED: Record<string, string> = {
  decrypt: 'ankh_decrypt',
  derive: 'ankh_derive',
  'sign-event': 'ankh_sign_event',
  'nip04-encrypt': 'ankh_nip04_encrypt',
  'nip04-decrypt': 'ankh_nip04_decrypt',
  'nip44-encrypt': 'ankh_nip44_encrypt',
  'nip44-decrypt': 'ankh_nip44_decrypt',
};

async function run(op: string, args: unknown[]): Promise<unknown> {
  if (op === 'state') return state();
  if (op === 'new-secret') return work('local', 'new-secret');
  const where = await whereKept();
  if (Object.hasOwn(PASSED, op)) return call(where, PASSED[op], args);
  switch (op) {
    case 'add': {
      // Said now rather than after seconds of work.
      if (where === 'local') expectKeyring();
      const account = await work<AnkhAccount>(where, 'add', String(args[0]));
      await call(where, 'ankh_set_active', [account.identity]);
      emit();
      // A new account waits for `publish`, which says whether it worked.
      if (args[1] !== true) void lookUp(account.identity, where).catch(() => {});
      return { ...account, active: true };
    }
    case 'publish':
      return lookUp(String(args[0]), where, true);
    case 'set-active':
      await call(where, 'ankh_set_active', [args[0] ?? null]);
      emit();
      return true;
    case 'remove':
      await call(where, 'ankh_remove_account', [args[0], args[1] ?? '']);
      nextLook.delete(String(args[0]));
      emit();
      return true;
    case 'use-nostr':
      if (where !== 'nostrd') throw new Failure({ code: 'unsupported', message: 'That takes nostrd, the signer.' });
      return call(where, 'ankh_import_nostr_key', [args[0]]);
    case 'sign':
    case 'ready':
    case 'set-profile': {
      const profile = await work(where, op, ...args);
      emit();
      return profile;
    }
    case 'profile':
      return work(where, op, ...args);
    default:
      throw new Failure({ code: 'unsupported', message: `no operation ${op}` });
  }
}

export function registerAnkhHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  const { assertShellSender, sendToShell } = options;
  emit = () => sendToShell('ankh:changed');
  onNostrdEvent((event) => {
    if (['ankh_changed', 'locked', 'unlocked', 'connected', 'disconnected'].includes(event)) emit();
  });

  ipcMain.handle('ankh:call', async (event, op: unknown, args: unknown) => {
    assertShellSender(event);
    if (typeof op !== 'string' || !Array.isArray(args)) return { error: { code: 'invalid', message: 'not a request' } };
    try {
      return { result: await run(op, args) };
    } catch (error) {
      return { error: failureOf(error) };
    }
  });

  const look = () => void lookAfter().catch(() => {});
  setTimeout(look, FIRST_LOOK_MS).unref();
  setInterval(look, TRY_AGAIN_MS).unref();
}

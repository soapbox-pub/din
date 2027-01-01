// The thread that does all of Din's work with Ankh accounts: the library is
// loaded here alone in the main process, as a root's signature takes seconds
// in JavaScript, and so may the work that relays ask for.
//
// electron/ankh.mts starts it when it's first needed, and answers what it
// can't do itself: asking nostrd, opening and sealing the local accounts, and
// reaching the network as the rest of Din does.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { parentPort } from 'node:worker_threads';
import { AnkhError, fail } from '@ankh-protocol/ankh/codec';
import { AnkhEngine, type AnkhDraft } from './ankh-engine.mts';
import { LocalBackend, newSecret, type AnkhBackend } from './ankh-local.mts';

/** An error between threads, and on its way to the desktop. */
export interface AnkhFailure {
  code: string;
  message: string;
}

/** A request, in either direction. */
export interface AnkhRequest {
  id: number;
  op: string;
  args: unknown[];
}

export type AnkhReply = { reply: number; result?: unknown; error?: AnkhFailure };

/** What `fetch` is asked of the main process, and what it answers. */
export interface FetchRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface FetchAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

const port = parentPort!;
let nextId = 1;
const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

function askMain<T>(op: string, ...args: unknown[]): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    waiting.set(id, { resolve: resolve as (value: unknown) => void, reject });
    port.postMessage({ id, op, args } satisfies AnkhRequest);
  });
}

/** Through the main process, so that it goes by the system's proxy. */
const fetchByMain: typeof fetch = async (input, init) => {
  const signal = init?.signal;
  signal?.throwIfAborted();
  const request: FetchRequest = {
    url: String(input instanceof Request ? input.url : input),
    method: init?.method ?? 'GET',
    headers: Object.fromEntries(new Headers(init?.headers)),
    body: typeof init?.body === 'string' ? init.body : null,
  };
  const aborted = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const { status, headers, body } = await Promise.race([askMain<FetchAnswer>('fetch', request), aborted]);
  return new Response(status === 204 ? null : body, { status, headers });
};

const local = new LocalBackend({ load: () => askMain('load'), save: (text) => askMain('save', text) });
const nostrd: AnkhBackend = { call: (method, params) => askMain('nostrd', method, params) };
const engines = { local: new AnkhEngine(local, fetchByMain), nostrd: new AnkhEngine(nostrd, fetchByMain) };

/** Moves the accounts kept here into nostrd, which wasn't there before. Only once all are there are they forgotten here. */
async function moveToNostrd(): Promise<void> {
  const { active, accounts } = await local.credentials();
  for (const { credential } of accounts) {
    await engines.nostrd.add(credential).catch((error: unknown) => {
      // One that can sign no more isn't worth keeping the rest back for.
      if (!(error instanceof AnkhError) || error.code !== 'key-over') throw error;
    });
  }
  if (active !== null) await nostrd.call('ankh_set_active', [active]).catch(() => {});
}

async function run(where: keyof typeof engines, op: string, args: unknown[]): Promise<unknown> {
  const engine = engines[where];
  const identity = args[0] as string;
  switch (op) {
    case 'call':
      return (where === 'local' ? local : nostrd).call(args[0] as string, args[1] as unknown[]);
    case 'new-secret':
      return newSecret();
    case 'add':
      return engine.add(args[0] as string);
    case 'refresh':
      return engine.refresh(identity, { fresh: args[1] === true });
    case 'sign':
      await engine.ready(identity);
      return (where === 'local' ? local : nostrd).call('ankh_sign', args);
    case 'publish':
      return engine.publish(identity, args[1] as AnkhDraft);
    case 'set-profile':
      return engine.setProfile(identity, args[1] as { name?: string; about?: string });
    case 'profile':
      return engine.profile(identity);
    case 'ready':
      return engine.ready(identity);
    case 'move':
      return moveToNostrd();
    default:
      return fail('unsupported', `no operation ${op}`);
  }
}

/** An error's code, from the library's errors, a relay's, or a request that ran out of time. */
function failureOf(error: unknown): AnkhFailure {
  if (!(error instanceof Error)) return { code: 'unavailable', message: String(error) };
  const { code } = error as { code?: unknown };
  return { code: typeof code === 'string' ? code : 'unavailable', message: error.message };
}

port.on('message', (message: (AnkhRequest & { where: keyof typeof engines }) | AnkhReply) => {
  if ('reply' in message) {
    const asked = waiting.get(message.reply);
    waiting.delete(message.reply);
    if (message.error) asked?.reject(new AnkhError(message.error.code, message.error.message));
    else asked?.resolve(message.result);
    return;
  }
  run(message.where, message.op, message.args).then(
    (result) => port.postMessage({ reply: message.id, result } satisfies AnkhReply),
    (error: unknown) => port.postMessage({ reply: message.id, error: failureOf(error) } satisfies AnkhReply),
  );
});

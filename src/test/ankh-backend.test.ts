import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createSigningKey, kemKeyPair, signer } from '@ankh-protocol/ankh/algs';
import { formatAnkhKey } from '@ankh-protocol/ankh/ankh-key';
import { AnkhError, b64u, timestamp } from '@ankh-protocol/ankh/codec';
import { derivationKey, deriveSecret, keySeeds } from '@ankh-protocol/ankh/derive';
import { encryptRecord } from '@ankh-protocol/ankh/encrypted';
import { errorFrom, parseQueryString, publishResponse } from '@ankh-protocol/ankh/http';
import { definitionBytes, HOMES_KIND, kindOf, POST_DEFINITION, POST_KIND, PROFILE_KIND, SIGNING_KEY_KIND, type Definition } from '@ankh-protocol/ankh/kinds';
import { createKeyRecord, type AnkhRecord } from '@ankh-protocol/ankh/record';
import { parseSecret } from '@ankh-protocol/ankh/seed';
import { Store } from '@ankh-protocol/ankh/store';
import { validateRecord } from '@ankh-protocol/ankh/validate';
import { verifyEvent, type Event } from 'nostr-tools';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { AnkhEngine } from '../../electron/ankh-engine.mts';
import { LocalBackend, type AnkhAccount, type AnkhBackend, type AnkhStatus } from '../../electron/ankh-local.mts';

/** The example in Ankh's specification (01 §10.1). */
const SECRET = 'ankh-secret:SLEjtR5x4Y0nfsjKoG5_5v1bYyAWQw5NtzwC';
const seed = parseSecret(SECRET);
const DAY = 86_400_000;
const at = (ms = 0) => timestamp(Date.now() + ms);

const NOTES: Definition = {
  name: 'example-notes',
  slot: { type: 'string', max: 0 },
  readers: ['author'],
  body: {
    type: 'object',
    fields: {
      key: { type: 'cid' },
      notes: { type: 'encrypted', key: 'body.key', of: { type: 'object', fields: { text: { type: 'string', max: 100 } }, required: ['text'] } },
    },
    required: ['key', 'notes'],
  },
};

const post = () => ({ kind: POST_KIND, slot: 'p6yqcueapkm3x', published: at(), updated: at(), body: { content: 'Hé' } });

/** A signing key that was issued elsewhere, with its record. */
function elsewhere(until = 80 * DAY, encryption: Uint8Array[] = []) {
  const signing = createSigningKey();
  const root = signer('slh128s', keySeeds.root(seed));
  const key = signer('falcon512', signing).key;
  const record = createKeyRecord({ root, key, updated: at(-DAY), until: at(until) });
  const version = (o: { until?: string; revoked?: 'compromised' }) => createKeyRecord({ root, key, published: record.published, updated: at(), ...o });
  return { record, version, text: formatAnkhKey({ name: record.slot!, signing, encryption }) };
}

const codeOf = (asked: Promise<unknown>): Promise<string> => asked.then(() => 'answered', (e: unknown) => (e instanceof AnkhError ? e.code : String(e)));

const children: ChildProcess[] = [];
const folders: string[] = [];
afterAll(() => {
  for (const child of children) child.kill();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});

function local(): Promise<AnkhBackend> {
  let text: string | null = null;
  return Promise.resolve(new LocalBackend({ load: async () => text, save: async (next) => void (text = next) }));
}

/** nostrd itself, given its binary: DIN_TEST_NOSTRD=/path/to/nostrd. */
async function daemon(): Promise<AnkhBackend> {
  const folder = mkdtempSync(path.join(tmpdir(), 'din-ankh-'));
  folders.push(folder);
  const socket = path.join(folder, 'signer.sock');
  children.push(spawn(process.env.DIN_TEST_NOSTRD!, ['serve', '--state-dir', path.join(folder, 'state'), '--socket', socket], { stdio: 'ignore' }));
  let conn: net.Socket;
  for (;;) {
    conn = net.createConnection(socket);
    if (await new Promise((resolve) => conn.once('connect', () => resolve(true)).once('error', () => resolve(false)))) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const waiting = new Map<string, (reply: { result?: unknown; error?: { code: number; message: string; ankh?: string } }) => void>();
  let buffer = '';
  conn.setEncoding('utf8').on('data', (chunk: string) => {
    buffer += chunk;
    for (let end: number; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) {
      const message = JSON.parse(buffer.slice(0, end));
      waiting.get(message.id)?.(message);
    }
  });
  conn.write(`${JSON.stringify({ client: 'test' })}\n`);
  let id = 0;
  return {
    call: (method, params) =>
      new Promise((resolve, reject) => {
        waiting.set(String(++id), ({ result, error }) =>
          error ? reject(new AnkhError(error.ankh ?? ({ 3: 'invalid', 4: 'not-found' } as Record<number, string>)[error.code] ?? 'unavailable', error.message)) : resolve(result),
        );
        conn.write(`${JSON.stringify({ id: String(id), method, params })}\n`);
      }),
  };
}

const backends: [string, () => Promise<AnkhBackend>][] = [['kept by Din', local]];
if (process.env.DIN_TEST_NOSTRD) backends.push(['kept by nostrd', daemon]);

describe.each(backends)('Ankh accounts %s', (_, open) => {
  let backend: AnkhBackend;
  const call = <T = AnkhAccount>(method: string, ...params: unknown[]) => backend.call(`ankh_${method}`, params) as Promise<T>;
  beforeEach(async () => {
    backend = await open();
  });

  it('are made from a secret, and sign', async () => {
    const account = await call('import_account', SECRET);
    expect(account).toMatchObject({ identity: signer('slh128s', keySeeds.root(seed)).identity, whole: true, ended: false, active: true });
    expect(await call<AnkhStatus>('status')).toEqual({ locked: false, active: account.identity, accounts: [account] });
    expect(await codeOf(call('import_account', SECRET))).toBe('exists');
    expect(await codeOf(call('import_account', 'ankh-secret:nope'))).toBe('invalid');

    const record = await call<AnkhRecord>('sign', account.identity, post(), POST_DEFINITION);
    expect(validateRecord(record, [account.key_record])).toMatchObject({ valid: true });
    expect(await codeOf(call('sign', account.identity, post(), NOTES))).toBe('invalid');
    expect(await codeOf(call('sign', 'did:key:nobody', post(), POST_DEFINITION))).toBe('not-found');
    expect(validateRecord(await call<AnkhRecord>('encryption_key_record', account.identity))).toMatchObject({ valid: true, signer: 'root' });
  });

  it('decrypt and derive', async () => {
    const { identity } = await call('import_account', SECRET);
    const { key } = kemKeyPair(keySeeds.encryption(seed, 1));
    const fields = { notes: { text: 'Nf3' } };
    const sealed = encryptRecord({ kind: kindOf(NOTES), slot: '', published: at(), updated: at(), body: {} }, fields, NOTES, identity, key);
    const record = await call<AnkhRecord>('sign', identity, sealed, NOTES);
    expect(await call('decrypt', identity, record, [NOTES])).toEqual({ fields, kinds: [kindOf(NOTES)] });
    expect(await codeOf(call('decrypt', identity, record, []))).toBe('invalid');
    expect(await call('derive', identity, 'https://app.example', 'x')).toBe(b64u.encode(deriveSecret(derivationKey(seed), 'https://app.example', 'x')));
  });

  it('can be only a signing key, which the secret replaces', async () => {
    const ours = keySeeds.encryption(seed, 0);
    const { record, text } = elsewhere(80 * DAY, [ours, new Uint8Array(64).fill(9)]);
    expect(await codeOf(call('import_account', text, elsewhere().record, []))).not.toBe('answered');
    const account = await call('import_account', text, record, []);
    expect(account).toMatchObject({ whole: false, nostr: null, key_record: record });
    await call('sign', account.identity, post(), POST_DEFINITION);
    expect(await codeOf(call('derive', account.identity, 'https://app.example', 'x'))).toBe('unsupported');
    expect(await codeOf(call('encryption_key_record', account.identity))).toBe('unsupported');
    expect(await call('import_account', SECRET)).toMatchObject({ whole: true });
    expect(await codeOf(call('import_account', text, record, []))).toBe('exists');
  });

  it('take in what was said of their key elsewhere, and no less', async () => {
    const { record, version, text } = elsewhere(20 * DAY);
    const { identity } = await call('import_account', text, record, []);
    const later = version({ until: at(60 * DAY) });
    expect(await call('take_key_record', identity, later)).toMatchObject({ key_record: later, ended: false });
    expect(await call('take_key_record', identity, record)).toMatchObject({ key_record: later });
    expect(await codeOf(call('take_key_record', identity, elsewhere().record))).not.toBe('answered');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await call('take_key_record', identity, version({ revoked: 'compromised' }))).toMatchObject({ ended: true });
    expect(await codeOf(call('sign', identity, post(), POST_DEFINITION))).toBe('unavailable');
    expect(await codeOf(call('renew_key', identity))).toBe('unavailable');
  });

  it('have a Nostr key', async () => {
    const { identity, nostr } = await call('import_account', SECRET);
    const event = await call<Event>('sign_event', { kind: 1, content: 'hi', tags: [], created_at: 1 }, identity);
    expect(event.pubkey).toBe(nostr);
    expect(verifyEvent(event)).toBe(true);
    for (const nip of ['nip04', 'nip44']) {
      const sent = await call(`${nip}_encrypt`, nostr, 'hi', identity);
      expect(await call(`${nip}_decrypt`, nostr, sent, identity)).toBe('hi');
    }
  });

  it('are signed out of, and removed', async () => {
    const { identity } = await call('import_account', SECRET);
    await call('set_active', null);
    expect(await call<AnkhStatus>('status')).toMatchObject({ active: null, accounts: [{ identity, active: false }] });
    await call('set_active', identity);
    await call('remove_account', identity, '');
    expect(await call<AnkhStatus>('status')).toEqual({ locked: false, active: null, accounts: [] });
  });
});

/** A relay as the reference implementation has one, in this process. */
function relay() {
  const store = new Store();
  const state = { down: false, store };
  const answer = (input: unknown, init: RequestInit = {}): unknown => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/.well-known/')) return { path: '' };
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (url.pathname === '/records') {
      store.addDefinition(body.record.kind, definitionBytes(body.definition));
      const { status, body: said } = publishResponse(body.record.id, store.publish(body.record));
      if (status >= 400) throw Object.assign(new Error('refused'), { said });
      return said;
    }
    return { records: store.query(body ?? parseQueryString(url.search.slice(1)).query) };
  };
  const fetchIt = (async (input, init) => {
    if (state.down) throw new TypeError('fetch failed');
    try {
      return Response.json(answer(input, init));
    } catch (error) {
      const { status, body } = 'said' in (error as object) ? { status: 422, body: (error as { said: unknown }).said } : errorFrom(error);
      return Response.json(body, { status });
    }
  }) as typeof fetch;
  return Object.assign(state, { fetch: fetchIt });
}

describe('looking after Ankh accounts', () => {
  const URL_ = 'https://relay.example/';

  it('tells relays of a new account, or can try again', async () => {
    const home = relay();
    const engine = new AnkhEngine(await local(), home.fetch, [URL_]);
    const { identity } = await engine.add(SECRET);
    home.down = true;
    await expect(engine.refresh(identity, { fresh: true })).rejects.toThrow();
    home.down = false;
    await engine.refresh(identity, { fresh: true });
    await engine.refresh(identity, { fresh: true });
    const has = (kind: string) => home.store.query({ where: { author: identity, kind } });
    expect(has(SIGNING_KEY_KIND)).toHaveLength(1);
    expect(has(HOMES_KIND)).toMatchObject([{ body: { relays: [URL_] } }]);
    await engine.setProfile(identity, { name: ' Heidi ', about: '' });
    expect(await engine.profile(identity)).toEqual({ name: 'Heidi' });
    const links = [{ url: 'https://heidi.example/' }];
    const first = await engine.publish(identity, { kind: PROFILE_KIND, slot: '', body: { name: 'Heidi', content: 'Hills', links } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await engine.setProfile(identity, { about: 'Mountains' })).toEqual({ name: 'Heidi', about: 'Mountains' });
    expect(has(PROFILE_KIND)).toMatchObject([{ published: first.published, body: { name: 'Heidi', content: 'Mountains', links } }]);
    expect(await engine.setProfile(identity, { name: '' })).toEqual({ about: 'Mountains' });
    home.down = true;
    await expect(engine.setProfile(identity, { name: 'Peter' })).rejects.toThrow();
  });

  it('signs in by a key from elsewhere, until it’s revoked', async () => {
    const home = relay();
    const engine = new AnkhEngine(await local(), home.fetch, [URL_]);
    const { record, version, text } = elsewhere();
    expect(await codeOf(engine.add(text))).toBe('key-unknown');
    expect(await codeOf(engine.add('ankh-key:nope'))).toBe('bad-key');
    expect(await codeOf(engine.add('ankh-secret:nope'))).toBe('bad-secret');
    home.store.put(record);
    const { identity } = await engine.add(text);
    expect(await engine.refresh(identity)).toMatchObject({ ended: false });
    home.store.put(version({ revoked: 'compromised' }));
    expect(await engine.refresh(identity)).toMatchObject({ ended: true });
    expect(await codeOf(engine.ready(identity))).toBe('key-over');
  });
});

import { createSigningKey, kemKeyPair, signer } from '@ankh-protocol/ankh/algs';
import { formatAnkhKey } from '@ankh-protocol/ankh/ankh-key';
import { operationKind } from '@ankh-protocol/ankh/auth';
import { AnkhError, b64u, timestamp } from '@ankh-protocol/ankh/codec';
import { derivationKey, deriveSecret, keySeeds } from '@ankh-protocol/ankh/derive';
import { encryptRecord } from '@ankh-protocol/ankh/encrypted';
import {
  AUTH_DEFINITION,
  AUTH_KIND,
  DELETION_DEFINITION,
  DELETION_KIND,
  kindOf,
  POST_DEFINITION,
  POST_KIND,
  SIGNING_KEY_DEFINITION,
  SIGNING_KEY_KIND,
  type Definition,
} from '@ankh-protocol/ankh/kinds';
import { createKeyRecord, type AnkhRecord } from '@ankh-protocol/ankh/record';
import { formatSecret } from '@ankh-protocol/ankh/seed';
import { validateRecord } from '@ankh-protocol/ankh/validate';
import { getPublicKey, nip04, nip44, verifyEvent, type Event } from 'nostr-tools';
import { NSecSigner } from '@nostrify/nostrify';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { LocalBackend, type AnkhAccount } from '../../../electron/ankh-local.mts';
import type { AnkhDecision, AnkhQuestion, AskedPermission, ConnectQuestion } from './protocol';
import { answerSite, type Accounts, type SignerHost } from './service';
import { setNostrAccount } from './nostrKey';
import { blockSite, getAnkhSites, removeSite, type Rule } from './sites';

const seed = new Uint8Array(24).fill(7);
const root = signer('slh128s', keySeeds.root(seed));
const { identity } = root;
const ORIGIN = 'https://app.example.com';

/** The example that the spec has of an encrypted field (03 §5.19). */
const NOTES: Definition = {
  name: 'example-notes',
  slot: { type: 'string', max: 0 },
  readers: ['author'],
  body: {
    type: 'object',
    fields: {
      key: { type: 'cid' },
      notes: { type: 'encrypted', key: 'body.key', of: { type: 'object', fields: { text: { type: 'string', max: 10000 } }, required: ['text'] } },
    },
    required: ['key', 'notes'],
  },
};

/** What src/lib/ankh.ts asks of the main process, with the accounts right here. */
async function accountsWith(...credential: unknown[]): Promise<{ accounts: Accounts; account: AnkhAccount }> {
  const backend = new LocalBackend({ load: async () => null, save: async () => {} });
  const call = <T>(method: string, ...params: unknown[]) => backend.call(method, params) as Promise<T>;
  const account = await call<AnkhAccount>('ankh_import_account', ...credential);
  return {
    account,
    accounts: {
      state: async () => ({ ...(await call<object>('ankh_status')), where: 'local', problem: null, password: false }) as never,
      ready: async (id) => (await call<{ accounts: AnkhAccount[] }>('ankh_status')).accounts.find((a) => a.identity === id)!,
      sign: (id, template, definition) => call('ankh_sign', id, template, definition),
      decrypt: (id, record, definitions) => call('ankh_decrypt', id, record, definitions),
      derive: (id, namespace, info) => call('ankh_derive', id, namespace, info),
      signEvent: (id, event) => call('ankh_sign_event', event, id),
      encrypt: (id, nip, peer, text) => call(nip === 44 ? 'ankh_nip44_encrypt' : 'ankh_nip04_encrypt', peer, text, id),
      decryptText: (id, nip, peer, text) => call(nip === 44 ? 'ankh_nip44_decrypt' : 'ankh_nip04_decrypt', peer, text, id),
    },
  };
}

let whole: Awaited<ReturnType<typeof accountsWith>>;
beforeAll(async () => {
  whole = await accountsWith(formatSecret(seed));
}, 60_000);
beforeEach(() => localStorage.clear());

/** A user with an answer ready, and what they were asked. */
function someone(decision: AnkhDecision = 'once', allow: (p: AskedPermission[]) => Rule[] = () => [], accounts = whole.accounts) {
  const user = {
    decision,
    asked: [] as AnkhQuestion[],
    connects: [] as ConnectQuestion[],
    whileAsked: () => {},
  };
  const host: SignerHost = {
    accounts,
    asker: {
      connect: async (question) => {
        user.connects.push(question);
        return { identity, allowed: allow(question.permissions) };
      },
      ask: async (_, question) => {
        user.asked.push(question);
        user.whileAsked();
        return user.decision;
      },
    },
    nostrSigner: () => undefined,
    checkReplacement: async () => null,
    remember: () => {},
  };
  return Object.assign(user, { host });
}
type User = ReturnType<typeof someone>;

const all = (permissions: AskedPermission[]) => permissions.map(({ rule }) => rule);
const call = (user: User, method: string, params: object, origin = ORIGIN) => answerSite(origin, { method, params }, user.host);
const codeOf = async (answer: ReturnType<typeof answerSite>) => {
  const a = await answer;
  return 'error' in a ? a.error.code : 'answered';
};
const resultOf = async <T>(answer: ReturnType<typeof answerSite>): Promise<T> => {
  const a = await answer;
  if ('error' in a) throw new AnkhError(a.error.code, a.error.message ?? '');
  return a.result as T;
};
const now = () => timestamp(Date.now());
const post = (content = 'Hello') => ({ kind: POST_KIND, slot: 'p6yqcueapkm3x', published: now(), updated: now(), body: { content } });
const signPost = (user: User) => call(user, 'sign', { identity, record: post(), definition: POST_DEFINITION });

describe('the Ankh signer', () => {
  it('connects, signs, and lets go', async () => {
    const user = someone();
    expect(await codeOf(signPost(user))).toBe('not-found');
    const connected = await resultOf<{ identity: string; keyRecord: AnkhRecord; methods: string[] }>(call(user, 'connect', { client: { name: 'Example' } }));
    expect(connected.identity).toBe(identity);
    expect(connected.keyRecord).toEqual(whole.account.key_record);
    expect(connected.methods).toContain('nostr-sign');
    expect(user.connects[0].claimed).toBe('Example');

    const record = await resultOf<AnkhRecord>(signPost(user));
    expect(validateRecord(record, [whole.account.key_record])).toMatchObject({ valid: true });
    expect(record).toMatchObject({ author: identity, key: whole.account.key_record.slot });
    expect(user.asked).toMatchObject([{ ask: 'sign', deletes: 0, kind: { name: 'post' }, always: [{ method: 'sign', kind: POST_KIND }] }]);

    expect(await resultOf(call(user, 'disconnect', { identity }))).toBe(true);
    expect(await codeOf(signPost(user))).toBe('not-found');
  });

  it('gives each origin only what it was given itself', async () => {
    const user = someone();
    await call(user, 'connect', {});
    expect(await codeOf(call(user, 'sign', { identity, record: post(), definition: POST_DEFINITION }, `${ORIGIN}:8443`))).toBe('not-found');
  });

  it('refuses malformed requests without asking', async () => {
    const user = someone();
    await call(user, 'connect', {});
    const sign = (record: object, definition: unknown = POST_DEFINITION) => codeOf(call(user, 'sign', { identity, record, definition }));
    expect(await sign(post(), null)).toBe('invalid');
    expect(await sign(post(), NOTES)).toBe('invalid');
    expect(await sign(post(), [POST_DEFINITION])).toBe('invalid');
    expect(await sign({ ...post(), sig: '' })).toBe('invalid');
    expect(await sign({ ...post(), body: {} })).toBe('invalid');
    const key = signer('falcon512', createSigningKey()).key;
    expect(await sign({ ...post(), kind: SIGNING_KEY_KIND, body: { publicKey: key } }, SIGNING_KEY_DEFINITION)).toBe('invalid');
    expect(await call(user, 'sign', { identity, record: { ...post(), key: kindOf(NOTES) }, definition: POST_DEFINITION })).toMatchObject({
      error: { code: 'key-changed', key: whole.account.key_record.slot },
    });
    for (const method of ['issue', 'revoke', 'toString']) expect(await codeOf(call(user, method, { identity }))).toBe('unsupported');
    for (const info of [undefined, '', 'a\0b', 'x'.repeat(257)]) expect(await codeOf(call(user, 'derive', { identity, info }))).toBe('invalid');
    expect(await codeOf(call(user, 'decrypt', { identity, record: post(), definitions: [] }))).toBe('invalid');
    expect(await codeOf(answerSite(ORIGIN, { method: 'sign', params: [] }, user.host))).toBe('invalid');
    expect(await codeOf(answerSite(ORIGIN, { method: 1, params: {} }, user.host))).toBe('invalid');
    expect(user.asked).toEqual([]);
  });

  it('goes by what the user said before', async () => {
    const user = someone('always');
    await call(user, 'connect', {});
    await signPost(user);
    await signPost(user);
    expect(user.asked).toHaveLength(1);

    const other = someone('refuse-always');
    await call(other, 'connect', {});
    expect(await codeOf(signPost(other))).toBe('not-allowed');
    expect(await codeOf(signPost(other))).toBe('not-allowed');
    expect(other.asked).toHaveLength(1);

    // A site can't undo that by letting go and connecting again.
    await call(other, 'disconnect', { identity });
    await call(other, 'connect', {});
    expect(await codeOf(signPost(other))).toBe('not-allowed');
    expect(other.asked).toHaveLength(1);
  });

  it('signs nothing for a site that lost the identity while the user was asked', async () => {
    const user = someone('always');
    await call(user, 'connect', {});
    user.whileAsked = () => removeSite(ORIGIN);
    expect(await codeOf(signPost(user))).toBe('not-found');
    expect(getAnkhSites()).toEqual({});
  });

  it('refuses a blocked site, and keeps it blocked', async () => {
    const user = someone();
    await call(user, 'connect', {});
    blockSite(ORIGIN);
    expect(await codeOf(call(user, 'connect', {}))).toBe('not-allowed');
    expect(await codeOf(signPost(user))).toBe('not-found');
    expect(user.connects).toHaveLength(1);
  });

  it('tells a site to come back later while the signer is locked', async () => {
    const user = someone();
    await call(user, 'connect', {});
    const locked = someone('once', undefined, {
      ...whole.accounts,
      state: async () => ({ locked: true, active: null, accounts: [], where: 'nostrd', problem: null, password: true }),
    });
    expect(await codeOf(signPost(locked))).toBe('unavailable');
  });

  it('signs in where it was allowed to, and asks elsewhere', async () => {
    const user = someone('refuse', all);
    const url = 'https://relay.example.com/';
    await call(user, 'connect', {
      permissions: [
        { method: 'sign', kind: AUTH_KIND, body: { url } },
        // It would let the site sign in anywhere, so it isn't offered.
        { method: 'sign', kind: AUTH_KIND },
      ],
      definitions: [AUTH_DEFINITION],
    });
    expect(all(user.connects[0].permissions)).toEqual([{ method: 'sign', kind: AUTH_KIND, body: { url }, name: 'auth' }]);
    const auth = (body: object) =>
      call(user, 'sign', {
        identity,
        record: { kind: AUTH_KIND, published: now(), expires: timestamp(Date.now() + 300_000), body },
        definition: AUTH_DEFINITION,
      });
    expect(await codeOf(auth({ url }))).toBe('answered');
    expect(user.asked).toHaveLength(0);
    expect(await codeOf(auth({ url: 'https://other.example.com/' }))).toBe('not-allowed');
    // "Always" would be for that service, and the operations.
    const kinds = [operationKind('file-upload')];
    await auth({ url: 'https://files.example.com/', kinds });
    expect(user.asked[1].always).toEqual([{ method: 'sign', kind: AUTH_KIND, name: 'auth', body: { url: 'https://files.example.com/', kinds } }]);
  });

  it('says when a record deletes others', async () => {
    const user = someone('refuse');
    await call(user, 'connect', { permissions: [{ method: 'sign', kind: DELETION_KIND }], definitions: [DELETION_DEFINITION] });
    expect(user.connects[0].permissions[0].kind).toMatchObject({ deletes: true });
    await call(user, 'sign', {
      identity,
      record: { kind: DELETION_KIND, published: now(), body: { ids: [whole.account.key_record.id] } },
      definition: DELETION_DEFINITION,
    });
    expect(user.asked).toMatchObject([{ ask: 'sign', deletes: 1 }]);
  });

  it('decrypts what’s to any of the account’s encryption keys, by kind', async () => {
    const user = someone('always');
    await call(user, 'connect', {});
    const { key } = kemKeyPair(keySeeds.encryption(seed, 1));
    const fields = { notes: { text: 'Nf3' } };
    const sealed = encryptRecord({ kind: kindOf(NOTES), slot: '', published: now(), updated: now(), body: {} }, fields, NOTES, identity, key);
    const record = await resultOf<AnkhRecord>(call(user, 'sign', { identity, record: sealed, definition: NOTES }));
    for (let i = 0; i < 2; i++) expect(await resultOf(call(user, 'decrypt', { identity, record, definitions: [NOTES] }))).toEqual({ fields });
    expect(user.asked).toMatchObject([
      { ask: 'sign', kind: { name: 'example-notes', encrypts: true } },
      { ask: 'decrypt', kinds: [{ name: 'example-notes' }], always: [{ method: 'decrypt', kind: kindOf(NOTES) }] },
    ]);
  });

  it('derives a secret of the site’s own', async () => {
    const user = someone();
    await call(user, 'connect', {});
    const secret = await resultOf<string>(call(user, 'derive', { identity, info: 'settings' }));
    expect(secret).toBe(b64u.encode(deriveSecret(derivationKey(seed), ORIGIN, 'settings')));
  });

  it('signs with an account’s key alone, which has no Nostr key and derives nothing', async () => {
    const signing = createSigningKey();
    const record = createKeyRecord({
      root,
      key: signer('falcon512', signing).key,
      updated: timestamp(Date.now() - 1000),
      until: timestamp(Date.now() + 80 * 86_400_000),
    });
    const { accounts } = await accountsWith(formatAnkhKey({ name: record.slot!, signing }), record, []);
    const user = someone('once', all, accounts);
    const { methods } = await resultOf<{ methods: string[] }>(call(user, 'connect', { permissions: [{ method: 'nostr-key' }, { method: 'derive' }] }));
    expect(methods).toEqual([]);
    expect(getAnkhSites()[ORIGIN].identities[identity].rules).toEqual([]);
    expect(await codeOf(signPost(user))).toBe('answered');
    expect(await codeOf(call(user, 'nostr-key', { identity }))).toBe('unsupported');
    expect(await codeOf(call(user, 'derive', { identity, info: 'x' }))).toBe('unsupported');
  });
});

describe('the Nostr methods', () => {
  const event = (kind: number, tags: string[][] = [], content = '') => ({ kind, created_at: Math.floor(Date.now() / 1000), tags, content });
  const sk = new Uint8Array(32).fill(9);

  it('sign events that verify, by rules for their kind', async () => {
    const user = someone('refuse', all);
    await call(user, 'connect', { permissions: [{ method: 'nostr-sign', kind: 1 }, { method: 'nostr-sign' }, { method: 'nostr-sign', kind: 62 }] });
    expect(user.connects[0].permissions).toEqual([{ rule: { method: 'nostr-sign', kind: 1 } }]);
    const pubkey = await resultOf<string>(call(user, 'nostr-key', { identity }));
    const signed = await resultOf<Event>(call(user, 'nostr-sign', { identity, event: { ...event(1, [['t', 'x']], 'hi'), id: 'ignored' } }));
    expect(verifyEvent(signed)).toBe(true);
    expect(signed.pubkey).toBe(pubkey);
    expect(user.asked).toHaveLength(0);
    expect(await codeOf(call(user, 'nostr-sign', { identity, event: event(7) }))).toBe('not-allowed');
    expect(await call(user, 'nostr-sign', { identity, event: { ...event(1), pubkey: 'ab'.repeat(32) } })).toMatchObject({
      error: { code: 'key-changed', key: pubkey },
    });
  });

  it('ask every time for what can’t be undone', async () => {
    const user = someone('always', () => [5, 62, 17375, 30078].map((kind) => ({ method: 'nostr-sign', kind })));
    await call(user, 'connect', {});
    const events = [event(62), event(17375), event(5, [['k', '7375']]), event(5, [['e', 'ab'.repeat(32)]]), event(30078, [['d', 'x/monero-wallet']])];
    for (const e of events) for (let i = 0; i < 2; i++) await call(user, 'nostr-sign', { identity, event: e });
    expect(user.asked).toHaveLength(events.length * 2);
    expect(user.asked.every((q) => q.always === undefined)).toBe(true);
    // Another app's data is by the rule, as is a deletion of what's no wallet.
    await call(user, 'nostr-sign', { identity, event: event(30078, [['d', 'settings']]) });
    await call(user, 'nostr-sign', { identity, event: event(5, [['e', 'ab'.repeat(32)], ['k', '1']]) });
    expect(user.asked).toHaveLength(events.length * 2);
  });

  it('remember an answer for what the event reaches, not its whole kind', async () => {
    const user = someone('always');
    await call(user, 'connect', {});
    const auth = (relay: string) => call(user, 'nostr-sign', { identity, event: event(22242, [['relay', relay], ['challenge', 'x']]) });
    await auth('wss://one.example.com');
    await auth('wss://one.example.com');
    expect(user.asked).toHaveLength(1);
    await auth('wss://two.example.com');
    expect(user.asked).toHaveLength(2);
    // The site's own server asks nobody.
    const request = (url: string) => call(user, 'nostr-sign', { identity, event: event(27235, [['u', url], ['method', 'GET']]) });
    expect(await codeOf(request(`${ORIGIN}/api`))).toBe('answered');
    expect(user.asked).toHaveLength(2);
    await request('https://other.example.com/api');
    expect(user.asked).toHaveLength(3);
  });

  it('never write Din’s own settings', async () => {
    const user = someone('once');
    await call(user, 'connect', {});
    const sign = (tags: string[][]) => codeOf(call(user, 'nostr-sign', { identity, event: event(30078, tags) }));
    expect(await sign([['d', 'computer.din.settings']])).toBe('not-allowed');
    expect(await sign([['d', 'a'], ['d', 'b']])).toBe('invalid');
    expect(user.asked).toHaveLength(0);
  });

  it('encrypt and decrypt, and guard secrets', async () => {
    const user = someone('once', all);
    await call(user, 'connect', { permissions: [{ method: 'nostr-nip44-decrypt' }, { method: 'nostr-nip04-decrypt' }, { method: 'nostr-nip44-encrypt' }] });
    const pubkey = await resultOf<string>(call(user, 'nostr-key', { identity }));
    const peer = getPublicKey(sk);
    const key = nip44.getConversationKey(sk, pubkey);

    const sent = await resultOf<string>(call(user, 'nostr-nip44-encrypt', { identity, publicKey: peer, plaintext: 'hi' }));
    expect(nip44.decrypt(sent, key)).toBe('hi');
    expect(await resultOf(call(user, 'nostr-nip44-decrypt', { identity, publicKey: peer, ciphertext: nip44.encrypt('yo', key) }))).toBe('yo');
    expect(await resultOf(call(user, 'nostr-nip04-decrypt', { identity, publicKey: peer, ciphertext: nip04.encrypt(sk, pubkey, 'old') }))).toBe('old');
    expect(user.asked).toHaveLength(0);

    const secret = JSON.stringify([['privkey', 'ab'.repeat(32)], ['mint', 'https://mint.example.com']]);
    await call(user, 'nostr-nip44-decrypt', { identity, publicKey: peer, ciphertext: nip44.encrypt(secret, key) });
    expect(user.asked).toMatchObject([{ ask: 'nostr-decrypt', guard: 'secret' }]);
    expect(user.asked[0].always).toBeUndefined();
  });

  it('answer as the Nostr account that the user chose, which sites have to ask for anew', async () => {
    const user = someone('once', all);
    const other = getPublicKey(sk);
    const signers = new Map([[other, new NSecSigner(sk)]]);
    user.host.nostrSigner = (pubkey) => signers.get(pubkey);
    await call(user, 'connect', { permissions: [{ method: 'nostr-sign', kind: 1 }, { method: 'derive' }] });
    const own = await resultOf<string>(call(user, 'nostr-key', { identity }));
    expect(user.asked).toHaveLength(0);

    setNostrAccount(whole.account, other);
    expect(getAnkhSites()[ORIGIN].identities[identity].rules).toEqual([{ method: 'derive' }]);
    expect(await resultOf(call(user, 'nostr-key', { identity }))).toBe(other);
    expect(await call(user, 'nostr-sign', { identity, event: { ...event(1), pubkey: own } })).toMatchObject({ error: { code: 'key-changed', key: other } });
    const signed = await resultOf<Event>(call(user, 'nostr-sign', { identity, event: event(1, [], 'hi') }));
    expect(signed.pubkey).toBe(other);
    expect(verifyEvent(signed)).toBe(true);
    const sent = await resultOf<string>(call(user, 'nostr-nip44-encrypt', { identity, publicKey: own, plaintext: 'hi' }));
    expect(await resultOf(call(user, 'nostr-nip44-decrypt', { identity, publicKey: own, ciphertext: sent }))).toBe('hi');
    expect(user.asked.map((q) => 'pubkey' in q && q.pubkey)).toEqual([other, other, other, other, other]);

    // An answer about one key is none about another.
    user.decision = 'always';
    user.whileAsked = () => setNostrAccount(whole.account, null);
    const changed = await call(user, 'nostr-sign', { identity, event: event(1) });
    expect(changed).toMatchObject({ error: { code: 'key-changed' } });
    // Nor does it show the site the key that it wasn't allowed to see.
    expect(changed).not.toHaveProperty('error.key');
    expect(getAnkhSites()[ORIGIN].identities[identity].rules).toEqual([{ method: 'derive' }]);

    // Its own key is never used in place of one that isn't here.
    setNostrAccount(whole.account, other);
    signers.clear();
    expect(await codeOf(call(user, 'nostr-sign', { identity, event: event(1) }))).toBe('unavailable');
  });

  it('name the right key only to a site that may see it', async () => {
    const user = someone('refuse-always');
    const other = getPublicKey(sk);
    user.host.nostrSigner = (pubkey) => (pubkey === other ? new NSecSigner(sk) : undefined);
    await call(user, 'connect', {});
    setNostrAccount(whole.account, other);
    expect(await codeOf(call(user, 'nostr-key', { identity }))).toBe('not-allowed');
    const wrong = await call(user, 'nostr-sign', { identity, event: { ...event(1), pubkey: '00'.repeat(32) } });
    expect(wrong).toMatchObject({ error: { code: 'not-allowed' } });
    expect(JSON.stringify(wrong)).not.toContain(other);
  });

  it('don’t say whether a ciphertext opens until that’s allowed', async () => {
    const user = someone('refuse');
    await call(user, 'connect', {});
    const broken = { identity, publicKey: getPublicKey(sk), ciphertext: `${btoa('0123456789abcdef')}?iv=${btoa('0123456789abcdef')}` };
    expect(await codeOf(call(user, 'nostr-nip04-decrypt', broken))).toBe('not-allowed');
    user.decision = 'once';
    expect(await codeOf(call(user, 'nostr-nip04-decrypt', broken))).toBe('invalid');
  });
});

// Ankh accounts (https://github.com/ankh-protocol/ankh) where there's no
// nostrd to keep them: on Windows, macOS, and other Linux systems.
//
// It answers nostrd's `ankh_*` methods as nostrd does (its README, "Ankh
// accounts"), so nothing that uses one knows which it is, and the same tests
// run against both (src/test/ankh-backend.test.ts). Two things differ: there's
// no password here, and a Nostr key can't be made one of Nostr's accounts.
//
// It runs in electron/ankh-worker.mts, as the root's signature takes seconds
// in JavaScript. All of the accounts are one text, which electron/ankh.mts
// seals and keeps (electron/sealing.mts): this module sees no file.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { finalizeEvent } from 'nostr-tools/pure';
import * as nip04 from 'nostr-tools/nip04';
import * as nip44 from 'nostr-tools/nip44';
import { createSigningKey, kemKeyPair, keySlot, signer, type Signer } from '@ankh-protocol/ankh/algs';
import { formatAnkhKey, openAnkhKey, parseAnkhKey, type AnkhKey } from '@ankh-protocol/ankh/ankh-key';
import { isAhead } from '@ankh-protocol/ankh/backend';
import { AnkhError, b64u, fail, timestamp } from '@ankh-protocol/ankh/codec';
import { derivationKey, deriveSecret, keySeeds, nostrKeyPair } from '@ankh-protocol/ankh/derive';
import { decryptRecord } from '@ankh-protocol/ankh/encrypted';
import { keyRecordIsValid } from '@ankh-protocol/ankh/keys';
import { ENCRYPTION_KEY_KIND, SIGNING_KEY_DEFINITION } from '@ankh-protocol/ankh/kinds';
import { readDefinitions } from '@ankh-protocol/ankh/publish';
import {
  allowOf,
  createKeyRecord,
  createRecord,
  issuedKey,
  limitedSigner,
  revocationOf,
  sinceOf,
  untilOf,
  type AnkhRecord,
} from '@ankh-protocol/ankh/record';
import { formatSecret, newSeed, parseSecret } from '@ankh-protocol/ankh/seed';
import { AnkhSigner } from '@ankh-protocol/ankh/signer';
import { validateRecord } from '@ankh-protocol/ankh/validate';

/** An account, as whatever keeps them tells of it. Nothing in it is secret. */
export interface AnkhAccount {
  identity: string;
  /** Whether its whole secret is there, or only a signing key. */
  whole: boolean;
  /** The record of its signing key. */
  key_record: AnkhRecord;
  /** The key was revoked, or ended, from elsewhere, which isn't to be undone. */
  ended: boolean;
  /** The pubkey of its Nostr key, if its secret is there. */
  nostr: string | null;
  active: boolean;
}

export interface AnkhStatus {
  locked: boolean;
  active: string | null;
  accounts: AnkhAccount[];
}

/** What keeps the accounts: nostrd, or this. It throws an AnkhError. */
export interface AnkhBackend {
  call(method: string, params: unknown[]): Promise<unknown>;
}

/** Where the accounts' text is kept. */
export interface AnkhStorage {
  /** Null if there are none. Throws if they can't be read, and then nothing is written. */
  load(): Promise<string | null>;
  save(text: string): Promise<void>;
}

const DAY_MS = 24 * 60 * 60_000;
/** How long a signing key signs for, unless it's renewed. nostrd's are the same. */
const KEY_LIFE_MS = 90 * DAY_MS;
/** How long before its end a key is renewed. */
const RENEW_MS = 30 * DAY_MS;
/** How many of an identity's encryption keys are looked through. */
const ENCRYPTION_KEYS = 32;

interface Kept {
  identity: string;
  keyRecord: AnkhRecord;
  ended: boolean;
  /** `ankh-key:…`, with its encryption keys if they came with it. */
  key: string;
  /** `ankh-secret:…`, if the whole account is here. */
  secret: string | null;
}

interface File {
  version: 1;
  active: string | null;
  accounts: Kept[];
}

interface Event {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

/** Whether a key can sign no more. */
export function isOver(keyRecord: AnkhRecord): boolean {
  return revocationOf(keyRecord) !== undefined || (untilOf(keyRecord) ?? '9') < timestamp(Date.now());
}

function text(value: unknown, name: string): string {
  return typeof value === 'string' ? value : fail('invalid', `${name} must be a string`);
}

const rootOf = (seed: Uint8Array) => signer('slh128s', keySeeds.root(seed));

/** A new signing key for an identity, issued by its root. */
function issue(seed: Uint8Array): Kept {
  const signing = createSigningKey();
  const keyRecord = createKeyRecord({
    root: rootOf(seed),
    key: signer('falcon512', signing).key,
    updated: timestamp(Date.now()),
    until: timestamp(Date.now() + KEY_LIFE_MS),
  });
  return {
    identity: keyRecord.author,
    keyRecord,
    ended: false,
    key: formatAnkhKey({ name: keyRecord.slot!, signing }),
    secret: formatSecret(seed),
  };
}

/** An account by an `ankh-key:`, its key record, and those of its encryption keys: any without one isn't the identity's. */
function withKey(typed: string, record: unknown, encryptionRecords: unknown): Kept {
  const key = parseAnkhKey(typed);
  const { identity, keyRecord, encryption } = openAnkhKey(key, [record]);
  if (isOver(keyRecord)) return fail('unavailable', 'the key was revoked, or has ended');
  const known = (Array.isArray(encryptionRecords) ? (encryptionRecords as AnkhRecord[]) : [])
    .filter((e) => e?.author === identity && e.kind === ENCRYPTION_KEY_KIND && validateRecord(e).valid)
    .map((e) => e.slot);
  return {
    identity,
    keyRecord,
    ended: false,
    key: formatAnkhKey({ ...key, encryption: encryption.filter((k) => known.includes(k.name)).map((k) => k.seed) }),
    secret: null,
  };
}

/** The user said yes before this was asked, so this signer asks nobody. */
const CLIENT = 'din';

export class LocalBackend implements AnkhBackend {
  private readonly storage: AnkhStorage;
  private file: File | null = null;
  /** One change at a time, as each is a file written. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(storage: AnkhStorage) {
    this.storage = storage;
  }

  private async open(): Promise<File> {
    if (!this.file) {
      const stored = await this.storage.load();
      const file = stored === null ? { version: 1, active: null, accounts: [] } : (JSON.parse(stored) as File);
      if (file.version !== 1 || !Array.isArray(file.accounts)) return fail('unavailable', 'the accounts were saved by a later Din');
      this.file = file as File;
    }
    return this.file;
  }

  /** Saves a change before it counts, so what's here is always what's kept. */
  private async save(next: File): Promise<void> {
    await this.storage.save(JSON.stringify(next));
    this.file = next;
  }

  private async put(account: Kept): Promise<void> {
    const file = await this.open();
    await this.save({ ...file, accounts: file.accounts.map((a) => (a.identity === account.identity ? account : a)) });
  }

  private view(file: File, account: Kept): AnkhAccount {
    return {
      identity: account.identity,
      whole: account.secret !== null,
      key_record: account.keyRecord,
      ended: account.ended,
      nostr: account.secret === null ? null : nostrKeyPair(derivationKey(parseSecret(account.secret))).publicKey,
      active: file.active === account.identity,
    };
  }

  /** What there is to sign in with again, for moving the accounts into nostrd. */
  async credentials(): Promise<{ active: string | null; accounts: { identity: string; credential: string }[] }> {
    const { active, accounts } = await this.open();
    return { active, accounts: accounts.map((a) => ({ identity: a.identity, credential: a.secret ?? a.key })) };
  }

  call(method: string, params: unknown[]): Promise<unknown> {
    const run = this.queue.then(() => this.run(method, params));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(method: string, params: unknown[]): Promise<unknown> {
    const file = await this.open();
    const find = (identity: unknown): Kept =>
      file.accounts.find((a) => a.identity === text(identity, 'identity')) ?? fail('not-found', 'no such account');

    switch (method) {
      case 'ankh_status':
        return { locked: false, active: file.active, accounts: file.accounts.map((a) => this.view(file, a)) } satisfies AnkhStatus;
      case 'ankh_generate_account':
        return this.add(issue(newSeed()));
      case 'ankh_import_account': {
        const typed = text(params[0], 'secret');
        if (typed.trimStart().startsWith('ankh-key:')) return this.add(withKey(typed, params[1], params[2]));
        const seed = parseSecret(typed);
        const { identity } = rootOf(seed);
        if (file.accounts.some((a) => a.identity === identity && a.secret !== null && !a.ended)) return fail('exists', 'the account is here already');
        return this.add(issue(seed));
      }
      case 'ankh_set_active': {
        await this.save({ ...file, active: params[0] === null ? null : find(params[0]).identity });
        return true;
      }
      case 'ankh_sign_event':
        return this.nostr(find(params[1]), (key) => {
          const { kind, created_at, tags, content } = (params[0] ?? {}) as Event;
          const { id, pubkey, sig } = finalizeEvent({ kind, created_at, tags: tags.map((t) => [...t]), content }, key);
          return { id, pubkey, kind, created_at, tags, content, sig };
        });
      case 'ankh_nip04_encrypt':
      case 'ankh_nip04_decrypt':
      case 'ankh_nip44_encrypt':
      case 'ankh_nip44_decrypt': {
        const [peer, given] = [text(params[0], 'pubkey'), text(params[1], 'text')];
        return this.nostr(find(params[2]), (key) => {
          if (method === 'ankh_nip04_encrypt') return nip04.encrypt(key, peer, given);
          if (method === 'ankh_nip04_decrypt') return nip04.decrypt(key, peer, given);
          const conversation = nip44.getConversationKey(key, peer);
          return method === 'ankh_nip44_encrypt' ? nip44.encrypt(given, conversation) : nip44.decrypt(given, conversation);
        });
      }
    }

    const account = find(params[0]);
    switch (method) {
      case 'ankh_sign': {
        const grants = new Map([[CLIENT, new Map([[account.identity, { permissions: [] }]])]]);
        const held = { identity: account.identity, signer: signerOf(account), keyRecords: [account.keyRecord] };
        const answer = await new AnkhSigner([held], { connect: async () => undefined, allow: async () => true }, Date.now, grants).answer(
          { name: CLIENT },
          { method: 'sign', params: { identity: account.identity, record: params[1], definition: params[2] } },
        );
        if ('error' in answer) throw new AnkhError(answer.error.code, answer.error.message ?? 'it can’t be signed');
        return answer.result;
      }
      case 'ankh_decrypt': {
        if (!Array.isArray(params[2])) return fail('invalid', 'definitions must be an array');
        const definitions = readDefinitions(params[2]);
        return decryptRecord(params[1] as AnkhRecord, (kind) => definitions.get(kind), account.identity, (name) => openerOf(account, name));
      }
      case 'ankh_derive': {
        const namespace = text(params[1], 'namespace');
        if (!namespace || namespace.includes('\0')) return fail('invalid', 'namespace must not be empty, or have a NUL');
        return b64u.encode(deriveSecret(derivationKey(seedOf(account)), namespace, text(params[2], 'info')));
      }
      case 'ankh_take_key_record':
        return this.take(account, params[1], true);
      case 'ankh_renew_key': {
        if (account.ended) return fail('unavailable', 'the key was ended elsewhere');
        const { keyRecord } = account;
        if (Date.parse(untilOf(keyRecord) ?? '9999-01-01') > Date.now() + RENEW_MS) return this.view(file, account);
        // Later than the one before, whatever the clock of what made that.
        const updated = timestamp(Math.max(Date.now(), Date.parse(keyRecord.updated ?? keyRecord.published) + 1));
        const renewed = createKeyRecord({
          root: rootOf(seedOf(account)),
          key: issuedKey(keyRecord),
          allow: allowOf(keyRecord),
          published: keyRecord.published,
          updated,
          until: timestamp(Date.now() + KEY_LIFE_MS),
          revoked: revocationOf(keyRecord),
          since: sinceOf(keyRecord),
        });
        return this.take(account, renewed, false);
      }
      case 'ankh_encryption_key_record': {
        const seed = seedOf(account);
        const { key } = kemKeyPair(keySeeds.encryption(seed, 0));
        const at = timestamp(Date.now());
        return createRecord({
          author: account.identity,
          signer: rootOf(seed),
          kind: ENCRYPTION_KEY_KIND,
          slot: keySlot(account.identity, key),
          published: at,
          updated: at,
          body: { publicKey: key },
        });
      }
      case 'ankh_export_account':
        return formatSecret(seedOf(account));
      case 'ankh_remove_account':
        await this.save({
          ...file,
          active: file.active === account.identity ? null : file.active,
          accounts: file.accounts.filter((a) => a !== account),
        });
        return true;
      default:
        return fail('unsupported', `no method ${method}`);
    }
  }

  /** Keeps an account, unless what's here already can do as much. */
  private async add(account: Kept): Promise<AnkhAccount> {
    const file = await this.open();
    const before = file.accounts.find((a) => a.identity === account.identity);
    if (before && !before.ended && (before.secret !== null || account.secret === null)) return fail('exists', 'the account is here already');
    const accounts = [...file.accounts.filter((a) => a !== before), account];
    const next: File = { ...file, accounts, active: accounts.length === 1 ? account.identity : file.active };
    await this.save(next);
    return this.view(next, account);
  }

  /** Keeps a version of an account's key record, if it's current rather than the one here, or has work that the one here lacks. */
  private async take(account: Kept, given: unknown, fromElsewhere: boolean): Promise<AnkhAccount> {
    const { keyRecord: before } = account;
    if (!keyRecordIsValid(given) || given.author !== account.identity || given.slot !== before.slot) {
      return fail('invalid', 'not a record of this account’s key');
    }
    const same = given.id === before.id;
    if (same || isAhead(given, before, SIGNING_KEY_DEFINITION)) {
      account = { ...account, keyRecord: given, ended: account.ended || (fromElsewhere && !same && isOver(given)) };
      await this.put(account);
    }
    return this.view(await this.open(), account);
  }

  private async nostr<T>(account: Kept, act: (key: Uint8Array) => T | Promise<T>): Promise<T> {
    const { secretKey } = nostrKeyPair(derivationKey(seedOf(account)));
    try {
      return await act(secretKey);
    } catch {
      return fail('invalid', 'that can’t be done with what was given');
    }
  }
}

function seedOf(account: Kept): Uint8Array {
  return account.secret === null
    ? fail('unsupported', 'only a signing key of this account is here, not its secret')
    : parseSecret(account.secret);
}

function signerOf(account: Kept): Signer {
  const key: AnkhKey = parseAnkhKey(account.key);
  const own = signer('falcon512', key.signing);
  // A key's limits are part of its name, which is in what it signs.
  const allow = allowOf(account.keyRecord);
  return allow ? limitedSigner(own, allow) : own;
}

/** The decapsulation key with this name, of a whole account's or that came with a key. */
function openerOf(account: Kept, name: string): Uint8Array | undefined {
  const pairs = function* () {
    if (account.secret === null) {
      for (const seed of parseAnkhKey(account.key).encryption) yield kemKeyPair(seed);
    } else {
      const seed = parseSecret(account.secret);
      for (let n = 0; n < ENCRYPTION_KEYS; n++) yield kemKeyPair(keySeeds.encryption(seed, n));
    }
  };
  for (const { key, secretKey } of pairs()) if (keySlot(account.identity, key) === name) return secretKey;
  return undefined;
}

/** A new account's secret. It isn't kept until it's signed in with. */
export const newSecret = (): string => formatSecret(newSeed());

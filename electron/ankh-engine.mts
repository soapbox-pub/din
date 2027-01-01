// What Din does with Ankh accounts beyond keeping them: finding whose a key
// is, telling relays of a new account or a new key, renewing keys before they
// end, signing, publishing, and looking up profiles. nostrd has no network, so
// it's the same whether nostrd keeps the accounts or electron/ankh-local.mts.
//
// It runs in electron/ankh-worker.mts, as checking signatures and doing the
// work that relays ask would hold up Din's main process.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { isRelayUrl } from '@ankh-protocol/ankh/address';
import { signer } from '@ankh-protocol/ankh/algs';
import { parseAnkhKey } from '@ankh-protocol/ankh/ankh-key';
import { currentOf } from '@ankh-protocol/ankh/backend';
import { RelayClient, RelayError, workFor } from '@ankh-protocol/ankh/client';
import { AnkhError, fail, timestamp } from '@ankh-protocol/ankh/codec';
import { keySeeds } from '@ankh-protocol/ankh/derive';
import { isForFilesAlone } from '@ankh-protocol/ankh/info';
import { keyRecordIsValid } from '@ankh-protocol/ankh/keys';
import {
  ENCRYPTION_KEY_KIND,
  HOMES_KIND,
  PROFILE_KIND,
  SIGNING_KEY_DEFINITION,
  SIGNING_KEY_KIND,
  standardKinds,
} from '@ankh-protocol/ankh/kinds';
import type { AnkhRecord, Body } from '@ankh-protocol/ankh/record';
import { parseSecret } from '@ankh-protocol/ankh/seed';
import { validateRecord } from '@ankh-protocol/ankh/validate';
import { withWork, type Bits } from '@ankh-protocol/ankh/work';
import { isOver, type AnkhAccount, type AnkhBackend, type AnkhStatus } from './ankh-local.mts';

/** The relays Din reads Ankh from and publishes to, besides an account's homes. */
export const ANKH_RELAYS: readonly string[] = ['https://relay.ditto.pub/'];

/** How long a relay has to answer. */
const PATIENCE_MS = 10_000;
/** The most work done for a relay, in bits: a few seconds of it. */
const MAX_WORK: Bits = { hashwx: 20 };
const MOST_RECORDS = 200;
/** An account's homes are at most this many of those it names. */
const MOST_HOMES = 8;

/** Who someone is, as far as Din shows it. */
export interface AnkhProfile {
  name?: string;
  about?: string;
  picture?: { url: string; type: string; cid: string; size: number };
}

/** What to publish: its author, times and signature are added. */
export interface AnkhDraft {
  kind: string;
  slot?: string;
  /** When its first version was, if this is a later one. */
  published?: string;
  body: Body;
}

const now = (): string => timestamp(Date.now());
const unique = (urls: readonly string[]): string[] => [...new Set(urls)];
/** One on this machine or at a `.onion` address may be `http`, which isn't for everyone. */
const isRelayForAll = (x: unknown): x is string => isRelayUrl(x) && x.startsWith('https:');

function profileOf(record: AnkhRecord): AnkhProfile {
  const { name, content, avatar } = record.body as { name?: string; content?: string; avatar?: AnkhProfile['picture'] };
  return {
    ...(name ? { name } : {}),
    ...(content ? { about: content } : {}),
    ...(avatar ? { picture: { url: avatar.url, type: avatar.type, cid: avatar.cid, size: avatar.size } } : {}),
  };
}

export class AnkhEngine {
  private readonly backend: AnkhBackend;
  private readonly fetch: typeof fetch;
  private readonly relays: readonly string[];
  private readonly clients = new Map<string, RelayClient>();
  private readonly refreshing = new Map<string, Promise<AnkhAccount>>();

  constructor(backend: AnkhBackend, fetchWith: typeof fetch, relays: readonly string[] = ANKH_RELAYS) {
    this.backend = backend;
    this.fetch = fetchWith;
    this.relays = relays;
  }

  // -------------------------------------------------------------------------
  // Accounts

  private async account(identity: string): Promise<AnkhAccount> {
    const { accounts } = (await this.backend.call('ankh_status', [])) as AnkhStatus;
    return accounts.find((a) => a.identity === identity) ?? fail('not-found', 'no such account');
  }

  /**
   * Keeps an account, by its `ankh-secret:` or an `ankh-key:`, or gives the one
   * that's here already, if that can do as much. Relays don't
   * have its new signing key until `refresh`. No error has any of what was
   * typed in its message.
   */
  async add(credential: string): Promise<AnkhAccount> {
    if (!credential.trimStart().startsWith('ankh-key:')) {
      let seed: Uint8Array;
      try {
        seed = parseSecret(credential);
      } catch {
        return fail('bad-secret', 'not an account’s secret');
      }
      return this.keep([credential], () => signer('slh128s', keySeeds.root(seed)).identity);
    }
    let key: ReturnType<typeof parseAnkhKey>;
    try {
      key = parseAnkhKey(credential);
    } catch {
      return fail('bad-key', 'not a signing key');
    }
    const relays = unique([...key.relays.filter(isRelayForAll), ...this.relays]);
    const found = await this.everywhere(relays, { kind: SIGNING_KEY_KIND, slot: key.name });
    const versions = found.filter((e) => e?.slot === key.name && keyRecordIsValid(e));
    const keyRecord = currentOf(versions, SIGNING_KEY_DEFINITION);
    if (!keyRecord) return fail('key-unknown', 'no relay has the record of this key');
    if (isOver(keyRecord)) return fail('key-over', 'this key was revoked, or has ended');
    let encryption: AnkhRecord[] = [];
    if (key.encryption.length > 0) {
      const homes = (await this.relaysOf(keyRecord.author)).records;
      encryption = (await this.everywhere(unique([...relays, ...homes]), { kind: ENCRYPTION_KEY_KIND, author: keyRecord.author })).filter((e) =>
        this.isEncryptionKey(e, keyRecord.author),
      );
    }
    return this.keep([credential, keyRecord, encryption], () => keyRecord.author);
  }

  private async keep(params: unknown[], identity: () => string): Promise<AnkhAccount> {
    try {
      return (await this.backend.call('ankh_import_account', params)) as AnkhAccount;
    } catch (error) {
      if (error instanceof AnkhError && error.code === 'exists') return this.account(identity());
      // The record that a relay gave isn't of the key that was typed.
      if (error instanceof AnkhError && error.code === 'invalid') return fail('bad-key', 'not a signing key');
      throw error;
    }
  }

  /**
   * Looks up an account's key at its homes: brings it where it's missing,
   * renews it before it ends, and takes in what was said of it elsewhere, such
   * as that it's revoked. With `fresh`, for an account that was just made, it
   * publishes where its homes are too. Throws if no relay has the key after.
   */
  refresh(identity: string, { fresh = false } = {}): Promise<AnkhAccount> {
    const running = this.refreshing.get(identity);
    if (running && !fresh) return running;
    const run = this.look(identity, fresh).finally(() => {
      if (this.refreshing.get(identity) === run) this.refreshing.delete(identity);
    });
    this.refreshing.set(identity, run);
    return run;
  }

  private async look(identity: string, fresh: boolean): Promise<AnkhAccount> {
    let account = await this.account(identity);
    const { records: relays, files } = fresh ? { records: [...this.relays], files: [] } : await this.relaysOf(identity);
    const where = { kind: SIGNING_KEY_KIND, author: identity, slot: account.key_record.slot! };
    const answers = await Promise.allSettled(relays.map((url) => this.ask(url, where, 1)));
    if (answers.every((a) => a.status === 'rejected')) throw (answers[0] as PromiseRejectedResult).reason;

    const versions = answers
      .flatMap((a) => (a.status === 'fulfilled' ? a.value : []))
      .filter((e) => e?.author === identity && e.slot === where.slot && keyRecordIsValid(e));
    const current = currentOf([account.key_record, ...versions], SIGNING_KEY_DEFINITION)!;
    const take = async (record: AnkhRecord) => (account = (await this.backend.call('ankh_take_key_record', [identity, record])) as AnkhAccount);
    if (current.id !== account.key_record.id) await take(current);
    if (account.whole && !account.ended) account = (await this.backend.call('ankh_renew_key', [identity])) as AnkhAccount;

    const has = (url: string) => {
      const answer = answers[relays.indexOf(url)];
      return answer?.status === 'fulfilled' && answer.value.some((e) => e?.id === account.key_record.id);
    };
    const lacking = relays.filter((url) => !has(url));
    if (lacking.length > 0) {
      const keyRecord = await this.worked(account.key_record, lacking);
      if (JSON.stringify(keyRecord.work) !== JSON.stringify(account.key_record.work)) await take(keyRecord);
      const delivered = this.deliver(keyRecord, lacking, keyRecord);
      // One that has it already is enough; otherwise it's the point of this.
      if (lacking.length === relays.length) await delivered;
      else await delivered.catch(() => {});
      // They hold what it publishes, so they need its key too.
      for (const url of files) void this.deliverTo(url, keyRecord, keyRecord).catch(() => {});
    }
    if (fresh) {
      const homes = { kind: HOMES_KIND, author: identity, slot: '' };
      const named = await this.everywhere(relays, homes);
      if (named.length === 0) await this.publish(identity, { kind: HOMES_KIND, slot: '', body: { relays: this.relays.slice(0, 3) } }, relays);
    }
    if (account.whole && !account.ended) {
      const encryption = this.ensureEncryptionKey(account, relays);
      if (fresh) await encryption;
      else await encryption.catch(() => {});
    }
    return account;
  }

  /** Publishes the identity's first encryption key, if every relay says it has none: another would take its place. */
  private async ensureEncryptionKey({ identity, key_record }: AnkhAccount, relays: readonly string[]): Promise<void> {
    const answers = await Promise.all(relays.map((url) => this.ask(url, { kind: ENCRYPTION_KEY_KIND, author: identity })));
    if (answers.some((records) => records.some((e) => this.isEncryptionKey(e, identity)))) return;
    const record = (await this.backend.call('ankh_encryption_key_record', [identity])) as AnkhRecord;
    await this.deliver(await this.worked(record, relays), relays, key_record);
  }

  private isEncryptionKey(e: AnkhRecord, identity: string): boolean {
    return e?.author === identity && e.kind === ENCRYPTION_KEY_KIND && validateRecord(e).valid;
  }

  // -------------------------------------------------------------------------
  // Signing and publishing

  /** An account whose key can sign: one that ended for want of use is renewed first. */
  async ready(identity: string): Promise<AnkhAccount> {
    let account = await this.account(identity);
    if (!account.ended && isOver(account.key_record)) account = await this.refresh(identity).catch(() => account);
    return account.ended || isOver(account.key_record) ? fail('key-over', 'the key of this account was revoked, or has ended') : account;
  }

  async publish(identity: string, draft: AnkhDraft, relays?: readonly string[]): Promise<AnkhRecord> {
    const account = await this.ready(identity);
    const to = relays ?? (await this.relaysOf(identity)).records;
    const at = now();
    const signed = (await this.backend.call('ankh_sign', [
      identity,
      { kind: draft.kind, published: draft.published ?? at, ...(draft.slot === undefined ? {} : { slot: draft.slot, updated: at }), body: draft.body },
      standardKinds(draft.kind) ?? fail('unsupported', 'a kind that Din doesn’t know'),
    ])) as AnkhRecord;
    const record = await this.worked(signed, to);
    await this.deliver(record, to, account.key_record);
    return record;
  }

  /**
   * Publishes who an account is. What's left out stays as it was, as does all
   * else that its profile has; empty, it's removed. Throws if no relay answers
   * what there is now, as it would be lost.
   */
  async setProfile(identity: string, { name, about }: { name?: string; about?: string }): Promise<AnkhProfile> {
    const before = await this.profileRecord(identity);
    const body: Body = { ...before?.body };
    const set = (field: string, value: string) => {
      if (value) body[field] = value;
      else delete body[field];
    };
    if (name !== undefined) set('name', name.trim());
    if (about !== undefined && about.trim() !== (body.content ?? '')) {
      set('content', about.trim());
      // These are of the text that was there, by where in it they are.
      for (const field of ['facets', 'mentions', 'topics', 'emojis']) delete body[field];
    }
    const record = await this.publish(identity, { kind: PROFILE_KIND, slot: '', ...(before ? { published: before.published } : {}), body });
    return profileOf(record);
  }

  /** What someone says of themselves, or null if they say nothing. Throws if no relay answers. */
  async profile(identity: string): Promise<AnkhProfile | null> {
    const record = await this.profileRecord(identity);
    return record && profileOf(record);
  }

  private async profileRecord(identity: string): Promise<AnkhRecord | null> {
    const found = (await this.everywhere(this.relays, { kind: PROFILE_KIND, author: identity, slot: '' })).filter((e) => e?.author === identity);
    const keys = await this.everywhere(this.relays, { kind: SIGNING_KEY_KIND, author: identity });
    return (
      currentOf(
        found.filter((e) => e.kind === PROFILE_KIND && validateRecord(e, keys).valid),
        standardKinds(PROFILE_KIND),
      ) ?? null
    );
  }

  // -------------------------------------------------------------------------
  // Relays

  private client(url: string): RelayClient {
    let client = this.clients.get(url);
    if (!client) {
      client = new RelayClient(url, (input, init) => this.fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(PATIENCE_MS) }));
      this.clients.set(url, client);
    }
    return client;
  }

  private async ask(url: string, where: Record<string, string>, limit = MOST_RECORDS): Promise<AnkhRecord[]> {
    return this.client(url).query({ where, limit }, { signal: AbortSignal.timeout(PATIENCE_MS) });
  }

  /** What every relay that answers has, unchecked. Throws if none does. */
  private async everywhere(relays: readonly string[], where: Record<string, string>): Promise<AnkhRecord[]> {
    const answers = await Promise.allSettled(relays.map((url) => this.ask(url, where)));
    const failed = answers.find((a) => a.status === 'rejected');
    if (failed && answers.every((a) => a.status === 'rejected')) throw failed.reason;
    return answers.flatMap((a) => (a.status === 'fulfilled' ? a.value : []));
  }

  /** Where an account's records go: its homes, and the relays Din uses. A home for files alone takes only its keys. */
  private async relaysOf(identity: string): Promise<{ records: string[]; files: string[] }> {
    const found = await this.everywhere(this.relays, { kind: HOMES_KIND, author: identity, slot: '' }).catch(() => []);
    const mine = found.filter((e) => e?.author === identity && e.kind === HOMES_KIND);
    const keys = mine.length > 0 ? await this.everywhere(this.relays, { kind: SIGNING_KEY_KIND, author: identity }).catch(() => []) : [];
    const named = currentOf(
      mine.filter((e) => validateRecord(e, keys).valid),
      standardKinds(HOMES_KIND),
    )?.body.relays;
    const homes = Array.isArray(named) ? named.filter(isRelayForAll).slice(0, MOST_HOMES) : [];
    const infos = await Promise.all(homes.map((url) => this.client(url).info({ signal: AbortSignal.timeout(PATIENCE_MS) }).catch(() => undefined)));
    const files = homes.filter((_, i) => infos[i] !== undefined && isForFilesAlone(infos[i]));
    return { records: unique([...homes, ...this.relays]).filter((url) => !files.includes(url)), files };
  }

  /** A record with the work that these relays ask. */
  private async worked(record: AnkhRecord, relays: readonly string[]): Promise<AnkhRecord> {
    return withWork(record, await workFor(record, relays.map((url) => this.client(url)), standardKinds, { most: MAX_WORK }));
  }

  /** Publishes a record to one relay, bringing what it turns out to want: the key's record, or more work. */
  private async deliverTo(url: string, record: AnkhRecord, keyRecord: AnkhRecord): Promise<void> {
    for (let tries = 0; ; tries++) {
      try {
        await this.client(url).publish(record, standardKinds, { signal: AbortSignal.timeout(PATIENCE_MS) });
        return;
      } catch (error) {
        if (!(error instanceof RelayError) || tries === 3) throw error;
        const bits = error.work(MAX_WORK);
        const lacksKey = error.code === 'key-missing' || (error.code === 'key-expired' && !isOver(keyRecord));
        if (lacksKey && record.id !== keyRecord.id) await this.deliverTo(url, keyRecord, keyRecord);
        else if (bits) record = withWork(record, bits);
        else throw error;
      }
    }
  }

  /** Publishes to every relay named, and resolves once the first has it, or fails as the first did. */
  private async deliver(record: AnkhRecord, relays: readonly string[], keyRecord: AnkhRecord): Promise<void> {
    try {
      await Promise.any(unique(relays).map((url) => this.deliverTo(url, record, keyRecord)));
    } catch (error) {
      throw error instanceof AggregateError ? error.errors[0] : error;
    }
  }
}

/**
 * The signer that sites reach as `window.ankh.signer` (Ankh's spec 14).
 *
 * The keys are elsewhere (src/lib/ankh.ts): this reads each request, goes by
 * what the site holds and its rules, asks the user when it has to, and only
 * then has whatever keeps the account sign or decrypt. Reading `connect` and
 * `sign` is the reference implementation's. `issue` and `revoke` are
 * optional, and Din has neither.
 *
 * It loads Ankh's library, so it's imported when a site first asks.
 */
import type { NostrEvent, NostrSigner } from '@nostrify/nostrify';
import { verifyEvent } from 'nostr-tools';
import { AnkhError, byteLength, fail, isObject } from '@ankh-protocol/ankh/codec';
import { deriveSecret } from '@ankh-protocol/ankh/derive';
import { AUTH_KIND, canDelete, valueAt, type Definition } from '@ankh-protocol/ankh/kinds';
import { readDefinitions } from '@ankh-protocol/ankh/publish';
import { allowOf, issuedKey, type AnkhRecord } from '@ankh-protocol/ankh/record';
import { AnkhSigner, type Held, type Question } from '@ankh-protocol/ankh/signer';

import { AnkhCallError, type AnkhAccount, type ankh } from '@/lib/ankh';
import { APP_DATA_KIND, MAX_CLOCK_SKEW_SECONDS, isAppDataDTag } from '@/lib/appData';
import { NostrdCode, NostrdError } from '@/lib/nostrd';
import type { ReplacementJudgement } from '@/lib/replaceableGuard';
import { readEventScope } from '@/lib/signerScopes';

import { decryptGuard, signGuard, VANISH_KIND } from './guards';
import { getNostrAccount, nostrPubkeyOf } from './nostrKey';
import {
  NOSTR_METHODS,
  type AnkhAnswer,
  type AnkhDecision,
  type AnkhQuestion,
  type AskedPermission,
  type ConnectAnswer,
  type ConnectQuestion,
  type KindFacts,
  type NostrTemplate,
} from './protocol';
import {
  connectSite,
  disconnectSite,
  heldBy,
  identitiesHeldBy,
  isAnkhSiteBlocked,
  ruleForDecrypting,
  ruleForDeriving,
  ruleForNostr,
  ruleForNostrEvent,
  ruleForSigning,
  touchSite,
  type Rule,
} from './sites';

/** How many of the permissions asked for count (spec 14 §4). */
const MAX_PERMISSIONS = 100;
/** The most bytes of definitions in a request (spec 14 §2.3). */
const MAX_DEFINITIONS_BYTES = 65_536;

/** What a site may be told went wrong (spec 14 §2.2). The rest is the user's own business. */
const CODES = ['invalid', 'key-changed', 'not-found', 'not-allowed', 'unsupported', 'unavailable'];

/** What keeps the accounts, and has what it's asked signed. It asks nobody. */
export type Accounts = Pick<typeof ankh, 'state' | 'ready' | 'sign' | 'decrypt' | 'derive' | 'signEvent' | 'encrypt' | 'decryptText'>;

/** The user, and whatever asks them. */
export interface Asker {
  connect(question: ConnectQuestion): Promise<ConnectAnswer>;
  /** `settled` says whether the rules have the answer by now, as the user may have given it to another question meanwhile. */
  ask(identity: string, question: AnkhQuestion, settled: () => boolean | undefined): Promise<AnkhDecision>;
}

export interface SignerHost {
  accounts: Accounts;
  asker: Asker;
  /** What signs as one of the user's Nostr accounts, if it's here. It asks nobody. */
  nostrSigner(pubkey: string): NostrSigner | undefined;
  /** What an event of the account's would wipe out of the one it replaces. */
  checkReplacement(pubkey: string, event: NostrTemplate): Promise<ReplacementJudgement | null>;
  remember(event: NostrEvent): void;
}

/** An error that says which key is the right one (spec 14 §2.2). */
class KeyChanged extends AnkhError {
  readonly key: string;
  constructor(key: string) {
    super('key-changed', 'another key signs now');
    this.key = key;
  }
}

const notFound = () => fail('not-found', 'the site doesn’t hold this identity');
const declined = () => fail('not-allowed', 'the user declined');

/** Answers one request of a site's. `origin` is as the browser gives it, never as the page does. */
export async function answerSite(origin: string, request: unknown, host: SignerHost): Promise<AnkhAnswer> {
  try {
    if (!isObject(request) || typeof request.method !== 'string' || !isObject(request.params)) {
      return fail('invalid', 'a request has a method, a string, and params, an object');
    }
    return await run(origin, request.method, request.params, host);
  } catch (e) {
    if (e instanceof KeyChanged) return { error: { code: e.code, message: e.message, key: e.key } };
    if ((e instanceof AnkhError || e instanceof AnkhCallError) && CODES.includes(e.code)) return { error: { code: e.code, message: e.message } };
    return { error: { code: 'unavailable', message: 'the signer can’t do this now' } };
  }
}

async function run(origin: string, method: string, params: Record<string, unknown>, host: SignerHost): Promise<AnkhAnswer> {
  if (method === 'connect') return connect(origin, params, host);
  const isNostr = (NOSTR_METHODS as readonly string[]).includes(method);
  if (!isNostr && !['disconnect', 'sign', 'decrypt', 'derive'].includes(method)) return fail('unsupported', `no method ${method}`);
  const { identity } = params;
  if (typeof identity !== 'string') return fail('invalid', 'identity must be a string');
  if (!heldBy(origin, identity)) return notFound();
  if (method === 'disconnect') {
    disconnectSite(origin, identity);
    return { result: true };
  }

  const { accounts, locked, problem } = await host.accounts.state();
  // The site keeps an identity that only can't be used at the moment.
  if (locked || problem === 'signer-down') return fail('unavailable', 'the signer is locked, or not running');
  const account = accounts.find((a) => a.identity === identity);
  if (!account) return notFound();
  const site = new Site(origin, account, host);
  switch (method) {
    case 'sign':
      return site.sign(params);
    case 'decrypt':
      return { result: await site.decrypt(params) };
    case 'derive':
      return { result: await site.derive(params) };
    default:
      return { result: await site.nostr(method, params) };
  }
}

/** An account as the reference signer has one. The key itself isn't here, so that signer signs nothing. */
const heldAs = ({ identity, key_record }: AnkhAccount): Held => ({
  identity,
  signer: { key: issuedKey(key_record), allow: allowOf(key_record), sign: () => fail('unavailable', 'the key isn’t here') },
  keyRecords: [key_record],
});

async function ready(host: SignerHost, identity: string): Promise<AnkhAccount> {
  return host.accounts.ready(identity).catch(() => fail('unavailable', 'the key of this account was revoked, or has ended'));
}

// ---------------------------------------------------------------------------
// Connecting

const factsOf = (kind: string, d: Definition): KindFacts => ({
  kind,
  name: d.name,
  deletes: canDelete(d),
  encrypts: Object.values(d.body.fields).some((t) => t.type === 'encrypted'),
});

/** The `nostr-` permissions among those asked for that count (spec 14 §4). */
function nostrPermission(p: unknown): Rule | undefined {
  if (!isObject(p) || typeof p.method !== 'string' || !(NOSTR_METHODS as readonly string[]).includes(p.method)) return undefined;
  if (p.method !== 'nostr-sign') return { method: p.method };
  const { kind } = p;
  return Number.isInteger(kind) && (kind as number) >= 0 && (kind as number) <= 65535 && kind !== VANISH_KIND
    ? { method: 'nostr-sign', kind: kind as number }
    : undefined;
}

async function connect(origin: string, params: Record<string, unknown>, host: SignerHost): Promise<AnkhAnswer> {
  if (isAnkhSiteBlocked(origin)) return fail('not-allowed', 'the user blocked this site');
  // The user may add an account while they're asked, so the signer looks at this list only afterwards.
  const identities: Held[] = [];
  let picked: AnkhAccount | undefined;
  let allowed: Rule[] = [];

  const signer = new AnkhSigner(identities, {
    allow: async () => false,
    connect: async ({ claims, permissions }) => {
      // Those the signer read came with their definitions, which it has checked.
      const definitions = readDefinitions((params.definitions as unknown[] | undefined) ?? []);
      const asked: AskedPermission[] = permissions.map((p) => {
        const d = p.kind === undefined ? undefined : definitions.get(p.kind);
        return d ? { rule: { ...p, name: d.name }, kind: factsOf(p.kind!, d) } : { rule: p };
      });
      for (const p of ((params.permissions as unknown[] | undefined) ?? []).slice(0, MAX_PERMISSIONS)) {
        const rule = nostrPermission(p);
        if (rule && !asked.some(({ rule: r }) => r.method === rule.method && r.kind === rule.kind)) asked.push({ rule });
      }
      const answer = await host.asker.connect({
        permissions: asked,
        claimed: claims.name as string | undefined,
        held: identitiesHeldBy(origin),
      });
      if (typeof answer === 'string') return undefined;
      const account = await ready(host, answer.identity);
      picked = account;
      allowed = answer.allowed.filter((rule) => canAllow(account, rule));
      identities.push(heldAs(account));
      return { identity: account.identity, permissions: [] };
    },
  });
  const answer = await signer.answer({ name: origin, namespace: origin }, { method: 'connect', params });
  if ('error' in answer || !picked) return answer;
  connectSite(origin, picked.identity, allowed);
  return { result: { ...(answer.result as object), methods: nostrPubkeyOf(picked) !== null ? [...NOSTR_METHODS] : [] } };
}

/** Whether a rule is for something that the account can do here: derive secrets, and have a Nostr key. */
const canAllow = (account: AnkhAccount, { method }: Rule): boolean =>
  method === 'derive' ? account.whole : !method.startsWith('nostr-') || nostrPubkeyOf(account) !== null;

/** The Nostr key that an account has for sites, and what does its work. */
interface NostrKey {
  pubkey: string;
  sign(event: NostrTemplate): Promise<NostrEvent>;
  encrypt(nip: 44 | 4, peer: string, text: string): Promise<string>;
  decrypt(nip: 44 | 4, peer: string, text: string): Promise<string>;
}

function nostrKeyOf(account: AnkhAccount, { accounts, nostrSigner }: SignerHost): NostrKey {
  const { identity } = account;
  const pubkey = nostrPubkeyOf(account);
  if (pubkey === null) return fail('unsupported', 'this identity has no Nostr key here');
  if (getNostrAccount(identity) === null) {
    return {
      pubkey,
      sign: (event) => accounts.signEvent(identity, event),
      encrypt: (nip, peer, text) => accounts.encrypt(identity, nip, peer, text),
      decrypt: (nip, peer, text) => accounts.decryptText(identity, nip, peer, text),
    };
  }
  // Never the account's own key instead: the user chose whom it is.
  const signer = nostrSigner(pubkey);
  if (!signer) return fail('unavailable', 'the Nostr account of this identity isn’t signed in');
  const cipher = (nip: 44 | 4) => (nip === 44 ? signer.nip44 : signer.nip04) ?? fail('unsupported', `its signer has no NIP-${nip}`);
  return {
    pubkey,
    sign: (event) => signer.signEvent(event),
    encrypt: async (nip, peer, text) => cipher(nip).encrypt(peer, text),
    decrypt: async (nip, peer, text) => {
      try {
        return await cipher(nip).decrypt(peer, text);
      } catch (e) {
        if (e instanceof NostrdError && e.code === NostrdCode.InvalidParams) return fail('invalid', 'the ciphertext doesn’t open');
        throw e;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// One request, by a site that holds the account

class Site {
  private readonly origin: string;
  private readonly account: AnkhAccount;
  private readonly host: SignerHost;

  constructor(origin: string, account: AnkhAccount, host: SignerHost) {
    this.origin = origin;
    this.account = account;
    this.host = host;
  }

  /**
   * Asks, unless a rule has the answer, and keeps what the user said of the
   * next times. Throws if they said no, or took the account from the site.
   */
  private async allow(ruled: (rules: readonly Rule[]) => Rule | undefined, question: () => AnkhQuestion): Promise<void> {
    const { origin, account, host } = this;
    const { identity } = account;
    const settled = () => {
      const held = heldBy(origin, identity);
      if (!held) return false;
      const rule = ruled(held.rules);
      return rule && !rule.refuse;
    };
    let allowed = settled();
    if (allowed === undefined) {
      const asked = question();
      const decision = await host.asker.ask(identity, asked, settled);
      if (!heldBy(origin, identity)) return notFound();
      if ('pubkey' in asked) {
        // The answer was for the key that they were asked about.
        const now = nostrPubkeyOf(account);
        if (now === null) return fail('unsupported', 'this identity has no Nostr key here');
        if (now !== asked.pubkey) {
          // Which one it is now, only to a site that may see that key.
          const shown = ruleForNostr(heldBy(origin, identity)!.rules, 'nostr-key');
          if (shown && !shown.refuse) throw new KeyChanged(now);
          return fail('key-changed', 'another key signs now');
        }
      }
      if (asked.always && (decision === 'always' || decision === 'refuse-always')) {
        touchSite(origin, identity, asked.always.map((rule) => (decision === 'always' ? rule : { ...rule, refuse: true })));
      }
      allowed = decision === 'once' || decision === 'always';
    }
    if (!allowed) return declined();
    touchSite(origin, identity);
  }

  async sign(params: Record<string, unknown>): Promise<AnkhAnswer> {
    const { origin, host } = this;
    const account = await ready(host, this.account.identity);
    const definition = params.definition as Definition;
    let signed: AnkhRecord | undefined;
    // It reads the request as it has to be read, and asks once all of it is right.
    const allow = async (q: Question): Promise<boolean> => {
      const record = q.record!;
      await this.allow(
        (rules) => ruleForSigning(rules, record, AUTH_KIND),
        () => ({ ask: 'sign', kind: factsOf(record.kind, definition), record, deletes: q.deletes, always: [scopedRule(record, definition)] }),
      );
      signed = await host.accounts.sign(account.identity, params.record as object, definition);
      return false;
    };
    const answer = await new AnkhSigner(
      [heldAs(account)],
      { connect: async () => undefined, allow },
      Date.now,
      // Without permissions, it asks `allow` each time, which goes by the rules.
      new Map([[origin, new Map([[account.identity, { permissions: [] }]])]]),
    ).answer({ name: origin, namespace: origin }, { method: 'sign', params });
    return signed ? { result: signed } : answer;
  }

  async decrypt(params: Record<string, unknown>): Promise<unknown> {
    const { record } = params;
    if (!isObject(record) || typeof record.author !== 'string' || typeof record.kind !== 'string' || !isObject(record.body)) {
      return fail('invalid', 'record must be an object with author, kind and body');
    }
    const given = params.definitions ?? [];
    if (!Array.isArray(given)) return fail('invalid', 'definitions must be an array');
    if (byteLength(given) > MAX_DEFINITIONS_BYTES) return fail('invalid', `definitions: more than ${MAX_DEFINITIONS_BYTES} bytes`);
    const definitions = readDefinitions(given);
    const { fields, kinds } = await this.host.accounts.decrypt(this.account.identity, record, given);
    const open = (rules: readonly Rule[]) => kinds.filter((kind) => !ruleForDecrypting(rules, kind));
    await this.allow(
      (rules) => {
        const found = kinds.map((kind) => ruleForDecrypting(rules, kind));
        return found.find((rule) => rule?.refuse) ?? (found.every(Boolean) ? found[0] : undefined);
      },
      () => {
        const asked = open(heldBy(this.origin, this.account.identity)!.rules).map((kind) => factsOf(kind, definitions.get(kind)!));
        return { ask: 'decrypt', kinds: asked, always: asked.map(({ kind, name }) => ({ method: 'decrypt', kind, name })) };
      },
    );
    return { fields };
  }

  async derive({ info }: Record<string, unknown>): Promise<string> {
    if (!this.account.whole) return fail('unsupported', 'only a signing key of this identity is here');
    // Only to have `info` checked before anyone is asked.
    deriveSecret(new Uint8Array(32), this.origin, info as string);
    const checked = info as string;
    await this.allow(
      (rules) => ruleForDeriving(rules, checked),
      () => ({ ask: 'derive', info: checked, always: [{ method: 'derive', info: checked }] }),
    );
    return this.host.accounts.derive(this.account.identity, this.origin, checked);
  }

  /** Nostr (spec 14 §3.8 to §3.10). */
  async nostr(method: string, params: Record<string, unknown>): Promise<unknown> {
    const key = nostrKeyOf(this.account, this.host);
    const { pubkey } = key;
    const ruled = (rules: readonly Rule[]) => ruleForNostr(rules, method);

    if (method === 'nostr-key') {
      await this.allow(ruled, () => ({ ask: 'nostr-key', pubkey, always: [{ method }] }));
      return pubkey;
    }
    if (method === 'nostr-sign') return this.signEvent(params, key);

    const nip = method.includes('nip44') ? 44 : 4;
    const peer = params.publicKey;
    if (typeof peer !== 'string' || !/^[0-9a-f]{64}$/.test(peer)) return fail('invalid', 'publicKey: must be 32 bytes, in lowercase hex');
    const encrypts = method.endsWith('-encrypt');
    const text = encrypts ? params.plaintext : params.ciphertext;
    if (typeof text !== 'string') return fail('invalid', `${encrypts ? 'plaintext' : 'ciphertext'} must be a string`);

    if (encrypts) {
      await this.allow(ruled, () => ({ ask: 'nostr-encrypt', nip, pubkey, peer, text, always: [{ method }] }));
      return key.encrypt(nip, peer, text);
    }
    // It's opened first, as what holds a wallet's secret is asked about every
    // time. Whether it opens is for the site to know only once it's allowed.
    const opened = await key.decrypt(nip, peer, text).then(
      (plaintext) => ({ plaintext }),
      (error: unknown) => ({ error, plaintext: '' }),
    );
    const guard = decryptGuard(opened.plaintext);
    await this.allow(
      (rules) => everyTime(ruled(rules), guard !== undefined),
      () => ({ ask: 'nostr-decrypt', nip, pubkey, peer, text: opened.plaintext, ...(guard ? { guard } : { always: [{ method }] }) }),
    );
    if ('error' in opened) throw opened.error;
    return opened.plaintext;
  }

  private async signEvent(params: Record<string, unknown>, key: NostrKey): Promise<NostrEvent> {
    const { host, origin } = this;
    const { pubkey } = key;
    const { pubkey: by, ...event } = readTemplate(params.event);
    if (by !== undefined && by !== pubkey) {
      // Saying which key is right is showing it: only to a site that may see it.
      await this.allow(
        (rules) => ruleForNostr(rules, 'nostr-key'),
        () => ({ ask: 'nostr-key', pubkey, always: [{ method: 'nostr-key' }] }),
      );
      throw new KeyChanged(pubkey);
    }
    const scope = readEventScope(event, { origin, browser: true, now: Math.floor(Date.now() / 1000) });
    if (scope?.type === 'reject') return fail(scope.errorName === 'TypeError' ? 'invalid' : 'not-allowed', scope.message);
    const replacement = (await host.checkReplacement(pubkey, event)) ?? undefined;
    const guard = signGuard(event);
    const always =
      guard !== undefined || event.kind === VANISH_KIND || scope?.longLivedUntil !== undefined || replacement?.severity === 'nuke'
        ? undefined
        : scope
          ? scope.scopes.map(({ key }): Rule => ({ method: 'nostr-sign', kind: event.kind, scope: key }))
          : [{ method: 'nostr-sign', kind: event.kind }];
    await this.allow(
      (rules) => {
        const rule = everyTime(ruleForNostrEvent(rules, event.kind, scope?.scopes), !always);
        // A site signing in to its own server asks nobody, as with window.nostr.
        return rule ?? (always && scope?.sameOrigin ? { method: 'nostr-sign' } : undefined);
      },
      () => ({ ask: 'nostr-sign', pubkey, event, guard, scope: scope ?? undefined, replacement, always }),
    );
    const signed = await key.sign(event);
    // Checked, rather than trusted.
    const { kind, content, created_at, tags } = signed;
    if (signed.pubkey !== pubkey || JSON.stringify([kind, created_at, content, tags]) !== JSON.stringify([event.kind, event.created_at, event.content, event.tags]) || !verifyEvent(signed)) {
      return fail('unavailable', 'the signer signed something else');
    }
    host.remember(signed);
    return signed;
  }
}

/** What's asked about every time may still be refused for good. */
const everyTime = (rule: Rule | undefined, always: boolean): Rule | undefined => (always && !rule?.refuse ? undefined : rule);

/** The rule for records like this one: of its kind, with the same values where the kind says that permissions go by them. */
function scopedRule(record: AnkhRecord, d: Definition): Rule {
  const rule: Rule = { method: 'sign', kind: record.kind, name: d.name };
  for (const path of d.scope ?? []) {
    const value = valueAt(path, record);
    if (value === undefined) continue;
    if (path === 'slot') rule.slot = value as string;
    else rule.body = { ...rule.body, [path.slice('body.'.length)]: value };
  }
  return rule;
}

/** What's to be signed, without members that Nostr's events don't have. */
function readTemplate(event: unknown): NostrTemplate & { pubkey?: string } {
  if (!isObject(event)) return fail('invalid', 'event must be an object');
  const { kind, created_at, tags, content, pubkey } = event;
  if (!Number.isInteger(kind) || (kind as number) < 0 || (kind as number) > 65535) fail('invalid', 'event.kind: must be an integer from 0 to 65535');
  if (!Number.isSafeInteger(created_at) || (created_at as number) < 0) fail('invalid', 'event.created_at: must be a time in seconds');
  // One from the future would outrank every later one of its kind.
  if ((created_at as number) > Date.now() / 1000 + MAX_CLOCK_SKEW_SECONDS) fail('invalid', 'event.created_at: is in the future');
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) fail('invalid', 'event.tags: must be arrays of strings');
  if (typeof content !== 'string') fail('invalid', 'event.content: must be a string');
  if (pubkey !== undefined && !(typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey))) fail('invalid', 'event.pubkey: must be 32 bytes, in lowercase hex');
  const template = { kind, created_at, tags, content } as NostrTemplate;
  if (template.kind === APP_DATA_KIND) {
    const names = template.tags.filter(([name]) => name === 'd').map(([, value]) => value);
    // Relays go by any of them, and rules by the first.
    if (names.length > 1) fail('invalid', 'event.tags: app data has one d tag');
    // The same key may be one of Din's Nostr accounts too.
    if (names.some(isAppDataDTag)) fail('not-allowed', 'Din’s own settings can only be written by Din');
  }
  return pubkey === undefined ? template : { ...template, pubkey: pubkey as string };
}

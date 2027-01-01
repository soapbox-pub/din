/**
 * What each site may do with the user's Ankh accounts (Ankh's spec 14 §4),
 * kept on this computer, apart from Nostr's permissions.
 *
 * A site **holds** an identity from `connect` until `disconnect`, or until the
 * user removes it. With each it has rules: what it does without the user being
 * asked, or what's refused without asking.
 *
 * Nothing here needs Ankh's library, so that Settings and the `din` command
 * can read and change it without loading that.
 */

/** One thing that a site may do without asking, or is refused. */
export interface Rule {
  method: string;
  /** A kind's CID with `sign` and `decrypt`, or a Nostr kind number with `nostr-sign`. */
  kind?: string | number;
  /** With `nostr-sign`: what such an event reaches by its tags (signerScopes.ts), as with window.nostr. */
  scope?: string;
  /** Scope values, for `sign`. */
  slot?: string;
  body?: Record<string, unknown>;
  /** For `derive`. */
  info?: string;
  /** Refused, instead of allowed. */
  refuse?: true;
  /** What the kind's definition calls it, to show. */
  name?: string;
}

export interface HeldIdentity {
  rules: Rule[];
  /** When it was connected (ms epoch). */
  since: number;
  /**
   * The site gave it back. Only what the user refused is kept, so that a site
   * can't undo that by connecting again.
   */
  gone?: true;
}

export interface AnkhSite {
  /** When it last used the signer (ms epoch). */
  lastSeen: number;
  /** The user wants to hear no more of it. */
  blocked?: true;
  identities: Record<string, HeldIdentity>;
}

/** By origin. */
export type AnkhSites = Record<string, AnkhSite>;

const KEY = 'din:ankh-sites';
const listeners = new Set<() => void>();
const NONE: AnkhSites = {};

let text: string | null = null;
let parsed: AnkhSites = NONE;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Every site, the same object until something changes. Not to be written to. */
export function getAnkhSites(): AnkhSites {
  const stored = localStorage.getItem(KEY);
  if (stored === text) return parsed;
  text = stored;
  try {
    const all: unknown = JSON.parse(stored ?? '{}');
    parsed = isObject(all)
      ? (Object.fromEntries(Object.entries(all).filter(([, site]) => isObject(site) && isObject(site.identities))) as unknown as AnkhSites)
      : NONE;
  } catch {
    parsed = NONE;
  }
  return parsed;
}

export function onAnkhSitesChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function change(act: (sites: AnkhSites) => void): void {
  const sites = structuredClone(getAnkhSites());
  act(sites);
  localStorage.setItem(KEY, JSON.stringify(sites));
  for (const listener of listeners) listener();
}

/** What an origin holds of an identity, or undefined if it doesn't hold it. */
export function heldBy(origin: string, identity: string): HeldIdentity | undefined {
  const sites = getAnkhSites();
  const site = Object.hasOwn(sites, origin) ? sites[origin] : undefined;
  if (!site || site.blocked || !Object.hasOwn(site.identities, identity)) return undefined;
  const held = site.identities[identity];
  return held.gone ? undefined : held;
}

/** The identities that an origin holds. */
export function identitiesHeldBy(origin: string): string[] {
  const sites = getAnkhSites();
  return Object.hasOwn(sites, origin) ? Object.keys(sites[origin].identities).filter((identity) => heldBy(origin, identity)) : [];
}

export function isAnkhSiteBlocked(origin: string): boolean {
  const sites = getAnkhSites();
  return Object.hasOwn(sites, origin) && sites[origin].blocked === true;
}

function visit(sites: AnkhSites, origin: string): AnkhSite {
  const before = Object.hasOwn(sites, origin) ? sites[origin] : undefined;
  return (sites[origin] = { ...before, identities: before?.identities ?? {}, lastSeen: Date.now() });
}

/** JSON with every object's members in order, so that equal values are equal text. */
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_, v: unknown) => (isObject(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/** Whether two rules are about the same, whatever they say of it. */
export const isSameSubject = (a: Rule, b: Rule): boolean => {
  const subject = ({ method, kind, scope, slot, body, info }: Rule) => ({ method, kind, scope, slot, body, info });
  return same(subject(a), subject(b));
};

const withRule = (rules: Rule[], rule: Rule): Rule[] => [...rules.filter((r) => !isSameSubject(r, rule)), rule];

/**
 * Gives a site an identity, with what the user allowed it. That replaces what
 * it was allowed before, and what the user refused stays, unless they allowed
 * the same thing now.
 */
export function connectSite(origin: string, identity: string, allowed: Rule[]): void {
  change((sites) => {
    const site = visit(sites, origin);
    delete site.blocked;
    const refused = (Object.hasOwn(site.identities, identity) ? site.identities[identity].rules : []).filter((r) => r.refuse);
    site.identities[identity] = { rules: allowed.reduce(withRule, refused), since: Date.now() };
  });
}

/** Takes an identity back from a site, at the site's own request. Forgets what it was allowed. */
export function disconnectSite(origin: string, identity: string): void {
  const held = heldBy(origin, identity);
  if (!held) return;
  change((sites) => {
    const site = sites[origin];
    const refused = held.rules.filter((r) => r.refuse);
    if (refused.length > 0) site.identities[identity] = { rules: refused, since: held.since, gone: true };
    else delete site.identities[identity];
    if (Object.keys(site.identities).length === 0) delete sites[origin];
  });
}

/** When a site's last use is written down again: not for each of its requests. */
const TOUCH_MS = 60 * 60_000;

/** Notes that a site used an identity that it holds, and keeps the rules that the user made. */
export function touchSite(origin: string, identity: string, rules: Rule[] = []): void {
  if (!heldBy(origin, identity)) return;
  if (rules.length === 0 && Date.now() - getAnkhSites()[origin].lastSeen < TOUCH_MS) return;
  change((sites) => {
    const held = visit(sites, origin).identities[identity];
    held.rules = rules.reduce(withRule, held.rules);
  });
}

/** Refuses a site everything, without asking, until the user removes it. */
export function blockSite(origin: string): void {
  change((sites) => {
    const site = visit(sites, origin);
    site.blocked = true;
    site.identities = {};
  });
}

/** Forgets a site, or only what it has of one identity, as the user asked. */
export function removeSite(origin: string, identity?: string): void {
  if (!Object.hasOwn(getAnkhSites(), origin)) return;
  change((sites) => {
    if (identity !== undefined) delete sites[origin].identities[identity];
    if (identity === undefined || (!sites[origin].blocked && Object.keys(sites[origin].identities).length === 0)) delete sites[origin];
  });
}

/** Forgets what every site has of an identity, once it's no longer on this computer. */
export function forgetIdentity(identity: string): void {
  for (const origin of Object.keys(getAnkhSites())) removeSite(origin, identity);
}

/** Forgets what every site was allowed with an identity's Nostr key, as that's another now. What the user refused stays. */
export function forgetNostrRules(identity: string): void {
  change((sites) => {
    for (const { identities } of Object.values(sites)) {
      if (!Object.hasOwn(identities, identity)) continue;
      identities[identity].rules = identities[identity].rules.filter((r) => r.refuse || !r.method.startsWith('nostr-'));
    }
  });
}

/** Takes one rule back, so that the site is asked about again. */
export function removeRule(origin: string, identity: string, rule: Rule): void {
  if (!heldBy(origin, identity)) return;
  change((sites) => {
    const held = sites[origin].identities[identity];
    held.rules = held.rules.filter((r) => !isSameSubject(r, rule));
  });
}

// ---------------------------------------------------------------------------
// Which rule counts

/**
 * What the rules say of signing a record (spec 14 §4): of those that match it,
 * the one with the most scope values, and of two with as many, the one that
 * refuses. `authKind`: a rule for it without a service would let the site sign
 * in anywhere, so it doesn't count.
 */
export function ruleForSigning(
  rules: readonly Rule[],
  record: { kind: string; slot?: string; body: Record<string, unknown> },
  authKind: string,
): Rule | undefined {
  const values = (r: Rule) => (r.slot === undefined ? 0 : 1) + Object.keys(r.body ?? {}).length;
  const matching = rules.filter(
    (r) =>
      r.method === 'sign' &&
      r.kind === record.kind &&
      (r.slot === undefined || r.slot === record.slot) &&
      Object.entries(r.body ?? {}).every(([field, v]) => Object.hasOwn(record.body, field) && same(v, record.body[field])) &&
      (r.refuse || r.kind !== authKind || r.body?.url !== undefined),
  );
  return matching.sort((a, b) => values(b) - values(a) || Number(b.refuse ?? false) - Number(a.refuse ?? false))[0];
}

export const ruleForDecrypting = (rules: readonly Rule[], kind: string): Rule | undefined =>
  rules.find((r) => r.method === 'decrypt' && r.kind === kind);

/** The rule for this `info`, or else for any. */
export const ruleForDeriving = (rules: readonly Rule[], info: string): Rule | undefined =>
  rules.find((r) => r.method === 'derive' && r.info === info) ?? rules.find((r) => r.method === 'derive' && r.info === undefined);

export const ruleForNostr = (rules: readonly Rule[], method: string): Rule | undefined =>
  rules.find((r) => r.method === method) ??
  // Any other that's allowed shows the key too.
  (method === 'nostr-key' ? rules.find((r) => r.method.startsWith('nostr-') && !r.refuse) : undefined);

/**
 * The rule for a Nostr event: for its kind, or for each thing that its tags
 * reach, where they decide that. All of those have to be allowed, and one
 * that's refused refuses it.
 */
export function ruleForNostrEvent(rules: readonly Rule[], kind: number, scopes?: readonly { key: string; broader?: string }[]): Rule | undefined {
  const find = (scope: string | undefined) => rules.find((r) => r.method === 'nostr-sign' && r.kind === kind && r.scope === scope);
  const whole = find(undefined);
  if (!scopes?.length) return whole;
  const each = scopes.map(({ key, broader }) => find(key) ?? (broader ? find(broader) : undefined) ?? whole);
  return each.find((r) => r?.refuse) ?? (each.every(Boolean) ? each[0] : undefined);
}

import { z } from 'zod';
import { connectScopes, scopeKind } from '@/lib/signerScopes';

/**
 * What sites and apps may do with the user's Nostr account through Din's
 * signer, without asking (see NostrBridgeHost).
 *
 * Kept per account (through useAppData, so it roams encrypted with the
 * account) and per origin: a browser tab and an installed app on the same
 * origin are the same site and share one grant. Bunker clients keep theirs
 * with their connection, on this device (electron/bunker.mts), in the same
 * shape.
 *
 * - A site is **connected** once the user agreed to let it see who they are.
 *   That covers getPublicKey and getRelays; everything else is still asked.
 * - **Blocked** answers every request from the site with a no.
 * - signEvent is decided per kind, the others per method. A remembered "no"
 *   is honored like a remembered "yes". Kinds whose reach their tags decide
 *   (NIP-98, Blossom, relay AUTH, app data) are decided per scope first: the
 *   server, relay or `d` a request reaches (src/lib/signerScopes.ts).
 * - Nothing expires, as in Tenna: a permission that lapses is asked about
 *   again at a moment the user has no context for.
 * - signPsbt (spending the account's bitcoin) is asked every time: each one
 *   moves different money, so a "yes" is never remembered. A "no" is.
 */

export type SignerMethod =
  | 'getPublicKey'
  | 'getRelays'
  | 'signEvent'
  | 'nip04.encrypt'
  | 'nip04.decrypt'
  | 'nip44.encrypt'
  | 'nip44.decrypt'
  | 'signPsbt';

/** Methods that are asked about one at a time (all but the identity ones). */
export type GuardedMethod = Exclude<SignerMethod, 'getPublicKey' | 'getRelays'>;

export const SIGNER_METHODS: readonly SignerMethod[] = [
  'getPublicKey',
  'getRelays',
  'signEvent',
  'nip04.encrypt',
  'nip04.decrypt',
  'nip44.encrypt',
  'nip44.decrypt',
  'signPsbt',
];

/** Methods whose "yes" is never remembered: each request is asked about. */
export function alwaysAsks(method: string): boolean {
  return method === 'signPsbt';
}

export function isSignerMethod(method: string): method is SignerMethod {
  return (SIGNER_METHODS as readonly string[]).includes(method);
}


const DecisionSchema = z.enum(['allow', 'deny']);
export type Decision = z.infer<typeof DecisionSchema>;

const SiteGrantSchema = z.object({
  status: z.enum(['connected', 'blocked']),
  /** What the site was called when it connected (display only). */
  name: z.string().max(200).optional(),
  /** nip04/nip44 encrypt/decrypt. */
  methods: z.record(z.string(), DecisionSchema).default({}),
  /** signEvent, keyed by kind. */
  kinds: z.record(z.string(), DecisionSchema).default({}),
  /**
   * signEvent for kinds whose reach depends on their tags, keyed by scope
   * (src/lib/signerScopes.ts): `27235|origin=https://api.example.com`. A
   * scope's rule comes before its kind's.
   */
  scopes: z.record(z.string(), DecisionSchema).optional(),
  /** Unix ms. */
  createdAt: z.number(),
  /** Unix ms. */
  lastUsed: z.number(),
  // Kept as they are, so a field a later Din adds isn't dropped when this
  // one writes the grant back.
}).loose();
export type SiteGrant = z.infer<typeof SiteGrantSchema>;

/** The rules a grant remembers about signing and encryption. */
export type GrantRules = Pick<SiteGrant, 'methods' | 'kinds' | 'scopes'>;

/**
 * One scope a signEvent request falls under (src/lib/signerScopes.ts), and
 * the broader one that covers it when it has no rule of its own (a Blossom
 * server's upload: any server's upload).
 */
export interface EventScope {
  key: string;
  broader?: string;
}

export const SignerGrantsSchema = z.record(z.string(), SiteGrantSchema);
export type SignerGrants = z.infer<typeof SignerGrantsSchema>;

export const DEFAULT_SIGNER_GRANTS: SignerGrants = {};

/** App-data key (becomes `computer.din.signer-permissions`). */
export const SIGNER_GRANTS_KEY = 'signer-permissions';

/**
 * What the grant says about a request: allowed, refused, or a question for
 * the user. `kind` is the event kind, for signEvent, and `scopes` what its
 * tags say it reaches, for the kinds that have them: each scope is decided by
 * its own rule, else its broader scope's, else its kind's. Any no is a no;
 * every scope has to be allowed for a yes.
 */
export function decide(
  grant: (Pick<SiteGrant, 'methods' | 'kinds'> & Partial<Pick<SiteGrant, 'scopes' | 'status'>>) | undefined,
  method: SignerMethod,
  kind?: number,
  scopes?: readonly EventScope[],
): Decision | 'ask' {
  if (grant?.status === 'blocked') return 'deny';
  if (method === 'getPublicKey' || method === 'getRelays') {
    return grant?.status === 'connected' ? 'allow' : 'ask';
  }
  if (!grant) return 'ask';
  if (method === 'signEvent') {
    if (kind === undefined) return 'ask';
    const whole = grant.kinds[String(kind)];
    if (!scopes?.length) return whole ?? 'ask';
    let allowed = true;
    for (const scope of scopes) {
      const decision = grant.scopes?.[scope.key] ?? (scope.broader ? grant.scopes?.[scope.broader] : undefined) ?? whole;
      if (decision === 'deny') return 'deny';
      if (decision !== 'allow') allowed = false;
    }
    return allowed ? 'allow' : 'ask';
  }
  const remembered = grant.methods[method];
  if (remembered === 'allow' && alwaysAsks(method)) return 'ask';
  return remembered ?? 'ask';
}

/** A copy of `grant` with one scope's decision written into it (or taken out, for null). */
export function withScopeDecision<G extends Partial<Pick<SiteGrant, 'scopes'>>>(
  grant: G,
  scope: string,
  decision: Decision | null,
): G {
  const scopes = { ...grant.scopes };
  if (decision) scopes[scope] = decision;
  else delete scopes[scope];
  return { ...grant, scopes };
}

/** A copy of `grant` with one decision written into it. */
export function withDecision<G extends Pick<SiteGrant, 'methods' | 'kinds'>>(
  grant: G,
  method: GuardedMethod,
  kind: number | undefined,
  decision: Decision | null,
): G {
  if (method === 'signEvent') {
    if (kind === undefined) return grant;
    const kinds = { ...grant.kinds };
    if (decision) kinds[String(kind)] = decision;
    else delete kinds[String(kind)];
    return { ...grant, kinds };
  }
  if (decision === 'allow' && alwaysAsks(method)) return grant;
  const methods = { ...grant.methods };
  if (decision) methods[method] = decision;
  else delete methods[method];
  return { ...grant, methods };
}

/**
 * What a site may ask to be allowed ahead of time, when it connects
 * (window.nostr.connect({ permissions })): signing, per kind, and
 * encrypting or decrypting. Spending bitcoin is always asked, and seeing who
 * the user is comes with connecting.
 */
export type PermissionMethod = Exclude<GuardedMethod, 'signPsbt'>;

/** One permission a site asks for when it connects. `kind` is signEvent's, and only its. */
export interface RequestedPermission {
  method: PermissionMethod;
  kind?: number;
  /** For a kind whose tags decide its reach: the scope asked for (signerScopes.ts); without it, the whole kind. */
  scope?: string;
  /** Reaches far more than an app usually needs: the connect prompt starts it off, under More. */
  broad?: boolean;
}

/** connect() reads at most this many permissions; the rest are ignored. */
export const MAX_REQUESTED_PERMISSIONS = 100;

const PERMISSION_METHODS: readonly PermissionMethod[] = [
  'signEvent',
  'nip44.encrypt',
  'nip44.decrypt',
  'nip04.encrypt',
  'nip04.decrypt',
];

/**
 * The permissions a connect() call asks for, checked: what a page sent may be
 * anything. Each is `{ method, kind? }`, naming the method as the page calls
 * it (`signEvent`, `nip44.decrypt`), and for a kind whose tags decide its
 * reach, the fields that narrow it (`origin` for NIP-98, `server` and
 * `action` for Blossom, `relay` for AUTH, `d` for app data: signerScopes.ts's
 * connectScopes). Entries Din doesn't grant ahead of time (signEvent without
 * a kind, getPublicKey, signPsbt, anything unknown or malformed) are dropped,
 * never an error, so a client written for more than Din grants still
 * connects; fields Din doesn't know are ignored. Without duplicates, signing
 * first, by kind. Throws a TypeError only for `permissions` that isn't an
 * array.
 */
export function requestedPermissions(input: unknown): RequestedPermission[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new TypeError('permissions must be an array');
  const seen = new Set<string>();
  const out: RequestedPermission[] = [];
  const add = (permission: RequestedPermission) => {
    const key = permissionKey(permission);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(permission);
  };
  for (const entry of input.slice(0, MAX_REQUESTED_PERMISSIONS)) {
    if (!entry || typeof entry !== 'object') continue;
    const { method, kind } = entry as { method?: unknown; kind?: unknown };
    if (typeof method !== 'string' || !(PERMISSION_METHODS as readonly string[]).includes(method)) continue;
    if (method !== 'signEvent') {
      add({ method: method as PermissionMethod });
      continue;
    }
    if (typeof kind !== 'number' || !Number.isInteger(kind) || kind < 0 || kind > 65535) continue;
    const reach = connectScopes(kind, entry as Record<string, unknown>);
    if (!reach) continue;
    for (const { scope, broad } of reach.scopes) add({ method: 'signEvent', kind, scope, ...(broad && { broad }) });
    if (reach.wholeKind) add({ method: 'signEvent', kind, ...(reach.wholeKind.broad && { broad: true }) });
  }
  return out.sort(
    (a, b) =>
      PERMISSION_METHODS.indexOf(a.method) - PERMISSION_METHODS.indexOf(b.method) ||
      (a.kind ?? 0) - (b.kind ?? 0) ||
      (a.scope ?? '').localeCompare(b.scope ?? ''),
  );
}

/** A permission as one string (`signEvent:1`, `nip44.decrypt`, or its scope), for keys and sets. */
export function permissionKey(permission: RequestedPermission): string {
  if (permission.scope) return permission.scope;
  return permission.kind !== undefined ? `${permission.method}:${permission.kind}` : permission.method;
}

/** What a grant remembers about a permission, if anything. */
export function rememberedDecision(
  grant: GrantRules | undefined,
  permission: RequestedPermission,
): Decision | undefined {
  if (!grant) return undefined;
  if (permission.scope) return grant.scopes?.[permission.scope];
  return permission.method === 'signEvent'
    ? grant.kinds[String(permission.kind)]
    : grant.methods[permission.method];
}

/** A copy of `grant` with a permission's decision written into it (or taken out, for null). */
export function withPermissionDecision<G extends GrantRules>(
  grant: G,
  permission: Pick<RequestedPermission, 'method' | 'kind' | 'scope'>,
  decision: Decision | null,
): G {
  return permission.scope
    ? withScopeDecision(grant, permission.scope, decision)
    : withDecision(grant, permission.method, permission.kind, decision);
}

/** One remembered decision, for listing: a method's, a kind's, or a scope's (`scope`, with its kind). */
export interface GrantRule {
  method: GuardedMethod;
  kind?: number;
  scope?: string;
  decision: Decision;
}

/** Every remembered decision in a grant, for listing. */
export function grantRules(grant: Pick<SiteGrant, 'methods' | 'kinds'> & Partial<Pick<SiteGrant, 'scopes'>>): GrantRule[] {
  const rules: GrantRule[] = [];
  for (const [kind, decision] of Object.entries(grant.kinds)) {
    rules.push({ method: 'signEvent', kind: Number(kind), decision });
  }
  for (const [scope, decision] of Object.entries(grant.scopes ?? {})) {
    const kind = scopeKind(scope);
    if (kind !== null) rules.push({ method: 'signEvent', kind, scope, decision });
  }
  for (const [method, decision] of Object.entries(grant.methods)) {
    if (isSignerMethod(method) && method !== 'getPublicKey' && method !== 'getRelays' && method !== 'signEvent') {
      rules.push({ method, decision });
    }
  }
  return rules.sort(
    (a, b) => a.method.localeCompare(b.method) || (a.kind ?? 0) - (b.kind ?? 0) || (a.scope ?? '').localeCompare(b.scope ?? ''),
  );
}

/** Whether an origin is an nsite (NIP-5A), whose host is a key, not a name. */
export function isNsiteOrigin(origin: string): boolean {
  return origin.startsWith('nsite://');
}

/** A tab URL's origin as main reports it for window.nostr (`https://host`, `nsite://host`). */
export function signerOriginOf(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    return /^(https?|nsite):$/.test(protocol) && host ? `${protocol}//${host}` : null;
  } catch {
    return null;
  }
}

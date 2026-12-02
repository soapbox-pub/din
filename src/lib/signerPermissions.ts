import { z } from 'zod';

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
 *   is honored like a remembered "yes".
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
  /** Unix ms. */
  createdAt: z.number(),
  /** Unix ms. */
  lastUsed: z.number(),
});
export type SiteGrant = z.infer<typeof SiteGrantSchema>;

export const SignerGrantsSchema = z.record(z.string(), SiteGrantSchema);
export type SignerGrants = z.infer<typeof SignerGrantsSchema>;

export const DEFAULT_SIGNER_GRANTS: SignerGrants = {};

/** App-data key (becomes `computer.din.signer-permissions`). */
export const SIGNER_GRANTS_KEY = 'signer-permissions';

/**
 * What the grant says about a request: allowed, refused, or a question for
 * the user. `kind` is the event kind, for signEvent.
 */
export function decide(
  grant: Pick<SiteGrant, 'methods' | 'kinds'> & { status?: SiteGrant['status'] } | undefined,
  method: SignerMethod,
  kind?: number,
): Decision | 'ask' {
  if (grant?.status === 'blocked') return 'deny';
  if (method === 'getPublicKey' || method === 'getRelays') {
    return grant?.status === 'connected' ? 'allow' : 'ask';
  }
  if (!grant) return 'ask';
  if (method === 'signEvent') {
    return kind === undefined ? 'ask' : (grant.kinds[String(kind)] ?? 'ask');
  }
  const remembered = grant.methods[method];
  if (remembered === 'allow' && alwaysAsks(method)) return 'ask';
  return remembered ?? 'ask';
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
 * it (`signEvent`, `nip44.decrypt`). Entries Din doesn't grant ahead of time
 * (signEvent without a kind, getPublicKey, signPsbt, anything unknown or
 * malformed) are dropped, never an error, so a client written for more than
 * Din grants still connects. Without duplicates, signing first, by kind.
 * Throws a TypeError only for `permissions` that isn't an array.
 */
export function requestedPermissions(input: unknown): RequestedPermission[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new TypeError('permissions must be an array');
  const seen = new Set<string>();
  const out: RequestedPermission[] = [];
  for (const entry of input.slice(0, MAX_REQUESTED_PERMISSIONS)) {
    if (!entry || typeof entry !== 'object') continue;
    const { method, kind } = entry as { method?: unknown; kind?: unknown };
    if (typeof method !== 'string' || !(PERMISSION_METHODS as readonly string[]).includes(method)) continue;
    const permission: RequestedPermission = { method: method as PermissionMethod };
    if (method === 'signEvent') {
      if (typeof kind !== 'number' || !Number.isInteger(kind) || kind < 0 || kind > 65535) continue;
      permission.kind = kind;
    }
    const key = permissionKey(permission);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(permission);
  }
  return out.sort(
    (a, b) =>
      PERMISSION_METHODS.indexOf(a.method) - PERMISSION_METHODS.indexOf(b.method) || (a.kind ?? 0) - (b.kind ?? 0),
  );
}

/** A permission as one string (`signEvent:1`, `nip44.decrypt`), for keys and sets. */
export function permissionKey(permission: RequestedPermission): string {
  return permission.kind !== undefined ? `${permission.method}:${permission.kind}` : permission.method;
}

/** What a grant remembers about a permission, if anything. */
export function rememberedDecision(
  grant: Pick<SiteGrant, 'methods' | 'kinds'> | undefined,
  permission: RequestedPermission,
): Decision | undefined {
  if (!grant) return undefined;
  return permission.method === 'signEvent'
    ? grant.kinds[String(permission.kind)]
    : grant.methods[permission.method];
}

/** Every remembered decision in a grant, for listing. */
export function grantRules(grant: Pick<SiteGrant, 'methods' | 'kinds'>): {
  method: GuardedMethod;
  kind?: number;
  decision: Decision;
}[] {
  const rules: { method: GuardedMethod; kind?: number; decision: Decision }[] = [];
  for (const [kind, decision] of Object.entries(grant.kinds)) {
    rules.push({ method: 'signEvent', kind: Number(kind), decision });
  }
  for (const [method, decision] of Object.entries(grant.methods)) {
    if (isSignerMethod(method) && method !== 'getPublicKey' && method !== 'getRelays' && method !== 'signEvent') {
      rules.push({ method, decision });
    }
  }
  return rules.sort((a, b) => a.method.localeCompare(b.method) || (a.kind ?? 0) - (b.kind ?? 0));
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

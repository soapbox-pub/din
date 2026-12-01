import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';
import { APP_KIND, ASSET_KIND, RELEASE_KIND } from '@/lib/extensionCatalog';

/**
 * Reading NIP-82 software from relays, as the App Store's Linux apps
 * (nostrFlatpaks.ts) and the Servers app's server apps (serverApps.ts) both
 * do: an application (kind 32267), its newest release on `main` (kind
 * 30063), and the assets that release names (kind 3063).
 *
 * The author is the only trust boundary: a release counts only by the app's
 * own author, and an asset only when that release names it and the same key
 * signed it.
 */

export type Nip82Query = (filters: NostrFilter[], signal?: AbortSignal) => Promise<NostrEvent[]>;

const DELETION_KIND = 5;
/** Filters per request: relays cap how many one REQ may hold. */
const FILTER_BATCH = 10;
/** Ids per asset filter: relays cap an `ids` list too (relay.dreamith.to at about 50). */
const ID_BATCH = 40;

export const SHA256 = /^[0-9a-f]{64}$/;

export function tagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find(([n]) => n === name)?.[1];
}

export function tagValues(event: NostrEvent, name: string): string[] {
  return event.tags.filter(([n, v]) => n === name && v).map(([, v]) => v);
}

export function httpsUrls(urls: string[]): string[] {
  return [...new Set(urls.filter((url) => {
    try {
      return new URL(url).protocol === 'https:';
    } catch {
      return false;
    }
  }))];
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** `32267:<pubkey>:<d>`. */
export function appCoordinate(app: { pubkey: string; identifier: string }): string {
  return `${APP_KIND}:${app.pubkey}:${app.identifier}`;
}

/** The app's shareable address. */
export function appNaddr(app: { pubkey: string; identifier: string }): string {
  return nip19.naddrEncode({ kind: APP_KIND, pubkey: app.pubkey, identifier: app.identifier });
}

/** The NIP-82 app an `naddr1…` (or `nostr:naddr1…`) names, or null. */
export function parseAppNaddr(text: string): { pubkey: string; identifier: string } | null {
  const value = text.trim().replace(/^nostr:/, '');
  if (!value.startsWith('naddr1')) return null;
  try {
    const decoded = nip19.decode(value);
    if (decoded.type !== 'naddr' || decoded.data.kind !== APP_KIND) return null;
    return { pubkey: decoded.data.pubkey, identifier: decoded.data.identifier };
  } catch {
    return null;
  }
}

/** The pubkey an `npub1…` or `nprofile1…` (or its `nostr:` link) names, or null. */
export function parsePubkey(text: string): string | null {
  const value = text.trim().replace(/^nostr:/, '');
  if (!/^(npub1|nprofile1)/.test(value)) return null;
  try {
    const decoded = nip19.decode(value);
    if (decoded.type === 'npub') return decoded.data;
    if (decoded.type === 'nprofile') return decoded.data.pubkey;
    return null;
  } catch {
    return null;
  }
}

/** The newest app per address, without those their own author deleted after. */
export function newestApps(events: NostrEvent[]): NostrEvent[] {
  const deleted = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== DELETION_KIND) continue;
    for (const [name, value] of event.tags) {
      if (name !== 'a' || !value || value.split(':')[1] !== event.pubkey) continue;
      deleted.set(value, Math.max(deleted.get(value) ?? 0, event.created_at));
    }
  }
  const newest = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = tagValue(event, 'd');
    if (event.kind !== APP_KIND || !d) continue;
    const key = `${APP_KIND}:${event.pubkey}:${d}`;
    if ((deleted.get(key) ?? -1) >= event.created_at) continue;
    const seen = newest.get(key);
    if (!seen || seen.created_at < event.created_at) newest.set(key, event);
  }
  return [...newest.values()];
}

/** The filters for apps by `authors` (with their deletions), narrowed by `filter` (`#f`, `#m`…). */
export function appFilters(authors: string[], filter: NostrFilter = {}): NostrFilter[] {
  return [
    { ...filter, kinds: [APP_KIND], authors },
    { kinds: [DELETION_KIND], authors, '#k': [String(APP_KIND)] },
  ];
}

/** The filters for one app by its address, with its author's deletions of it. */
export function addressFilters(address: { pubkey: string; identifier: string }): NostrFilter[] {
  return [
    { kinds: [APP_KIND], authors: [address.pubkey], '#d': [address.identifier] },
    { kinds: [DELETION_KIND], authors: [address.pubkey], '#a': [appCoordinate(address)] },
  ];
}

/** An app's newest release on `main`, and the assets it names that its author signed. */
export interface AppRelease {
  release: NostrEvent;
  assets: NostrEvent[];
}

/**
 * The newest `main` release of each of `apps`, by its own author, with the
 * assets that release names: the releases in one round of requests, then
 * their assets in another. Keyed by `<pubkey>:<d>`.
 */
export async function latestReleases(apps: NostrEvent[], query: Nip82Query, signal?: AbortSignal): Promise<Map<string, AppRelease>> {
  const out = new Map<string, AppRelease>();
  if (!apps.length) return out;
  const releaseFilters = apps.map((app): NostrFilter => ({
    kinds: [RELEASE_KIND], authors: [app.pubkey], '#i': [tagValue(app, 'd') ?? ''], '#c': ['main'], limit: 1,
  }));
  const releases = (await Promise.all(chunks(releaseFilters, FILTER_BATCH).map((batch) => query(batch, signal)))).flat();
  const latest = new Map<string, NostrEvent>();
  for (const release of releases) {
    const app = tagValue(release, 'i');
    if (release.kind !== RELEASE_KIND || !app) continue;
    // Prereleases sit on `main` too where ngit defaults the channel; a version with a suffix is one.
    if ((tagValue(release, 'c') ?? 'main') !== 'main' || (tagValue(release, 'version') ?? '').includes('-')) continue;
    const key = `${release.pubkey}:${app}`;
    const seen = latest.get(key);
    if (!seen || seen.created_at < release.created_at) latest.set(key, release);
  }

  const byAuthor = new Map<string, string[]>();
  for (const release of latest.values()) {
    for (const id of tagValues(release, 'e')) byAuthor.set(release.pubkey, [...(byAuthor.get(release.pubkey) ?? []), id]);
  }
  const assetFilters = [...byAuthor].flatMap(([author, ids]) =>
    chunks(ids, ID_BATCH).map((batch): NostrFilter => ({ kinds: [ASSET_KIND], authors: [author], ids: batch })));
  const assets = new Map<string, NostrEvent>();
  for (const batch of chunks(assetFilters, FILTER_BATCH)) {
    for (const asset of await query(batch, signal)) if (asset.kind === ASSET_KIND) assets.set(asset.id, asset);
  }

  for (const [key, release] of latest) {
    const named = tagValues(release, 'e')
      .map((id) => assets.get(id))
      .filter((a): a is NostrEvent => !!a && a.pubkey === release.pubkey && SHA256.test(tagValue(a, 'x') ?? ''));
    out.set(key, { release, assets: named });
  }
  return out;
}

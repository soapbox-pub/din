import type { NostrEvent } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';
import {
  addressFilters,
  appFilters,
  httpsUrls,
  latestReleases,
  newestApps,
  tagValue,
  tagValues,
  type Nip82Query,
} from '@/lib/nip82';
import { sanitizeImageUrl } from '@/lib/sanitizeUrl';
import type { CatalogApp, NostrServerRelease, ServerInfo } from '@/lib/servers';

/**
 * Server apps on Nostr: NIP-82 apps (kind 32267) that say they publish a
 * compose file (`m application/vnd.docker.compose.file+yaml` on the app
 * itself, so relays can filter for them), whose newest release on `main`
 * names a compose file asset of that type, its hash in `x`, fetched over
 * https. A publisher who wants their app in Din adds the `m` tag; Din lists
 * the apps of its publishers, the user and the people they follow, as the
 * App Store does, and any app by its `naddr1…` or its publisher's `npub1…`.
 *
 * The publisher has the say: their newest release is the app's version, and
 * a server installed from it is offered each later one. The file is plain
 * compose (electron/server-compose.mts reads it), every image named by its
 * digest, so the hash the publisher signed is everything it runs.
 */

export const COMPOSE_MIME = 'application/vnd.docker.compose.file+yaml';

/** What a catalog app from Nostr is called as a store. */
export const NOSTR_STORE_NAME = 'Nostr';

/** A server app's newest release, as the Servers app shows and installs it. */
export function catalogAppFrom(app: NostrEvent, release: NostrEvent, asset: NostrEvent): CatalogApp {
  const identifier = tagValue(app, 'd') ?? '';
  const content = app.content.trim();
  const icon = tagValue(app, 'icon');
  const size = Number(tagValue(asset, 'size'));
  const website = httpsUrls(tagValues(app, 'url'))[0] ?? null;
  const name = tagValue(app, 'name')?.trim() || identifier;
  const summary = tagValue(app, 'summary')?.trim() || content.split('\n')[0] || null;
  const version = tagValue(release, 'version')?.trim() || String(release.created_at);
  const nostr: NostrServerRelease = {
    pubkey: app.pubkey,
    identifier,
    name,
    summary,
    description: content || null,
    icon: icon ? (sanitizeImageUrl(icon) ?? null) : null,
    website,
    repository: tagValue(app, 'repository') ?? null,
    release: { id: release.id, version, createdAt: release.created_at },
    asset: { id: asset.id, sha256: tagValue(asset, 'x') as string, size: Number.isSafeInteger(size) && size > 0 ? size : 0, urls: httpsUrls(tagValues(asset, 'url')) },
  };
  const category = tagValues(app, 't').map((t) => t.trim().toLowerCase()).find((t) => t && t !== 'server') ?? null;
  return {
    store: `32267:${app.pubkey}:${identifier}`,
    storeId: 'nostr',
    storeName: NOSTR_STORE_NAME,
    id: identifier,
    name,
    tagline: summary,
    description: content || null,
    category,
    version,
    icon: nostr.icon,
    gallery: tagValues(app, 'image').flatMap((url) => sanitizeImageUrl(url) ?? []).slice(0, 8),
    developer: null,
    website,
    repo: nostr.repository,
    support: null,
    port: null,
    releaseNotes: release.content.trim() || null,
    dependencies: [],
    installSize: null,
    defaultUsername: null,
    defaultPassword: null,
    copies: true,
    installed: [],
    nostr,
    publisher: nip19.npubEncode(app.pubkey),
  };
}

/** The server apps among `appEvents` whose newest `main` release has a compose file, runnable on `platform`. */
async function withComposeFiles(appEvents: NostrEvent[], platform: string | null, query: Nip82Query, signal?: AbortSignal): Promise<CatalogApp[]> {
  const releases = await latestReleases(appEvents, query, signal);
  return appEvents.flatMap((app) => {
    const found = releases.get(`${app.pubkey}:${tagValue(app, 'd') ?? ''}`);
    if (!found) return [];
    const asset = found.assets.find((a) => {
      if (tagValue(a, 'm')?.toLowerCase() !== COMPOSE_MIME || !httpsUrls(tagValues(a, 'url')).length) return false;
      // An asset that names its platforms runs on those alone; one that names none, anywhere.
      const platforms = tagValues(a, 'f');
      return !platforms.length || !platform || platforms.includes(platform);
    });
    return asset ? [catalogAppFrom(app, found.release, asset)] : [];
  });
}

/** The server apps `authors` publish, the most recently released first. */
export async function fetchServerApps(authors: string[], platform: string | null, query: Nip82Query, signal?: AbortSignal): Promise<CatalogApp[]> {
  if (!authors.length) return [];
  const allowed = new Set(authors);
  const events = (await query(appFilters(authors, { '#m': [COMPOSE_MIME] }), signal)).filter((e) => allowed.has(e.pubkey));
  const apps = await withComposeFiles(newestApps(events), platform, query, signal);
  return apps.sort((a, b) => (b.nostr?.release.createdAt ?? 0) - (a.nostr?.release.createdAt ?? 0));
}

/** One server app by its address, or null if it has no compose file for `platform`. */
export async function fetchServerApp(address: { pubkey: string; identifier: string }, platform: string | null, query: Nip82Query, signal?: AbortSignal): Promise<CatalogApp | null> {
  const events = (await query(addressFilters(address), signal)).filter((e) => e.pubkey === address.pubkey);
  const [app] = await withComposeFiles(newestApps(events), platform, query, signal);
  return app ?? null;
}

/** The servers installed from Nostr that an app is, by its address. */
export function installedFrom(app: CatalogApp, servers: ServerInfo[]): string[] {
  const n = app.nostr;
  if (!n) return app.installed;
  return servers.filter((s) => s.source?.nostr?.pubkey === n.pubkey && s.source.nostr.identifier === n.identifier).map((s) => s.id);
}

/** Whether an app's newest release is newer than the one a server from Nostr runs. */
export function isNewerRelease(server: ServerInfo, app: CatalogApp | null | undefined): boolean {
  const n = server.source?.nostr;
  const r = app?.nostr;
  if (!n || !r || server.source?.detached) return false;
  return r.pubkey === n.pubkey && r.identifier === n.identifier && r.asset.sha256 !== n.sha256 && r.release.createdAt > n.publishedAt;
}

/** A server as it stands with its app's newest release: `updateAvailable` and `latest` filled in for one from Nostr. */
export function withRelease(server: ServerInfo, app: CatalogApp | null | undefined): ServerInfo {
  if (!server.source || server.source.kind !== 'nostr' || !app?.nostr) return server;
  const newer = isNewerRelease(server, app);
  return { ...server, source: { ...server.source, latest: app.nostr.release.version, updateAvailable: newer } };
}

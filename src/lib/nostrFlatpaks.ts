import type { NostrEvent } from '@nostrify/nostrify';
import {
  addressFilters,
  appCoordinate,
  appFilters,
  appNaddr,
  httpsUrls,
  latestReleases,
  newestApps,
  parseAppNaddr as parseNaddr,
  tagValue,
  tagValues,
  type Nip82Query,
} from '@/lib/nip82';
import { sanitizeImageUrl } from '@/lib/sanitizeUrl';

/**
 * Linux apps on Nostr, as NIP-82 software: an application (kind 32267)
 * naming this computer's platform (`f linux-x86_64`), whose newest release
 * (kind 30063, channel `main`) names a Flatpak bundle asset (kind 3063,
 * `m application/vnd.flatpak`) or an AppImage (`m application/vnd.appimage`)
 * for that platform, or both. Armada publishes its desktop builds this way,
 * and npkg republishes the same bundles as a Flatpak remote; the App Store
 * installs a Flatpak through a remote of Din's own
 * (electron/nostr-flatpaks.mts), so it updates like any other Flatpak, and
 * an AppImage as a file with a launcher entry of its own.
 *
 * Each app is one app however many ways it comes: Flatpak where it has one
 * and Flatpak is here (sandboxed, its runtimes shared), else AppImage. The
 * other ways are offered by name, never the one the user gets by default.
 *
 * The author is the only trust boundary: a release counts only by the app's
 * own author, and an asset only when that release names it and the same key
 * signed it. The app's `d` is its Flatpak id (NIP-82 asks for reverse DNS),
 * which the main process checks the bundle against before installing it.
 */

export const FLATPAK_MIME = 'application/vnd.flatpak';
/** AppImages' types: shared-mime-info's, and the older names some still publish. */
const APPIMAGE_MIMES = new Set(['application/vnd.appimage', 'application/x-appimage', 'application/x-iso9660-appimage']);

/** How a Linux app is installed. */
export type LinuxFormat = 'flatpak' | 'appimage';
/** Every way, the default first where an app has both. */
export const LINUX_FORMATS: readonly LinuxFormat[] = ['flatpak', 'appimage'];

/** A way's name, for the user. */
export function formatName(format: LinuxFormat): string {
  return format === 'appimage' ? 'AppImage' : 'Flatpak';
}

/** A release asset an app installs from. */
export interface LinuxAsset {
  id: string;
  sha256: string;
  size: number;
  urls: string[];
  filename: string;
}


/** A Linux app published on Nostr with a Flatpak or an AppImage for this computer. */
export interface LinuxApp {
  event: NostrEvent;
  pubkey: string;
  /** The app's `d`: its Flatpak application id. */
  identifier: string;
  name: string;
  summary: string;
  description: string;
  icon: string | null;
  screenshots: string[];
  categories: string[];
  license: string;
  website: string | null;
  repository: string | null;
  release: { id: string; version: string; createdAt: number; notes: string };
  /** What its newest release has for this computer, each way: one at least. */
  assets: Partial<Record<LinuxFormat, LinuxAsset>>;
}

export type FlatpakQuery = Nip82Query;

// ---------------------------------------------------------------------------
// The bridge (window.dinos.flatpaks, electron/nostr-flatpaks.mts)
// ---------------------------------------------------------------------------

export interface InstalledFlatpak {
  appId: string;
  /** `32267:<pubkey>:<d>`. */
  coordinate: string;
  /** The installed release's `created_at`. */
  publishedAt: number;
  version: string;
  sha256: string;
  format: LinuxFormat;
}

export interface FlatpakProgress {
  appId: string;
  phase: 'download' | 'import' | 'install' | 'remove';
  percent?: number;
}

export interface FlatpakInstallRequest {
  appId: string;
  name: string;
  coordinate: string;
  publishedAt: number;
  version: string;
  format: LinuxFormat;
  asset: { sha256: string; size: number; urls: string[] };
}

export interface LinuxAppsStatus {
  /** Whether Linux apps install here at all. */
  available: boolean;
  platform: string | null;
  /** The ways they install here. */
  formats: LinuxFormat[];
}

export interface FlatpaksBridge {
  status(): Promise<LinuxAppsStatus>;
  installed(): Promise<InstalledFlatpak[]>;
  install(request: FlatpakInstallRequest): Promise<InstalledFlatpak>;
  uninstall(appId: string): Promise<void>;
  onProgress(callback: (progress: FlatpakProgress) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    flatpaks?: FlatpaksBridge;
  }
}

/** The bridge, or undefined outside the Electron shell. */
export function getFlatpaksBridge(): FlatpaksBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.flatpaks;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** `32267:<pubkey>:<d>`. */
export const flatpakCoordinate = appCoordinate;

/** The app's shareable address. */
export const flatpakNaddr = appNaddr;

/** The NIP-82 app an `naddr1…` (or `nostr:naddr1…`) names, or null. */
export const parseAppNaddr = parseNaddr;

/**
 * The apps among `appEvents` whose newest `main` release has a Flatpak or
 * an AppImage for `platform`, with that release and those assets: their releases in one round of
 * requests, then the assets those name in another.
 */
async function withLinuxAssets(appEvents: NostrEvent[], platform: string, query: FlatpakQuery, signal?: AbortSignal): Promise<LinuxApp[]> {
  const apps = appEvents.filter((app) => tagValues(app, 'f').includes(platform));
  if (!apps.length) return [];
  const releases = await latestReleases(apps, query, signal);

  return apps.flatMap((app) => {
    const identifier = tagValue(app, 'd');
    const latest = identifier ? releases.get(`${app.pubkey}:${identifier}`) : undefined;
    if (!identifier || !latest) return [];
    const { release } = latest;
    const named = latest.assets.filter((a) => tagValues(a, 'f').includes(platform) && httpsUrls(tagValues(a, 'url')).length > 0);
    const found: LinuxApp['assets'] = {};
    for (const asset of named) {
      const mime = tagValue(asset, 'm')?.toLowerCase() ?? '';
      const format: LinuxFormat | null = mime === FLATPAK_MIME ? 'flatpak' : APPIMAGE_MIMES.has(mime) ? 'appimage' : null;
      if (!format || found[format]) continue;
      const size = Number(tagValue(asset, 'size'));
      found[format] = {
        id: asset.id,
        sha256: tagValue(asset, 'x') as string,
        size: Number.isSafeInteger(size) && size > 0 ? size : 0,
        urls: httpsUrls(tagValues(asset, 'url')),
        filename: tagValue(asset, 'filename') ?? `${identifier}.${format === 'appimage' ? 'AppImage' : 'flatpak'}`,
      };
    }
    if (!found.flatpak && !found.appimage) return [];
    const icon = tagValue(app, 'icon');
    const content = app.content.trim();
    return [{
      event: app,
      pubkey: app.pubkey,
      identifier,
      name: tagValue(app, 'name')?.trim() || identifier,
      summary: tagValue(app, 'summary')?.trim() || content.split('\n')[0] || '',
      description: content,
      icon: icon ? sanitizeImageUrl(icon) ?? null : null,
      screenshots: tagValues(app, 'image').flatMap((url) => sanitizeImageUrl(url) ?? []).slice(0, 8),
      categories: [...new Set(tagValues(app, 't').map((t) => t.trim().toLowerCase()).filter(Boolean))],
      license: tagValue(app, 'license') ?? '',
      website: httpsUrls(tagValues(app, 'url'))[0] ?? null,
      repository: tagValue(app, 'repository') ?? null,
      release: {
        id: release.id,
        version: tagValue(release, 'version')?.trim() || release.created_at.toString(),
        createdAt: release.created_at,
        notes: release.content.trim(),
      },
      assets: found,
    }];
  });
}

/** The Linux apps `authors` publish with a Flatpak or an AppImage for `platform`, the most recently released first. */
export async function fetchFlatpakCatalog(authors: string[], platform: string, query: FlatpakQuery, signal?: AbortSignal): Promise<LinuxApp[]> {
  if (!authors.length) return [];
  const allowed = new Set(authors);
  const events = (await query(appFilters(authors, { '#f': [platform] }), signal)).filter((event) => allowed.has(event.pubkey));
  const apps = await withLinuxAssets(newestApps(events), platform, query, signal);
  return apps.sort((a, b) => b.release.createdAt - a.release.createdAt);
}

/** One app by its address, if it has a Flatpak or an AppImage for `platform`. */
export async function fetchFlatpakApp(
  address: { pubkey: string; identifier: string },
  platform: string,
  query: FlatpakQuery,
  signal?: AbortSignal,
): Promise<LinuxApp | null> {
  const events = (await query(addressFilters(address), signal)).filter((event) => event.pubkey === address.pubkey);
  const [app] = await withLinuxAssets(newestApps(events), platform, query, signal);
  return app ?? null;
}

/**
 * The ways an app installs here, the default first: those its release has
 * an asset for, of those this computer can install (`formats`).
 */
export function installFormats(app: LinuxApp, formats: readonly LinuxFormat[]): LinuxFormat[] {
  return LINUX_FORMATS.filter((format) => !!app.assets[format] && formats.includes(format));
}

/**
 * The way an app is (or would be) installed: as it is, else the default
 * here, else the first it has at all (to say what it is where nothing
 * installs it).
 */
export function chosenFormat(app: LinuxApp, formats: readonly LinuxFormat[], installed?: InstalledFlatpak): LinuxFormat {
  if (installed) return installed.format;
  return installFormats(app, formats)[0] ?? LINUX_FORMATS.find((format) => !!app.assets[format]) ?? 'flatpak';
}

/** What the main process needs to install an app's release, one way. */
export function installRequest(app: LinuxApp, format: LinuxFormat): FlatpakInstallRequest {
  const asset = app.assets[format];
  if (!asset) throw new Error(`${app.name} has no ${formatName(format)} for this computer`);
  return {
    appId: app.identifier,
    name: app.name,
    coordinate: flatpakCoordinate(app),
    publishedAt: app.release.createdAt,
    version: app.release.version,
    format,
    asset: { sha256: asset.sha256, size: asset.size, urls: asset.urls },
  };
}

/** Whether an installed app is behind the release `app` is at, the way it's installed. */
export function isOutdated(installed: InstalledFlatpak, app: LinuxApp): boolean {
  const asset = app.assets[installed.format];
  return !!asset && installed.sha256 !== asset.sha256 && installed.publishedAt < app.release.createdAt;
}

/** What a progress report says, for a button or the command line. */
export function progressLabel(progress: FlatpakProgress | undefined, updating = false): string {
  if (!progress) return updating ? 'Updating…' : 'Getting…';
  const pct = progress.percent === undefined ? '' : ` ${progress.percent}%`;
  switch (progress.phase) {
    case 'download':
      return `Downloading${pct}`;
    case 'import':
      return 'Checking…';
    case 'install':
      return `${updating ? 'Updating' : 'Installing'}${pct}`;
    case 'remove':
      return 'Removing…';
  }
}

/** Electron's IPC wrapper off an error, for the user. */
export function cleanFlatpakError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/, '');
}

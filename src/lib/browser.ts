/**
 * Typed access to the Web Browser bridge exposed by the Electron preload
 * (`window.dinos.browser`, see electron/preload.cjs + electron/main.mts).
 *
 * A browser tab that navigates to a host with an untrusted TLS certificate
 * (self-signed, or issued by a private/internal CA) has its load rejected by
 * Chromium. The main process surfaces the failure here so the Web Browser app
 * can show a "proceed anyway" interstitial. If the user proceeds, the app pins
 * the exact (host, fingerprint) pair in the main process - persisted across
 * restarts - and reloads the tab, which is then trusted.
 *
 * Also carries Chromium's find-in-page: the app sends queries for a tab's
 * WebContents id, and match results stream back via onFindResult.
 *
 * In a plain browser (`npm run dev:browser`) the bridge is absent; callers
 * must feature-detect via `getBrowserBridge()`.
 */

/**
 * A capability a site has to ask the user for. `background-sync` is an
 * installed nsite's periodic sync (electron/napp.mts); `clipboard` is reading
 * the clipboard from script (navigator.clipboard.read and readText).
 */
export type SiteCapability =
  | 'camera'
  | 'microphone'
  | 'geolocation'
  | 'notifications'
  | 'background-sync'
  | 'clipboard';

/** Details of a rejected TLS certificate for a browser tab. */
export interface CertificateErrorInfo {
  /** The tab guest's WebContents id (matches Tab.wcId). */
  wcId: number;
  /** The URL whose load was rejected. */
  url: string;
  /** The host that presented the untrusted certificate. */
  host: string;
  /** Chromium's error string (e.g. `net::ERR_CERT_AUTHORITY_INVALID`). */
  error: string;
  /** The certificate's fingerprint (the pinned identity). */
  fingerprint: string;
}

/**
 * A site (or a proxy) asking a tab to sign in with HTTP authentication
 * (Basic or Digest; electron/http-auth.mts). Its request waits until the user
 * signs in, or the tab goes elsewhere.
 */
export interface HttpAuthPrompt {
  id: number;
  /** The guest's WebContents id (matches Tab.wcId). */
  wcId: number;
  /** The address that asked. */
  url: string;
  /** The server or proxy asking, as host or host:port. */
  host: string;
  /** What the server calls the protected area, as it sent it: untrusted. */
  realm: string;
  /** 'basic', 'digest', ... */
  scheme: string;
  isProxy: boolean;
  /** Plain http with Basic: the password crosses the network readable. */
  insecure: boolean;
  /** The last username and password were turned down. */
  retry: boolean;
}

/**
 * A page's alert(), confirm() or prompt() (electron/page-dialogs.mts). The
 * page waits until the user answers, or the tab goes elsewhere.
 */
export interface PageDialog {
  id: number;
  /** The guest's WebContents id (matches Tab.wcId). */
  wcId: number;
  type: 'alert' | 'confirm' | 'prompt';
  /** The page's text: untrusted, shown as plain text. */
  message: string;
  /** prompt()'s default answer. */
  defaultValue: string;
  /** The address of the frame that asked. */
  url: string;
  /** A frame of another origin than the page asked. */
  embedded: boolean;
  /** The page has shown a dialog before, so this one may stop it showing more. */
  canSuppress: boolean;
}

/** A find-in-page match report for a browser tab. */
export interface FindResult {
  /** The searched tab guest's WebContents id (matches Tab.wcId). */
  wcId: number;
  /** Total matches for the current query. */
  matches: number;
  /** 1-based ordinal of the active match. */
  activeMatchOrdinal: number;
  /** Whether this is the last update for the current find request. */
  finalUpdate: boolean;
}

/** The lifecycle state of a browser download. */
export type DownloadState =
  | 'progressing'
  | 'completed'
  | 'cancelled'
  | 'interrupted';

/** A progress report for a file a browser tab is downloading to where the user chose. */
export interface DownloadInfo {
  /** Stable id for this download across its updates. */
  id: number;
  /** The initiating tab guest's WebContents id (matches Tab.wcId). */
  wcId: number;
  /** The download's source URL. */
  url: string;
  /** The final (de-duplicated) file name on disk. */
  filename: string;
  /** Absolute path the file is being saved to. */
  savePath: string;
  /** Current lifecycle state. */
  state: DownloadState;
  /** Bytes received so far. */
  receivedBytes: number;
  /** Total bytes, or 0 when the server didn't report a length. */
  totalBytes: number;
  /** Whether the download is currently paused. */
  paused?: boolean;
  /** A page's video, saved by Download Video (yt-dlp) rather than as a file. */
  video?: boolean;
  /** A page's video fetched for a share, into the share cache rather than ~/Downloads. */
  forShare?: boolean;
  /** Why it failed, for one that did ('interrupted'), when that's known. */
  error?: string;
}

/**
 * What Download Video saves: the best video, video no taller than a height
 * (smaller files), or just the sound, as an M4A. Main checks it against
 * its own list (electron/video-download.mts).
 */
export type VideoDownloadFormat = 'best' | '1080p' | '720p' | '480p' | 'audio';

/** The formats as the browser's menus list them, in order. */
export const VIDEO_DOWNLOAD_FORMATS: readonly { format: VideoDownloadFormat; label: string }[] = [
  { format: 'best', label: 'Best Quality' },
  { format: '1080p', label: 'Up to 1080p' },
  { format: '720p', label: 'Up to 720p' },
  { format: '480p', label: 'Up to 480p' },
  { format: 'audio', label: 'Audio Only' },
];

/** Options for a find-in-page query. */
export interface FindOptions {
  /** Search direction (default true = forward). */
  forward?: boolean;
  /** Continue the current search (Enter / Shift+Enter repeats). */
  findNext?: boolean;
  /** Case-sensitive search. */
  matchCase?: boolean;
}

export interface BrowserBridge {
  /** Subscribe to rejected-certificate reports. Returns an unsubscribe fn. */
  onCertificateError(callback: (info: CertificateErrorInfo) => void): () => void;
  /**
   * Pin a (host, fingerprint) pair as trusted, then reload the offending tab
   * (`wcId`) to `url` from the main process. Resolves once pinned.
   */
  trustCertificate(
    host: string,
    fingerprint: string,
    wcId: number,
    url: string,
  ): Promise<void>;
  /**
   * Subscribe to sign-in prompts for guests; `prompt` is null once one is
   * answered or dropped. Returns an unsubscribe fn.
   */
  onHttpAuth(callback: (update: { wcId: number; prompt: HttpAuthPrompt | null }) => void): () => void;
  /** The sign-in a guest is asking for now, or null. */
  httpAuthOf(wcId: number): Promise<HttpAuthPrompt | null>;
  /** Sign in to a waiting prompt; its request goes on with these. */
  answerHttpAuth(id: number, username: string, password: string): Promise<void>;
  /**
   * Subscribe to pages' alert(), confirm() and prompt(); `dialog` is null
   * once one is answered or dropped. Returns an unsubscribe fn.
   */
  onPageDialog(callback: (update: { wcId: number; dialog: PageDialog | null }) => void): () => void;
  /** The dialog a guest is showing now, or null. */
  pageDialogOf(wcId: number): Promise<PageDialog | null>;
  /** Answer a page's dialog; `suppress` stops the page showing more until it's left. */
  answerPageDialog(id: number, ok: boolean, value: string | null, suppress: boolean): Promise<void>;
  /**
   * Clear Chromium-side browsing data for the persistent browser session.
   * `cache` wipes the HTTP cache; `cookies` wipes cookies plus all site
   * storage (localStorage, IndexedDB, service workers, ...). The app's own
   * address-bar history is separate and cleared in-app. Resolves when done.
   */
  clearBrowsingData(options: {
    cache?: boolean;
    cookies?: boolean;
  }): Promise<void>;
  /**
   * Open a connection to `url`'s origin in the persistent browser session,
   * ahead of a likely navigation there. Never for private or Tor windows.
   */
  preconnect(url: string): void;
  /**
   * Tell main the search engine chosen (src/lib/searchEngine.ts), for a
   * page's right-click "Search … for": its name, and its results page with
   * `%s` where the query goes.
   */
  setSearchEngine(name: string, url: string): void;
  /**
   * Let tabs show a `file:` URL the user asked for, and the folder it's in:
   * tabs refuse every other local file. In the persistent session, or
   * (`isPrivate`) the private one. Call it just before loading the URL.
   */
  allowLocalFile(url: string, isPrivate: boolean): void;
  /**
   * Search a tab (`wcId`) for `text`. An empty text clears the highlight.
   * Match counts arrive via onFindResult.
   */
  findInPage(wcId: number, text: string, options?: FindOptions): Promise<void>;
  /** Clear a tab's find-in-page highlight (find bar closed). */
  stopFindInPage(wcId: number): Promise<void>;
  /** Subscribe to find-in-page match results. Returns an unsubscribe fn. */
  onFindResult(callback: (result: FindResult) => void): () => void;
  /**
   * Subscribe to files dropped on a tab (`wcId`) whose page didn't take
   * them, to open in tabs of their own. Returns an unsubscribe fn.
   */
  onFilesDropped(callback: (drop: { wcId: number; paths: string[] }) => void): () => void;
  /**
   * Subscribe to download progress for browser tabs. A download saves where
   * the user picks (or to ~/Downloads); updates arrive keyed by a stable
   * `id`, tagged with the initiating tab's `wcId`. Returns an unsubscribe fn.
   */
  onDownload(callback: (info: DownloadInfo) => void): () => void;
  /** Run a completed download that is a Windows program. */
  openDownload(savePath: string): Promise<'ran' | 'ask' | undefined>;
  /** The shelf no longer shows these downloads: their files can't be run from it. */
  forgetDownloads(ids: number[]): void;
  /** Whether a download asks where to save it, or goes straight to ~/Downloads. */
  getAskWhereToSave(): Promise<boolean>;
  setAskWhereToSave(ask: boolean): Promise<void>;
  /** Stop a download in flight; its last update arrives as 'cancelled'. */
  cancelDownload(id: number): Promise<void>;
  /**
   * Save the video (or audio) a tab's page plays (`wcId`), or any page's
   * (`url`), to ~/Downloads with yt-dlp, on any site it knows. Progress
   * arrives through onDownload like any download's. Resolves with its id;
   * a tab's that can't start resolves null and shows on its chip why, and a
   * `url`'s rejects instead. `forShare` saves it into a folder of its own in
   * the share cache (`~/.cache/din/shared/`), for the share sheet to hand on.
   */
  downloadVideo(request: ({ wcId: number } | { url: string }) & { format?: VideoDownloadFormat; forShare?: boolean }): Promise<number | null>;
  /**
   * Whether yt-dlp knows the page at `url` as one with a video (not a
   * playlist, like a profile or channel), from its address alone: one of
   * its site extractors claims it. No request is made; false without yt-dlp.
   */
  isVideoPage(url: string): Promise<boolean>;
  /**
   * Fetch the document of a did:web or did:plc (electron/did.mts): its
   * server's status and body, unread. Rejects when it can't be reached.
   */
  fetchDidDocument(did: string): Promise<{ status: number; body: string }>;
  /** Float a playing video from this tab or return it to the page. */
  setPictureInPicture(wcId: number, exit: boolean): Promise<boolean>;
  /**
   * What a site (`origin`, e.g. `https://meet.example`) has been allowed or
   * blocked. `isPrivate` reads the private window's answers instead.
   */
  getSiteInfo(origin: string, isPrivate: boolean): Promise<SiteInfo>;
  /** Allow or block a capability for a site, or forget the answer (null). */
  setSitePermission(
    origin: string,
    capability: SiteCapability,
    allow: boolean | null,
    isPrivate: boolean,
  ): Promise<void>;
  /**
   * Take back a device the user chose for a site in a device chooser (its
   * `key` in getSiteInfo's devices). Resolves false if the site didn't have it.
   */
  forgetSiteDevice(origin: string, key: string, isPrivate: boolean): Promise<boolean>;
  /**
   * Delete a site's cookies (its subdomains' too) and storage: localStorage,
   * IndexedDB, service workers, cache storage. Its permissions stay.
   */
  clearSiteData(origin: string, isPrivate: boolean): Promise<void>;
  /** Every site with a remembered answer for a capability (not private windows'). */
  /**
   * A website allowed to notify also comes with what it calls itself and its
   * icon (a data URL), as read from its web app manifest, when known.
   */
  listSitePermissions(
    capability: SiteCapability,
  ): Promise<{ origin: string; allow: boolean; name?: string | null; icon?: string | null }[]>;
  /** A remembered answer changed. Returns an unsubscribe fn. */
  onSitePermissionsChanged(callback: () => void): () => void;
}

/** What the address bar's site info shows about a site. */
export interface SiteInfo {
  /** Capabilities the user has answered for: true allowed, false blocked. */
  permissions: Partial<Record<SiteCapability, boolean>>;
  /** Whether the user chose to trust an invalid certificate for its host. */
  certificateException: boolean;
  /** Devices the user chose for it in a device chooser, until Din quits. */
  devices: SiteDevice[];
}

/** What kind of device a page asked for: WebHID, WebUSB or Web Serial. */
export type SiteDeviceType = 'hid' | 'usb' | 'serial';

/** A device the user gave a site in a device chooser. */
export interface SiteDevice {
  /** What it's forgotten by. */
  key: string;
  type: SiteDeviceType;
  name: string;
  /** Its vendor and product ids (`2dc8:3019`, `USB 2dc8:3019`) or port, or empty. */
  detail: string;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    browser?: BrowserBridge;
  }
}

/** The origin a page's permissions and data are filed under (as electron/main.mts's siteOriginOf). */
export function siteOriginOf(url: string): string | null {
  try {
    const { protocol, host } = new URL(url);
    return /^(https?|nsite):$/.test(protocol) && host ? `${protocol}//${host}` : null;
  } catch {
    return null;
  }
}

/** The browser bridge, or undefined when running outside the Electron shell. */
export function getBrowserBridge(): BrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.browser;
}

/**
 * Servers (electron/servers.mts): services that keep running on this
 * computer, run by rootless Podman under the user's systemd, so they start
 * with the computer and go on with Din closed.
 *
 * A server is a plain compose file or an Umbrel app. Compose files are
 * published on Nostr as NIP-82 apps whose release has a compose file asset
 * (`m application/vnd.docker.compose.file+yaml`, every image named by its
 * digest), found by the Servers app as the App Store finds Linux apps
 * (src/shared/serverApps.ts), and installed from the file whose hash the
 * publisher signed; the publisher's later releases are its updates. What
 * Din reads of one is what Compose already says: its `${VAR:?Label}`
 * variables are settings the user makes, a secret sourced from
 * `environment: VAR` is a value Din makes, its ports are on 127.0.0.1 (the
 * one named `web` its page), its named volumes folders of its own. Umbrel
 * apps (`umbrel-app.yml`, `docker-compose.yml`, `exports.sh`, `hooks/`,
 * `*.template`, `data/`) come from app stores, git repositories in
 * Umbrel's format, Umbrel's own first: installing one copies the app's
 * folder from the store, and it stays linked to the store for updates until
 * it's detached. A folder of the user's own, either kind, can be a server
 * too, run where it is. An app can be installed more than once when it
 * doesn't take fixed addresses or the host's network.
 *
 * What they serve is on this computer only (127.0.0.1).
 *
 * The desktop reaches it as `window.dinos.servers` (for `din servers`), the
 * Servers app as `din.system.servers` (the `servers` permission).
 */

/** What a server is doing, from its unit and its containers. */
export type ServerState =
  /** Nothing of it is running. */
  | 'stopped'
  /** Being brought up: images pulled or built, containers created. */
  | 'starting'
  | 'running'
  /** Up, but some of its containers have stopped or are restarting. */
  | 'degraded'
  | 'stopping'
  /** It couldn't be brought up (`error` says why). */
  | 'failed';

/** A port a container has published, as Podman reports it. */
export interface ContainerPort {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol: 'tcp' | 'udp';
}

/** One of a server's containers: a service of its compose project. */
export interface ServerContainer {
  id: string;
  name: string;
  /** Its service in docker-compose.yml. */
  service: string;
  image: string;
  /** Podman's: running, exited, created, paused, restarting… */
  state: string;
  /** Podman's description of it: “Up 3 minutes”, “Exited (1) 2 seconds ago”. */
  status: string;
  /** Its health check's verdict, where it has one. */
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  ports: ContainerPort[];
  startedAt: number | null;
}

/** Where a server installed from a store or from Nostr came from, and how it stands with it. */
export interface ServerSource {
  /** A store's app (Umbrel's format), or a release of an app on Nostr. */
  kind: 'store' | 'nostr';
  /** The store's address, or the app's NIP-82 coordinate (`32267:<pubkey>:<d>`). */
  store: string;
  /** Its id (its apps' ids start with it), null until it's been fetched. */
  storeId: string | null;
  storeName: string;
  /** The app's id in the store. */
  app: string;
  /** The version installed. */
  version: string | null;
  /** The store's version of it now; null when the store no longer has it, and for Nostr, where the Servers app finds it. */
  latest: string | null;
  /** The store has another version, and it's still linked to the store (Nostr's: the Servers app says). */
  updateAvailable: boolean;
  /** Unlinked from the store: it's updated only by hand. */
  detached: boolean;
  /** Its files differ from what the store brought, or its compose file from the one published (updating replaces them). */
  modified: boolean;
  /** The release on Nostr it's from. */
  nostr?: { pubkey: string; identifier: string; release: string; publishedAt: number; sha256: string };
}

/** A variable a server's compose file reads, which the user sets (`ServerPatch.settings`). */
export interface ServerSetting {
  name: string;
  /** What to call it: a required variable's message (`${VAR:?Label}`), else its name. */
  label: string;
  /** It must be set before the server can start. */
  required: boolean;
  /** Its default, where the file gives one (`${VAR:-default}`). */
  fallback: string | null;
  /** What the user set it to, or null. */
  value: string | null;
}

/**
 * A release of a server app on Nostr, as the Servers app found it (NIP-82:
 * the app, its newest release on `main`, and that release's compose file
 * asset, `m application/vnd.docker.compose.file+yaml`, all by its
 * publisher). Main fetches the file and checks it against `asset.sha256`.
 */
export interface NostrServerRelease {
  pubkey: string;
  /** The app's `d`. */
  identifier: string;
  name: string;
  summary: string | null;
  description: string | null;
  icon: string | null;
  website: string | null;
  repository: string | null;
  release: { id: string; version: string; createdAt: number };
  asset: { id: string; sha256: string; size: number; urls: string[] };
}

export interface ServerInfo {
  /** Its id: its folder's name, its compose project's and its unit's. The app's id (an app on Nostr's last part of it), or that with -2, -3… for another copy. */
  id: string;
  /** Its name: the user's for it, or its app's. */
  name: string;
  /** Its app's id: umbrel-app.yml's, or its `d` on Nostr. */
  app: string;
  tagline: string | null;
  description: string | null;
  category: string | null;
  version: string | null;
  developer: string | null;
  website: string | null;
  /** Its icon: an https URL, or a data: URL of one in its folder. */
  icon: string | null;
  /** Its app's folder: its files, or where a compose file of the user's is. */
  dir: string;
  /** The compose file of the user's it runs, where it is, or null. */
  file: string | null;
  /** The user's own, run in place: removing the server leaves its files. */
  local: boolean;
  /** The store or the release on Nostr it came from, or null for a folder of the user's own. */
  source: ServerSource | null;
  state: ServerState;
  /** What Din is doing to it, beyond starting and stopping it. */
  busy: 'installing' | 'updating' | 'removing' | null;
  containers: ServerContainer[];
  /** Its compose file's services, whether or not they're running. */
  services: string[];
  /** The port its web page is at on this computer: its app's, or one Din picked when that was taken. */
  port: number | null;
  /** Where to open it: http://localhost:<port>/<its path>. */
  url: string | null;
  /** Whether its port answers HTTP, asked while it runs. */
  web: boolean | null;
  /** What to sign in to it with, where its app says: a default, or its own password Din derived for it. */
  credentials: { username: string | null; password: string | null } | null;
  /** The apps it needs installed. */
  dependencies: string[];
  /** An Umbrel app, or a plain compose file. */
  format: 'umbrel' | 'compose';
  /** A compose file's settings (an Umbrel app has none): it doesn't start while a required one is unset. */
  settings: ServerSetting[];
  /** The secrets Din made a compose file (`secrets: { x: { environment: VAR } }`), by variable: an admin password the user signs in with, say. */
  secrets: { name: string; value: string }[];
  /** Whether it starts with the computer (its unit is enabled). */
  autostart: boolean;
  /**
   * What its compose file asks for that a server doesn't get without the
   * user's say-so (a privileged container, a folder outside its own, the
   * host's network), each in a sentence. It doesn't start while any is
   * unapproved.
   */
  risks: string[];
  /** Whether the user has allowed what `risks` lists, as it is now. */
  approved: boolean;
  /** Why it couldn't start, or why its files can't be read. */
  error: string | null;
}

/** An app store: a git repository in Umbrel's format. */
export interface StoreInfo {
  /** Its address: https://…, or nostr://… for one on Nostr. */
  url: string;
  /** From its umbrel-app-store.yml (or what Din knows of Umbrel's, which has none); null until it's fetched. */
  id: string | null;
  name: string;
  apps: number;
  commit: string | null;
  /** When its clone was last brought up to date. */
  fetchedAt: number | null;
  fetching: boolean;
  error: string | null;
}

/** An app in a store. */
export interface CatalogApp {
  /** Its store's address. */
  store: string;
  storeId: string;
  storeName: string;
  id: string;
  name: string;
  tagline: string | null;
  description: string | null;
  category: string | null;
  version: string | null;
  icon: string | null;
  /** Its screenshots. */
  gallery: string[];
  developer: string | null;
  website: string | null;
  repo: string | null;
  support: string | null;
  port: number | null;
  releaseNotes: string | null;
  /** The apps it needs installed first. */
  dependencies: string[];
  installSize: number | null;
  defaultUsername: string | null;
  defaultPassword: string | null;
  /** Whether it can be installed more than once. */
  copies: boolean;
  /** The servers installed from it. */
  installed: string[];
  /** For an app on Nostr (src/lib/serverApps.ts): its newest release, which installing it installs. */
  nostr?: NostrServerRelease;
  /** For an app on Nostr: its publisher's npub. */
  publisher?: string;
}

export interface ServersCatalog {
  stores: StoreInfo[];
  apps: CatalogApp[];
}

export interface ServersStatus {
  available: boolean;
  /** What's missing for servers to run here. */
  missing: string[];
  /** Whether what's missing is an optional feature (Linux containers) Din can install. */
  optionalFeature: boolean;
  /** Podman is there but doesn't work, in its words. */
  problem: string | null;
  /** Where servers' folders are (~/.local/share/din/servers). */
  dir: string;
  /** Whether servers go on running while nobody's signed in (systemd's lingering). */
  linger: boolean;
  /** This computer as NIP-82 names platforms (`linux-x86_64`), for which server apps' compose files run here. */
  platform: string;
}

export interface ServerStats {
  service: string;
  name: string;
  /** Of one core. */
  cpuPercent: number;
  memoryBytes: number;
  netInBytes: number;
  netOutBytes: number;
  pids: number;
}

/** An app to install: a store's (`store` and `app`), or a release on Nostr (`nostr`). */
export interface InstallRequest {
  /** The store's address. */
  store?: string;
  /** The app's id in it. */
  app?: string;
  nostr?: NostrServerRelease;
  /** A compose file's settings, by variable. */
  settings?: Record<string, string>;
  /** Install another copy of an app that's installed already. */
  copy?: boolean;
  /** A name of its own, rather than the app's. */
  name?: string;
  /** Start it with the computer (the default). */
  autostart?: boolean;
}

/** A compose file of the user's own to run as a server, where it is (its folder is where its relative paths are), or a folder, for its compose.yaml (or compose.yml, docker-compose.yml). */
export interface AddFileRequest {
  path: string;
  name?: string;
  autostart?: boolean;
}

/** A picture a server app's x-metadata names, in its folder, for publishing it. */
export interface PublishablePicture {
  name: string;
  mime: string;
  data: Uint8Array;
}

/** A compose file of the user's as publishing it on Nostr takes it (`din servers publish`). */
export interface PublishableServer {
  file: string;
  text: string;
  /** Why it can't be published, or null: an image not named by its digest, something built, a file beside it it reads. */
  problem: string | null;
  /** Its x-metadata's name, else compose's `name:`, else its file's. */
  name: string;
  /** Compose's `name:`, the project's id. */
  project: string | null;
  summary: string | null;
  description: string | null;
  categories: string[];
  url: string | null;
  repository: string | null;
  license: string | null;
  /** Its icon: an https URL, or a picture in its folder to upload. */
  icon: PublishablePicture | string | null;
  images: (PublishablePicture | string)[];
}

/** What can be changed of a server: its name, whether it starts with the computer, and a compose file's settings. */
export interface ServerPatch {
  name?: string;
  autostart?: boolean;
  /** Settings by variable; an empty value unsets one. */
  settings?: Record<string, string>;
}

export interface ServerUpdateOptions {
  /** Replace files changed since it was installed with the store's or the release's. */
  replaceChanges?: boolean;
  /** For a server from Nostr: the newer release to update it to. */
  nostr?: NostrServerRelease;
}

export interface ServerLogOptions {
  /** One service's, else all of them. */
  service?: string;
  /** How many lines at the end (200 if left out, at most 5000). */
  tail?: number;
}

export interface ServersBridge {
  status(): Promise<ServersStatus>;
  list(): Promise<ServerInfo[]>;
  /** The stores' apps. Stale stores are fetched in the background (`onCatalogChanged`), or now with `refresh`. */
  catalog(refresh?: boolean): Promise<ServersCatalog>;
  stores(): Promise<StoreInfo[]>;
  /** Add a store by its address, fetching it; refused if it isn't one. */
  addStore(url: string): Promise<StoreInfo[]>;
  removeStore(url: string): Promise<StoreInfo[]>;
  /** Install an app from a store: its folder copied, then brought up unless what it asks for needs approving. */
  install(request: InstallRequest): Promise<ServerInfo>;
  /** Run a folder of the user's own as a server, where it is. */
  addFile(request: AddFileRequest): Promise<ServerInfo>;
  /** A compose file of the user's, as `din servers publish` publishes it. */
  publishable(file: string): Promise<PublishableServer>;
  /** Bring it up, writing its unit; resolves once systemd has it starting. */
  start(id: string): Promise<ServerInfo>;
  stop(id: string): Promise<ServerInfo>;
  restart(id: string): Promise<ServerInfo>;
  /** The store's new version of it, or, for one that's not linked to a store or is current, its images pulled again. */
  update(id: string, options?: ServerUpdateOptions): Promise<ServerInfo>;
  /** Unlink it from its store: it's updated only by hand from then on. */
  detach(id: string): Promise<ServerInfo>;
  configure(id: string, patch: ServerPatch): Promise<ServerInfo>;
  /** Allow what its compose file asks for (`risks`), as it asks for it now. */
  approve(id: string): Promise<ServerInfo>;
  logs(id: string, options?: ServerLogOptions): Promise<string>;
  stats(id: string): Promise<ServerStats[]>;
  /** Take its containers down and its folder to the Trash; a folder of the user's own stays. */
  remove(id: string): Promise<void>;
  onChanged(callback: (servers: ServerInfo[]) => void): () => void;
  onCatalogChanged(callback: () => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    servers?: ServersBridge;
  }
}

/** The desktop's servers bridge, for `din servers`. */
export function getServersBridge(): ServersBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.servers;
}

/** An error from the bridge, without Electron's wrapping. */
export function cleanServersError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

export const SERVER_STATE_LABELS: Record<ServerState, string> = {
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  degraded: 'Partly running',
  stopping: 'Stopping…',
  failed: 'Couldn’t start',
};

/** What a server's state says in a line, with what Din is doing to it. */
export function serverStateLabel(server: Pick<ServerInfo, 'state' | 'busy' | 'risks' | 'approved' | 'settings'>): string {
  if (server.busy === 'installing') return 'Installing…';
  if (server.busy === 'updating') return 'Updating…';
  if (server.busy === 'removing') return 'Removing…';
  if (server.state === 'stopped' && needsSettings(server)) return 'Needs settings';
  if (server.state === 'stopped' && server.risks.length && !server.approved) return 'Needs your approval';
  return SERVER_STATE_LABELS[server.state];
}

/** The settings a server still needs before it can start. */
export function needsSettings(server: Pick<ServerInfo, 'settings'>): ServerSetting[] {
  return server.settings.filter((s) => s.required && !s.value);
}

/** Where it came from, in a few words: its store, or the folder it's run from. */
export function serverOrigin(server: Pick<ServerInfo, 'source' | 'local'>): string {
  if (server.source) return server.source.detached ? `From ${server.source.storeName}, detached` : `From ${server.source.storeName}`;
  return server.local ? 'A compose file of yours' : 'Made on this computer';
}

/**
 * Servers (electron/servers.mts): services that keep running on this
 * computer, in Umbrel's app format, run by rootless Podman under the user's
 * systemd, so they start with the computer and go on with Din closed.
 *
 * A server is an Umbrel app folder: `umbrel-app.yml` (its name, version,
 * port…), `docker-compose.yml`, and what else the app brings (`exports.sh`,
 * `hooks/`, `*.template` files, `data/`). Most come from app stores (git
 * repositories in Umbrel's format, Umbrel's own first, others added by
 * address, https or nostr://): installing one copies the app's folder from
 * the store, and it stays linked to the store for updates until it's
 * detached. A folder of the user's own can be a server too, run where it is.
 * An app can be installed more than once when it doesn't take fixed
 * addresses or the host's network.
 *
 * What they serve is on this computer only (127.0.0.1), at the app's port.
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

/** Where a server installed from a store came from, and how it stands with it. */
export interface ServerSource {
  /** The store's address. */
  store: string;
  /** Its id (its apps' ids start with it), null until it's been fetched. */
  storeId: string | null;
  storeName: string;
  /** The app's id in the store. */
  app: string;
  /** The version installed. */
  version: string | null;
  /** The store's version of it now; null when the store no longer has it. */
  latest: string | null;
  /** The store has another version, and it's still linked to the store. */
  updateAvailable: boolean;
  /** Unlinked from the store: it's updated only by hand. */
  detached: boolean;
  /** Its files differ from what the store brought (updating replaces them). */
  modified: boolean;
}

export interface ServerInfo {
  /** Its id: its folder's name, its compose project's and its unit's. The app's id, or the app's with -2, -3… for another copy. */
  id: string;
  /** Its name: the user's for it, or its app's. */
  name: string;
  /** Its app's id, from umbrel-app.yml. */
  app: string;
  tagline: string | null;
  description: string | null;
  category: string | null;
  version: string | null;
  developer: string | null;
  website: string | null;
  /** Its icon: an https URL, or a data: URL of one in its folder. */
  icon: string | null;
  /** Its folder. */
  dir: string;
  /** A folder of the user's own, run in place: removing the server leaves it. */
  local: boolean;
  /** The store it came from, or null for a folder of the user's own. */
  source: ServerSource | null;
  state: ServerState;
  /** What Din is doing to it, beyond starting and stopping it. */
  busy: 'installing' | 'updating' | 'removing' | null;
  containers: ServerContainer[];
  /** Its compose file's services, whether or not they're running. */
  services: string[];
  /** The port it's opened at on this computer: its app's, or one Din picked when that was taken. */
  port: number | null;
  /** Where to open it: http://localhost:<port>/<its path>. */
  url: string | null;
  /** Whether its port answers HTTP, asked while it runs. */
  web: boolean | null;
  /** What to sign in to it with, where its app says: a default, or its own password Din derived for it. */
  credentials: { username: string | null; password: string | null } | null;
  /** The apps it needs installed. */
  dependencies: string[];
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
  /** From its umbrel-app-store.yml; null until it's fetched. */
  id: string | null;
  name: string;
  /** Umbrel's own, which can't be removed. */
  official: boolean;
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
  /** Where servers' folders are (~/.local/share/din/servers/app-data). */
  dir: string;
  /** Whether servers go on running while nobody's signed in (systemd's lingering). */
  linger: boolean;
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

export interface InstallRequest {
  /** The store's address. */
  store: string;
  /** The app's id in it. */
  app: string;
  /** Install another copy of an app that's installed already. */
  copy?: boolean;
  /** A name of its own, rather than the app's. */
  name?: string;
  /** Start it with the computer (the default). */
  autostart?: boolean;
}

/** A folder of the user's own to run as a server, where it is: an Umbrel app, with umbrel-app.yml beside its docker-compose.yml. */
export interface AddFolderRequest {
  path: string;
  name?: string;
  autostart?: boolean;
}

/** What can be changed of a server: its name, and whether it starts with the computer. */
export interface ServerPatch {
  name?: string;
  autostart?: boolean;
}

export interface ServerUpdateOptions {
  /** Replace files changed since it was installed with the store's. */
  replaceChanges?: boolean;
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
  addFolder(request: AddFolderRequest): Promise<ServerInfo>;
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
export function serverStateLabel(server: Pick<ServerInfo, 'state' | 'busy' | 'risks' | 'approved'>): string {
  if (server.busy === 'installing') return 'Installing…';
  if (server.busy === 'updating') return 'Updating…';
  if (server.busy === 'removing') return 'Removing…';
  if (server.state === 'stopped' && server.risks.length && !server.approved) return 'Needs your approval';
  return SERVER_STATE_LABELS[server.state];
}

/** Where it came from, in a few words: its store, or the folder it's run from. */
export function serverOrigin(server: Pick<ServerInfo, 'source' | 'local'>): string {
  if (server.source) return server.source.detached ? `From ${server.source.storeName}, detached` : `From ${server.source.storeName}`;
  return server.local ? 'From a folder of yours' : 'Made on this computer';
}

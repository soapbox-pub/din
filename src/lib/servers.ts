/**
 * Servers (electron/servers.mts): services that keep running on this
 * computer, each a compose project in a folder of ~/Servers, run by rootless
 * Podman under the user's systemd, so they start with the computer and go on
 * with Din closed or restarted.
 *
 * A server's folder holds its `compose.yaml` (what runs: one container or
 * several, from images or built from a Containerfile beside it), `.env`
 * (its secrets, which `secret` fills in), `data/` (where its containers keep
 * what they store, by convention) and `server.json`, Din's own description
 * of it (`ServerConfig`). Din adds `.din/` with what it generates.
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

export interface ServerPort {
  /** Where it's published on this computer: 127.0.0.1, or 0.0.0.0 for the network. */
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol: 'tcp' | 'udp';
}

/** One of a server's containers: a service of its compose project. */
export interface ServerContainer {
  id: string;
  name: string;
  /** Its service in compose.yaml. */
  service: string;
  image: string;
  /** Podman's: running, exited, created, paused, restarting… */
  state: string;
  /** Podman's description of it: “Up 3 minutes”, “Exited (1) 2 seconds ago”. */
  status: string;
  /** Its health check's verdict, where it has one. */
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  ports: ServerPort[];
  startedAt: number | null;
}

/** The way into a server: the port of one of its services that people use. */
export interface ServerEntry {
  service: string;
  /** The port inside the container. */
  port: number;
  /** The port on this computer it's published on; Din picks one if it's left out. */
  hostPort?: number;
  /** Whether it's a web page (opened in the browser), or some other protocol (a game, a relay over TCP). */
  web: boolean;
  /** Where on it to open, for a web page: `/admin`. */
  path?: string;
}

/** Who can reach a server's way in: this computer alone, or other devices on the network too. */
export type ServerNetwork = 'local' | 'lan';

/** server.json: what Din knows of a server besides its compose file. */
export interface ServerConfig {
  name: string;
  /** What it is, in a line. */
  description: string;
  entry: ServerEntry | null;
  /** Whether it starts when the computer does. */
  autostart: boolean;
  network: ServerNetwork;
  created: number;
}

export interface ServerInfo {
  /** Its folder's name in ~/Servers, and its compose project's. */
  id: string;
  dir: string;
  config: ServerConfig;
  state: ServerState;
  /** What Din is doing to it, beyond starting and stopping it. */
  busy: 'updating' | 'removing' | null;
  containers: ServerContainer[];
  /** The services compose.yaml has, whether or not they're running. */
  services: string[];
  /** Its way in, on this computer: http://localhost:8080/, or localhost:25565. */
  url: string | null;
  /** Its way in from other devices, while it's on the network. */
  lanUrl: string | null;
  /**
   * What compose.yaml asks for that a server doesn't get without the user's
   * say-so (a privileged container, a folder outside its own, the host's
   * network), each in a sentence. It doesn't start while any is unapproved.
   */
  risks: string[];
  /** Whether the user has allowed what `risks` lists, as it is now. */
  approved: boolean;
  /** Why it couldn't start, or why its compose file can't be read. */
  error: string | null;
}

export interface ServersStatus {
  available: boolean;
  /** What's missing for servers to run here. */
  missing: string[];
  /** Whether what's missing is an optional feature (Linux containers) Din can install. */
  optionalFeature: boolean;
  /** Podman is there but doesn't work, in its words. */
  problem: string | null;
  /** ~/Servers. */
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

/** A new server: a compose file as it is, or one image Din writes one for. */
export type NewServer =
  | { name: string; description?: string; compose: string; entry?: ServerEntry | null; autostart?: boolean }
  | {
      name: string;
      description?: string;
      image: string;
      /** The port it serves on inside the container, its way in. */
      port?: number;
      web?: boolean;
      /** Folders in the container kept in the server's data/ folder: `/config`. */
      volumes?: string[];
      environment?: Record<string, string>;
      autostart?: boolean;
    };

export interface ServerLogOptions {
  /** One service's, else all of them. */
  service?: string;
  /** How many lines at the end (200 if left out, at most 5000). */
  tail?: number;
}

export interface ServersBridge {
  status(): Promise<ServersStatus>;
  list(): Promise<ServerInfo[]>;
  /** Makes its folder and starts it, unless its compose file needs approving. */
  create(server: NewServer): Promise<ServerInfo>;
  /** Bring it up, writing its unit; resolves once systemd has it starting. */
  start(id: string): Promise<ServerInfo>;
  stop(id: string): Promise<ServerInfo>;
  restart(id: string): Promise<ServerInfo>;
  /** Pull its images again, rebuild what it builds, and recreate what changed. */
  update(id: string): Promise<ServerInfo>;
  /** Change what server.json says; a running server is brought up again for a new way in or network. */
  configure(id: string, patch: Partial<Omit<ServerConfig, 'created'>>): Promise<ServerInfo>;
  /** Allow what its compose file asks for (`risks`), as it asks for it now. */
  approve(id: string): Promise<ServerInfo>;
  /** Its compose file's text. */
  compose(id: string): Promise<string>;
  /** Replace its compose file (checked first); a running server is brought up again with it. */
  saveCompose(id: string, text: string): Promise<ServerInfo>;
  /** Make a random secret in its .env under that name, unless it has one; resolves with whether it made one. */
  secret(id: string, name: string): Promise<boolean>;
  logs(id: string, options?: ServerLogOptions): Promise<string>;
  stats(id: string): Promise<ServerStats[]>;
  /** Take its containers and volumes down and move its folder to the Trash. */
  remove(id: string): Promise<void>;
  onChanged(callback: (servers: ServerInfo[]) => void): () => void;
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
  if (server.busy === 'updating') return 'Updating…';
  if (server.busy === 'removing') return 'Removing…';
  if (server.state === 'stopped' && server.risks.length && !server.approved) return 'Needs your approval';
  return SERVER_STATE_LABELS[server.state];
}

/** A folder name for a server's name: “My Relay” is my-relay. */
export function serverId(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
}

/**
 * Servers (electron/servers.mts): services that keep running on this
 * computer, each a compose project in a folder of ~/Servers, run by rootless
 * Podman under the user's systemd, so they start with the computer and go on
 * with Din closed or restarted.
 *
 * A server is nothing but its folder: `compose.yaml` (what runs: one
 * container or several, from images or built from a Containerfile beside
 * it), `.env` (its secrets, which `secret` fills in) and whatever its
 * containers keep there (`data/`, by convention). The folder's name is the
 * server's name, and gives its compose project its name as Docker Compose
 * does. The ports it publishes are how it's reached. What's this computer's
 * to decide (whether other devices may reach it, what's been allowed of its
 * compose file) Din keeps in its own state; whether it starts with the
 * computer is whether its unit is enabled.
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
  /** Its service in compose.yaml. */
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

/** A port compose.yaml publishes: how the server is reached. */
export interface ServerPort {
  service: string;
  containerPort: number;
  /** On this computer; null where compose.yaml leaves it to Podman and nothing's running to say which. */
  hostPort: number | null;
  protocol: 'tcp' | 'udp';
  /** Whether it answers HTTP, asked of it while it runs; null when that can't be told (it isn't up, or it's UDP). */
  web: boolean | null;
  /** How to reach it here: http://localhost:8080/, or localhost:25565. */
  url: string | null;
  /** How other devices reach it, while the server's on the network. */
  lanUrl: string | null;
}

/** Who can reach a server's ports: this computer alone, or other devices on the network too. */
export type ServerNetwork = 'local' | 'lan';

export interface ServerInfo {
  /** Its folder's name in ~/Servers, which is its name. */
  id: string;
  dir: string;
  /** Its compose project's name: compose.yaml's `name`, or the folder's, as Docker Compose makes it. */
  project: string;
  state: ServerState;
  /** What Din is doing to it, beyond starting and stopping it. */
  busy: 'updating' | 'removing' | 'renaming' | null;
  containers: ServerContainer[];
  /** The services compose.yaml has, whether or not they're running. */
  services: string[];
  ports: ServerPort[];
  network: ServerNetwork;
  /** Whether it starts with the computer (its unit is enabled). */
  autostart: boolean;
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

/** A new server, by its folder's name: a compose file as it is, or one image Din writes one for. */
export type NewServer =
  | { name: string; compose: string; autostart?: boolean }
  | {
      name: string;
      image: string;
      /** The port it serves on inside the container, published on a free port here. */
      port?: number;
      /** Folders in the container kept in the server's data/ folder: `/config`. */
      volumes?: string[];
      environment?: Record<string, string>;
      autostart?: boolean;
    };

/** What can be changed of a server: its name (its folder's, so a rename), starting with the computer, and its network. */
export interface ServerPatch {
  name?: string;
  autostart?: boolean;
  network?: ServerNetwork;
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
  /** Makes its folder and starts it, unless its compose file needs approving. */
  create(server: NewServer): Promise<ServerInfo>;
  /** Bring it up, writing its unit; resolves once systemd has it starting. */
  start(id: string): Promise<ServerInfo>;
  stop(id: string): Promise<ServerInfo>;
  restart(id: string): Promise<ServerInfo>;
  /** Pull its images again, rebuild what it builds, and recreate what changed. */
  update(id: string): Promise<ServerInfo>;
  /** Rename it (its folder), start it with the computer or not, or change who can reach it; resolves with it as it is after. */
  configure(id: string, patch: ServerPatch): Promise<ServerInfo>;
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
  if (server.busy === 'renaming') return 'Renaming…';
  if (server.state === 'stopped' && server.risks.length && !server.approved) return 'Needs your approval';
  return SERVER_STATE_LABELS[server.state];
}

/** The port to open a server at: the first that answers HTTP. */
export function webPort(server: Pick<ServerInfo, 'ports'>): ServerPort | null {
  return server.ports.find((p) => p.web && p.url) ?? null;
}

/** Why a folder name can't be a server's, or null if it can. */
export function serverNameProblem(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'A server needs a name.';
  if (trimmed.length > 64) return 'A name is at most 64 characters.';
  if (trimmed.includes('/')) return 'A name can’t have a slash in it.';
  if (trimmed.startsWith('.')) return 'A name can’t start with a dot.';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return 'A name can’t have control characters.';
  if (!composeProjectName(trimmed)) return 'A name needs a letter or a digit in it.';
  return null;
}

/**
 * The compose project name Docker Compose makes of a folder's name:
 * lowercased, with everything but letters, digits, `-` and `_` dropped, and
 * no `-` or `_` to start (compose-go's NormalizeProjectName).
 */
export function composeProjectName(folder: string): string {
  return folder
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .replace(/^[-_]+/, '');
}

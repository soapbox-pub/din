// Servers that are a plain compose file (servers.mts): one published on
// Nostr as a NIP-82 asset (`m application/vnd.docker.compose.file+yaml`), or
// a folder of the user's with a compose file and no umbrel-app.yml. Nothing
// in the file is Din's own: Din reads what the Compose Specification already
// says, by a few conventions.
//
//   Settings    every ${VAR} the file reads. ${VAR:?Label} must be set (its
//               message is its label); ${VAR:-default} may be, and has a
//               default. The user sets them; nothing else is given.
//   Secrets     a top-level secret whose source is `environment: VAR`: Din
//               makes VAR a random value once, kept in the server's
//               secrets/ folder, which the file's services read at
//               /run/secrets/<name>, or as ${VAR}.
//   Ports       every published port is on 127.0.0.1, at a port Din picks
//               (the file's own `published` where it's free) and keeps. The
//               web page is the port named `web`, else the first whose
//               `app_protocol` is http or https, else the first TCP port.
//   Volumes     each named volume is a folder of the server's, volumes/<name>
//               (a bind with the local driver, which Podman fills from the
//               image as it does a volume of its own).
//
// What a file asks for beyond that (privileges, the host's network, folders
// outside its own) is approved as an Umbrel app's is. One from Nostr names
// each image by its digest and builds nothing, so the hash its publisher
// signed is everything it runs.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

export const COMPOSE_MIME = 'application/vnd.docker.compose.file+yaml';

/** The file a server from Nostr keeps its published compose file in. */
export const NOSTR_COMPOSE_FILE = 'compose.yml';

/** The most a published compose file may be. */
export const MAX_COMPOSE_BYTES = 1024 * 1024;

type Json = Record<string, unknown>;

/** A variable a compose file reads, and what the file says of it. */
export interface ComposeVariable {
  name: string;
  /** Its label: a required variable's message, else its name. */
  label: string;
  required: boolean;
  /** Its default, where the file gives one. */
  fallback: string | null;
  /** A secret's source: Din makes its value. */
  secret: boolean;
}

const VARIABLE = /\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])((?:[^}\\]|\\.)*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * What a compose file says of the app it is, for the Servers app: its
 * top-level `x-metadata`, its fields named after a NIP-82 app's tags.
 * Values of the wrong type are ignored; a relative icon or image is the
 * folder's, which the caller checks.
 */
export interface ComposeMetadata {
  name?: string;
  summary?: string;
  description?: string;
  icon?: string;
  images?: string[];
  categories?: string[];
  url?: string;
  repository?: string;
  license?: string;
}

const field = (v: unknown, max = 512): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const texts = (v: unknown): string[] | undefined => {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? [v] : []).map((x) => field(x)).filter((x): x is string => !!x);
  return list.length ? [...new Set(list)].slice(0, 16) : undefined;
};

export function composeMetadata(doc: Json | null): ComposeMetadata {
  const own = doc && typeof doc['x-metadata'] === 'object' && doc['x-metadata'] && !Array.isArray(doc['x-metadata']) ? (doc['x-metadata'] as Json) : {};
  const out: ComposeMetadata = {
    name: field(own.name, 128),
    summary: field(own.summary),
    description: field(own.description, 20_000),
    icon: field(own.icon),
    images: texts(own.images),
    categories: texts(own.categories),
    url: field(own.url),
    repository: field(own.repository),
    license: field(own.license, 64),
  };
  for (const key of Object.keys(out) as (keyof ComposeMetadata)[]) if (out[key] === undefined) delete out[key];
  return out;
}

/** The variables a compose file reads, in the order it first reads them, and those its secrets come from. */
export function composeVariables(text: string, doc: Json | null): ComposeVariable[] {
  const secrets = secretVariables(doc);
  const found = new Map<string, ComposeVariable>();
  for (const m of text.matchAll(VARIABLE)) {
    if (m[0] === '$$') continue;
    const name = m[1] ?? m[4];
    const op = m[2] ?? '';
    const arg = (m[3] ?? '').trim();
    const seen = found.get(name) ?? { name, label: name, required: false, fallback: null, secret: secrets.has(name) };
    if (op === ':?' || op === '?') {
      seen.required = true;
      if (arg) seen.label = arg;
    } else if ((op === ':-' || op === '-') && seen.fallback === null) {
      seen.fallback = arg;
    }
    found.set(name, seen);
  }
  for (const name of secrets) if (!found.has(name)) found.set(name, { name, label: name, required: false, fallback: null, secret: true });
  return [...found.values()];
}

/** The variables the file's top-level secrets are made from (`environment: VAR`). */
export function secretVariables(doc: Json | null): Set<string> {
  const out = new Set<string>();
  const secrets = doc?.secrets;
  if (!secrets || typeof secrets !== 'object') return out;
  for (const value of Object.values(secrets as Record<string, unknown>)) {
    const env = value && typeof value === 'object' ? (value as Json).environment : undefined;
    if (typeof env === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(env)) out.add(env);
  }
  return out;
}

/** Why a compose file from Nostr can't be run as it was signed, or null: an image not named by its digest, or something built. */
export function unpinned(doc: Json): string | null {
  const services = doc.services;
  if (!services || typeof services !== 'object' || !Object.keys(services).length) return 'It has no services.';
  for (const [name, s] of Object.entries(services as Record<string, Json | null>)) {
    if (!s || typeof s !== 'object') return `Its service “${name}” is empty.`;
    if (s.build !== undefined) return `Its service “${name}” is built, which a published server can’t be: what it runs must be named by its digest.`;
    if (typeof s.image !== 'string' || !/@sha256:[0-9a-f]{64}$/.test(s.image)) return `Its service “${name}” doesn’t name its image by its digest (image@sha256:…).`;
  }
  return null;
}

/**
 * Why a compose file can't be published on its own, or null: what it reads
 * from files beside it (a relative bind, an env_file, a config or secret
 * from a file, another file it extends or includes), which a published file
 * doesn't have.
 */
export function standalone(doc: Json): string | null {
  const relative = (p: unknown) => typeof p === 'string' && /^\.\.?(\/|$)/.test(p);
  if (doc.include !== undefined) return 'It includes other compose files.';
  for (const kind of ['configs', 'secrets'] as const) {
    const top = doc[kind];
    if (!top || typeof top !== 'object') continue;
    for (const [name, c] of Object.entries(top as Record<string, Json | null>)) {
      if (c && typeof c === 'object' && c.file !== undefined) return `Its ${kind === 'configs' ? 'config' : 'secret'} “${name}” is a file beside it (use ${kind === 'configs' ? '`content:`' : '`environment:`'} instead).`;
    }
  }
  const services = doc.services && typeof doc.services === 'object' ? (doc.services as Record<string, Json | null>) : {};
  for (const [name, s] of Object.entries(services)) {
    if (!s || typeof s !== 'object') continue;
    if (s.env_file !== undefined) return `Its service “${name}” reads an env_file beside it.`;
    if (s.extends && typeof s.extends === 'object' && (s.extends as Json).file !== undefined) return `Its service “${name}” extends another file.`;
    for (const v of Array.isArray(s.volumes) ? s.volumes : []) {
      const source = typeof v === 'string' ? v.split(':')[0] : v && typeof v === 'object' ? (v as Json).source : null;
      if (relative(source)) return `Its service “${name}” binds ${String(source)}, a folder beside it (use a named volume instead).`;
    }
  }
  return null;
}

/** Whether a compose file can run more than once on a computer: not with fixed addresses, the host's network or container names of its own. */
export function composeCopies(text: string): boolean {
  return !/ipv4_address|ipv6_address|network_mode:\s*["']?host|container_name\s*:/.test(text);
}

/** A port a service publishes, as Din reads it. */
export interface ComposePort {
  service: string;
  target: number;
  protocol: 'tcp' | 'udp';
  /** The port the file asks for on this computer, if it says. */
  published: number | null;
  name: string | null;
  appProtocol: string | null;
}

/** The key a port's place on this computer is kept by. */
export const portKey = (p: Pick<ComposePort, 'service' | 'target' | 'protocol'>): string => `${p.service}/${p.target}/${p.protocol}`;

/** One of a service's ports, or null for a range or one Din can't read (left as it is, on 127.0.0.1). */
export function readPort(service: string, entry: unknown, interpolate: (s: string) => string): ComposePort | null {
  if (entry && typeof entry === 'object') {
    const e = entry as Json;
    const target = Number(typeof e.target === 'string' ? interpolate(e.target) : e.target);
    if (!Number.isInteger(target) || target <= 0 || target > 65535) return null;
    const published = Number(typeof e.published === 'string' ? interpolate(e.published) : e.published);
    return {
      service,
      target,
      protocol: e.protocol === 'udp' ? 'udp' : 'tcp',
      published: Number.isInteger(published) && published > 0 && published < 65536 ? published : null,
      name: typeof e.name === 'string' ? e.name : null,
      appProtocol: typeof e.app_protocol === 'string' ? e.app_protocol.toLowerCase() : null,
    };
  }
  const text = interpolate(String(entry));
  const [spec, proto] = text.split('/');
  const parts = spec.split(':');
  const targetText = parts[parts.length - 1];
  const publishedText = parts.length >= 2 ? parts[parts.length - 2] : '';
  if (!/^\d+$/.test(targetText) || (publishedText && !/^\d+$/.test(publishedText))) return null;
  const target = Number(targetText);
  const published = publishedText ? Number(publishedText) : null;
  if (target <= 0 || target > 65535) return null;
  return { service, target, protocol: proto === 'udp' ? 'udp' : 'tcp', published: published && published < 65536 ? published : null, name: null, appProtocol: null };
}

/** The port its web page is on: the one named `web`, else the first that says it's http, else the first TCP one. */
export function webPort(ports: ComposePort[]): ComposePort | null {
  const tcp = ports.filter((p) => p.protocol === 'tcp');
  return (
    tcp.find((p) => p.name === 'web') ??
    tcp.find((p) => p.appProtocol === 'http' || p.appProtocol === 'https') ??
    tcp[0] ??
    null
  );
}

/** A port written for Podman: on 127.0.0.1, at the port Din keeps for it. */
export function publishedPort(p: ComposePort, host: number): Json {
  return {
    target: p.target,
    published: String(host),
    host_ip: '127.0.0.1',
    protocol: p.protocol,
    ...(p.name ? { name: p.name } : {}),
    ...(p.appProtocol ? { app_protocol: p.appProtocol } : {}),
  };
}

/**
 * The file's named volumes made folders of the server's, `dir(name)`: each
 * that says nothing of where it is (no driver, options, name of its own, or
 * external) becomes a bind of the local driver. The others are left, and
 * approved by what they say.
 */
export function bindVolumes(doc: Json, dir: (name: string) => string): string[] {
  const volumes = doc.volumes;
  if (!volumes || typeof volumes !== 'object') return [];
  const made: string[] = [];
  for (const [name, raw] of Object.entries(volumes as Record<string, unknown>)) {
    const v = (raw && typeof raw === 'object' ? raw : {}) as Json;
    if (v.external || v.driver || v.driver_opts || v.name) continue;
    (volumes as Json)[name] = { ...v, driver: 'local', driver_opts: { type: 'none', o: 'bind', device: dir(name) } };
    made.push(name);
  }
  return made;
}

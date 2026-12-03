import type { NostrEvent, NostrFilter, NostrSigner } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';

import { canonicalNsiteUrl, NSITE_NAMED_KIND, NSITE_ROOT_KIND, pubkeyToBase36 } from '@/lib/nsite';
import type { NsitePublishBridge, ScanResult, ScannedFile, UploadTask } from '@/lib/nsitePublishBridge';

/**
 * Publishing a folder as an nsite (NIP-5A), the desktop's half, for
 * `din nsite`: the manifest (kind 15128 for the account's root site, 35128
 * for a named one) and its aggregate hash, snapshots (kind 5128), deletions,
 * and the steps of a publish. The files are walked, hashed and uploaded in
 * the main process (electron/nsite-publish.mts); here they're only hashes.
 *
 * The manifest is signed only once every file is on at least one server, so
 * a failed publish never points the site at files nobody has.
 */

export const NSITE_SNAPSHOT_KIND = 5128;
const AUTH_KIND = 24242;
/** Blobs one upload authorization covers: one signature per file would be hundreds for a big site. */
const AUTH_BATCH = 20;
/** How long an upload authorization lasts, long enough for a slow upload. */
const AUTH_LIFETIME_S = 3600;
/** The path NIP-5A hosts serve when nothing else matches. */
export const NOT_FOUND_PATH = '/404.html';
export const DEFAULT_GATEWAY = 'nsite.lol';

/** NIP-5A's site name: one DNS label beside the 50-character pubkey. */
const IDENTIFIER = /^[a-z0-9-]{1,13}$/;
/** Tags a publish writes itself, which --tag can't set. */
const RESERVED_TAGS = new Set(['d', 'path', 'x', 'a', 'A', 'server', 'title', 'description', 'source', 'app']);

type EventTemplate = Parameters<NostrSigner['signEvent']>[0];

export interface ManifestPath {
  path: string;
  sha256: string;
}

/** What a relay answered to an event. */
export interface RelayAnswer {
  url: string;
  ok: boolean;
  error?: string;
}

/** Why a name can't be a site's, or null when it can. */
export function identifierProblem(name: string): string | null {
  if (!IDENTIFIER.test(name) || name.endsWith('-')) {
    return `“${name}” can’t be a site’s name: 1 to 13 of a-z, 0-9 and -, not ending in - (it has to fit in one DNS label beside the pubkey)`;
  }
  return null;
}

/** Why a tag given with --tag can't be published, or null. */
export function extraTagProblem(name: string): string | null {
  if (!name || /\s/.test(name)) return `“${name}” isn’t a tag name`;
  if (RESERVED_TAGS.has(name)) return `The ${name} tag is written by its own flag, or by publishing itself`;
  return null;
}

/** A --tag argument, `name=value`, as a tag: the value is everything after the first `=`. */
export function parseExtraTag(raw: string): string[] {
  const at = raw.indexOf('=');
  if (at <= 0) throw new Error(`--tag takes name=value, not ${raw}`);
  const tag = [raw.slice(0, at).trim(), raw.slice(at + 1)];
  const problem = extraTagProblem(tag[0]);
  if (problem) throw new Error(problem);
  return tag;
}

/**
 * An `app` tag's address from an naddr or `kind:pubkey:d`, with its relay
 * hint: NIP-5A's reference to an app descriptor the site is part of.
 */
export function appTag(raw: string, relay: string | undefined): string[] {
  let coordinate = raw.trim();
  let hint = relay;
  if (coordinate.startsWith('nostr:')) coordinate = coordinate.slice(6);
  if (coordinate.startsWith('naddr1')) {
    const decoded = nip19.decode(coordinate);
    if (decoded.type !== 'naddr') throw new Error(`${raw} isn’t an naddr`);
    coordinate = `${decoded.data.kind}:${decoded.data.pubkey}:${decoded.data.identifier}`;
    hint ??= decoded.data.relays?.[0];
  }
  if (!/^\d+:[0-9a-f]{64}:.*$/.test(coordinate)) throw new Error(`--app takes an naddr or kind:pubkey:d, not ${raw}`);
  return hint ? ['app', coordinate, hint] : ['app', coordinate];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** NIP-5A's aggregate hash: the sorted `<sha256> <path>\n` lines of the path tags, hashed. */
export function aggregateHash(paths: ManifestPath[]): Promise<string> {
  return sha256Hex(paths.map(({ path, sha256 }) => `${sha256} ${path}\n`).sort().join(''));
}

/** A manifest's paths and the hash served at each. */
export function manifestPaths(event: NostrEvent): Map<string, string> {
  const paths = new Map<string, string>();
  for (const [name, path, sha256] of event.tags) {
    if (name === 'path' && path && sha256) paths.set(path.startsWith('/') ? path : `/${path}`, sha256.toLowerCase());
  }
  return paths;
}

export interface ManifestOptions {
  paths: ManifestPath[];
  /** The site's name, or nothing for the account's root site. */
  identifier?: string;
  servers?: string[];
  title?: string;
  description?: string;
  source?: string;
  /** `app` tags, as appTag gives them. */
  apps?: string[][];
  /** Anything else, as parseExtraTag gives them. */
  tags?: string[][];
}

/** The event that is the site. */
export async function buildManifest(options: ManifestOptions): Promise<EventTemplate> {
  const tags: string[][] = [];
  if (options.identifier) tags.push(['d', options.identifier]);
  for (const { path, sha256 } of options.paths) tags.push(['path', path, sha256]);
  tags.push(['x', await aggregateHash(options.paths), 'aggregate']);
  for (const server of options.servers ?? []) tags.push(['server', server]);
  if (options.title) tags.push(['title', options.title]);
  if (options.description) tags.push(['description', options.description]);
  if (options.source) tags.push(['source', options.source]);
  for (const app of options.apps ?? []) tags.push(app);
  for (const tag of options.tags ?? []) tags.push(tag);
  return {
    kind: options.identifier ? NSITE_NAMED_KIND : NSITE_ROOT_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: '',
  };
}

/** Whether a published manifest already says what a new one would: the same tags, in any order. */
export function sameManifest(published: NostrEvent, template: EventTemplate): boolean {
  if (published.kind !== template.kind || published.content !== template.content) return false;
  const key = (tags: string[][]) => tags.map((t) => t.join('\u0000')).sort().join('\u0001');
  return key(published.tags) === key(template.tags);
}

/** Tags a snapshot carries from the site it captures, so its files can still be found once the site moves on. */
const CARRIED_TAGS = new Set(['server', 'title', 'description', 'source', 'app']);

/**
 * A snapshot of a published manifest (kind 5128): its path tags and aggregate
 * `x` copied as they are, as NIP-5A requires, an `a` to the site, and its `A`
 * if it's a copy.
 */
export async function buildSnapshot(manifest: NostrEvent): Promise<EventTemplate> {
  const paths = manifest.tags.filter(([name, path, sha256]) => name === 'path' && path && sha256);
  if (!paths.length) throw new Error('That site publishes no files, so there’s no version to keep');
  const d = manifest.kind === NSITE_NAMED_KIND ? (manifest.tags.find(([n]) => n === 'd')?.[1] ?? '') : '';
  const tags: string[][] = [['a', `${manifest.kind}:${manifest.pubkey}:${d}`]];
  const origin = manifest.tags.find(([n]) => n === 'A');
  if (origin) tags.push([...origin]);
  for (const tag of paths) tags.push([...tag]);
  const aggregate = manifest.tags.find(([n, , marker]) => n === 'x' && marker === 'aggregate');
  tags.push(aggregate
    ? [...aggregate]
    : ['x', await aggregateHash(paths.map(([, path, sha256]) => ({ path, sha256 }))), 'aggregate']);
  for (const tag of manifest.tags) if (CARRIED_TAGS.has(tag[0])) tags.push([...tag]);
  return { kind: NSITE_SNAPSHOT_KIND, created_at: Math.floor(Date.now() / 1000), tags, content: '' };
}

/** A NIP-09 deletion of a site: its address, and the manifest that's up now. */
export function buildDeletion(pubkey: string, identifier: string | undefined, manifest: NostrEvent | undefined): EventTemplate {
  const kind = identifier ? NSITE_NAMED_KIND : NSITE_ROOT_KIND;
  return {
    kind: 5,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['a', `${kind}:${pubkey}:${identifier ?? ''}`],
      ...(manifest ? [['e', manifest.id]] : []),
      ['k', String(kind)],
    ],
    content: identifier ? `Deleted the site ${identifier}` : 'Deleted the root site',
  };
}

/** The 32 bytes of a pubkey or event id as the 50 base36 characters a gateway label uses. */
function base36(hex: string): string {
  return pubkeyToBase36(hex);
}

/** The site's canonical host: `npub1…`, or `<pubkeyB36><d>`. */
export function siteHost(pubkey: string, identifier: string | undefined): string {
  return identifier ? `${base36(pubkey)}${identifier}` : nip19.npubEncode(pubkey);
}

/** Where a gateway serves the site. */
export function gatewayUrl(pubkey: string, identifier: string | undefined, gateway = DEFAULT_GATEWAY): string {
  return `https://${siteHost(pubkey, identifier)}.${gateway}/`;
}

/** Where Din opens the site. */
export function nsiteUrl(pubkey: string, identifier: string | undefined): string {
  return canonicalNsiteUrl(pubkey, identifier ?? null, '/');
}

/** Where a gateway serves a snapshot: its own event id, which never moves on. */
export function snapshotUrl(id: string, gateway = DEFAULT_GATEWAY): string {
  return `https://v${base36(id)}.${gateway}/`;
}

/** The filter for a site's manifest. */
export function manifestFilter(pubkey: string, identifier: string | undefined): NostrFilter {
  return identifier
    ? { kinds: [NSITE_NAMED_KIND], authors: [pubkey], '#d': [identifier], limit: 1 }
    : { kinds: [NSITE_ROOT_KIND], authors: [pubkey], limit: 1 };
}

/** The newest of what relays gave for a site, checked to be its author's and its own. */
export function newestManifest(events: NostrEvent[], pubkey: string, identifier: string | undefined): NostrEvent | undefined {
  return events
    .filter((e) => e.pubkey === pubkey && (identifier
      ? e.kind === NSITE_NAMED_KIND && e.tags.some(([n, v]) => n === 'd' && v === identifier)
      : e.kind === NSITE_ROOT_KIND))
    .sort((a, b) => b.created_at - a.created_at)[0];
}

// ---------------------------------------------------------------------------
// Publishing
// ---------------------------------------------------------------------------

export interface NsitePublishDeps {
  bridge: NsitePublishBridge;
  signer: NostrSigner;
  pubkey: string;
  /** Ask these relays for events. */
  query(relays: string[], filters: NostrFilter[]): Promise<NostrEvent[]>;
  /** Send a signed event to these relays, saying what each answered. */
  broadcast(event: NostrEvent, relays: string[]): Promise<RelayAnswer[]>;
  progress?(text: string, percent?: number): void;
}

export interface PublishPlan {
  scan: ScanResult;
  identifier?: string;
  servers: string[];
  relays: string[];
  /** The paths the manifest will name, the fallback's /404.html among them. */
  paths: ManifestPath[];
  manifest: EventTemplate;
  /** What's published there now, if anything. */
  published?: NostrEvent;
  /** Whether the manifest says just what the published one does. */
  unchanged: boolean;
}

export interface PlanOptions {
  identifier?: string;
  servers: string[];
  relays: string[];
  fallback?: string;
  title?: string;
  description?: string;
  source?: string;
  apps?: string[][];
  tags?: string[][];
}

/** The paths a site will serve: its files, and a fallback copied to /404.html. */
export function sitePaths(files: ScannedFile[], fallback: string | undefined): ManifestPath[] {
  const paths = files.map(({ path, sha256 }) => ({ path, sha256 }));
  if (!fallback) return paths;
  const wanted = fallback.startsWith('/') ? fallback : `/${fallback}`;
  const file = files.find(({ path }) => path === wanted);
  if (!file) throw new Error(`The site has no ${wanted} to fall back to (--fallback names one of its files, /index.html say)`);
  if (!paths.some(({ path }) => path === NOT_FOUND_PATH)) paths.push({ path: NOT_FOUND_PATH, sha256: file.sha256 });
  return paths;
}

/** Work out a publish without signing or uploading anything: what `--dry-run` shows, and what `publish` then does. */
export async function planPublish(scan: ScanResult, options: PlanOptions, deps: Pick<NsitePublishDeps, 'query' | 'pubkey' | 'progress'>): Promise<PublishPlan> {
  if (!scan.files.length) {
    throw new Error(`There are no files to publish in ${scan.root}: it’s empty, or everything in it is ignored`);
  }
  if (!options.servers.length) throw new Error('There are no Blossom servers to upload to: add some in Settings → Nostr & Storage, or pass --server');
  if (!options.relays.length) throw new Error('There are no relays to publish to: add some in Settings → Nostr & Storage, or pass --relay');
  const paths = sitePaths(scan.files, options.fallback);
  deps.progress?.('Looking for what’s published there now');
  const events = await deps.query(options.relays, [manifestFilter(deps.pubkey, options.identifier)]).catch(() => []);
  const published = newestManifest(events, deps.pubkey, options.identifier);
  const manifest = await buildManifest({ ...options, paths });
  return {
    scan,
    identifier: options.identifier,
    servers: options.servers,
    relays: options.relays,
    paths,
    manifest,
    published,
    unchanged: !!published && sameManifest(published, manifest),
  };
}

export interface PublishOutcome {
  event: NostrEvent;
  /** Whether a new manifest was signed; an unchanged site is only sent again. */
  changed: boolean;
  uploaded: number;
  /** Blobs every server already had. */
  alreadyThere: number;
  /** Uploads that failed, with every file still on some server. */
  problems: { server: string; error: string; files: number }[];
  relays: RelayAnswer[];
  snapshot?: { event: NostrEvent; relays: RelayAnswer[] };
}

/** One upload authorization (BUD-11) for some blobs, as an `Authorization` header. */
async function authorization(signer: NostrSigner, hashes: string[]): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const event = await signer.signEvent({
    kind: AUTH_KIND,
    created_at: now,
    tags: [['t', 'upload'], ...hashes.map((h) => ['x', h]), ['expiration', String(now + AUTH_LIFETIME_S)]],
    content: hashes.length === 1 ? 'Upload a file of a site' : `Upload ${hashes.length} files of a site`,
  });
  const bytes = new TextEncoder().encode(JSON.stringify(event));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Nostr ${btoa(binary)}`;
}

function withProgress<T>(bridge: NsitePublishBridge, job: string, report: (done: number, total: number) => void, work: () => Promise<T>): Promise<T> {
  const off = bridge.onProgress((p) => {
    if (p.job === job) report(p.done, p.total);
  });
  return work().finally(off);
}

/** One line for each server that failed, not one for each file. */
function summarizeFailures(failures: { server: string; error: string }[]): { server: string; error: string; files: number }[] {
  const by = new Map<string, { server: string; error: string; files: number }>();
  for (const { server, error } of failures) {
    const entry = by.get(server);
    if (entry) entry.files++;
    else by.set(server, { server, error, files: 1 });
  }
  return [...by.values()];
}

async function publishEvent(event: NostrEvent, relays: string[], deps: NsitePublishDeps, what: string): Promise<RelayAnswer[]> {
  const answers = await deps.broadcast(event, relays);
  if (!answers.some((a) => a.ok)) {
    const why = answers.map((a) => `${a.url}: ${a.error ?? 'refused it'}`).join('; ');
    throw new Error(`No relay took the ${what}${why ? ` (${why})` : ''}`);
  }
  return answers;
}

/**
 * Upload what servers are missing, sign the manifest, and publish it; and a
 * snapshot of it if asked. An unchanged site isn't signed again: the
 * manifest that's up is sent again, to relays that may have lost it.
 */
export async function publishPlan(plan: PublishPlan, options: { force?: boolean; snapshot?: boolean; concurrency?: number }, deps: NsitePublishDeps): Promise<PublishOutcome> {
  const { bridge, signer } = deps;
  const hashes = [...new Set(plan.paths.map((p) => p.sha256))];
  let uploaded = 0;
  let alreadyThere = 0;
  let problems: PublishOutcome['problems'] = [];

  // Which servers have which blobs, so every file is somewhere before the manifest points at it.
  const holders = new Map<string, Set<string>>(hashes.map((h) => [h, new Set(plan.servers)]));
  let tasks: { server: string; sha256: string }[];
  if (options.force) {
    tasks = plan.servers.flatMap((server) => hashes.map((sha256) => ({ server, sha256 })));
    for (const set of holders.values()) set.clear();
  } else {
    const checkJob = crypto.randomUUID();
    deps.progress?.(`Checking ${plan.servers.length} server${plan.servers.length === 1 ? '' : 's'} for ${hashes.length} file${hashes.length === 1 ? '' : 's'}`, 5);
    tasks = await withProgress(bridge, checkJob, (done, total) => deps.progress?.(`Checking the servers: ${done} of ${total}`, 5 + Math.round((done / Math.max(total, 1)) * 15)),
      () => bridge.missing(plan.servers, hashes, options.concurrency, checkJob));
    for (const { server, sha256 } of tasks) holders.get(sha256)?.delete(server);
    const lacking = new Set(tasks.map((t) => t.sha256));
    alreadyThere = hashes.filter((h) => !lacking.has(h)).length;
  }

  if (tasks.length) {
    const needed = [...new Set(tasks.map((t) => t.sha256))];
    const signed: UploadTask[] = [];
    for (let i = 0; i < needed.length; i += AUTH_BATCH) {
      const batch = needed.slice(i, i + AUTH_BATCH);
      deps.progress?.(`Signing the uploads: ${Math.min(i + AUTH_BATCH, needed.length)} of ${needed.length} files`, 20);
      const header = await authorization(signer, batch);
      const inBatch = new Set(batch);
      for (const task of tasks) if (inBatch.has(task.sha256)) signed.push({ ...task, authorization: header });
    }
    const uploadJob = crypto.randomUUID();
    const report = await withProgress(bridge, uploadJob, (done, total) => deps.progress?.(`Uploading: ${done} of ${total}`, 20 + Math.round((done / Math.max(total, 1)) * 65)),
      () => bridge.upload(plan.scan.id, signed, options.concurrency, uploadJob));
    for (const { server, sha256 } of report.stored) holders.get(sha256)?.add(server);
    uploaded = report.stored.length;
    problems = summarizeFailures(report.failures);
    const nowhere = hashes.filter((h) => !holders.get(h)?.size);
    if (nowhere.length) {
      const files = plan.paths.filter((p) => nowhere.includes(p.sha256)).map((p) => p.path);
      const why = problems.map((p) => `${p.server}: ${p.error}`).join('; ');
      throw new Error(`Nothing was published: ${files.length} file${files.length === 1 ? '' : 's'} (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', …' : ''}) reached no server${why ? ` (${why})` : ''}. Pass --server with servers that take them`);
    }
  }

  let event: NostrEvent;
  let changed = true;
  if (plan.unchanged && plan.published && !options.force) {
    event = plan.published;
    changed = false;
    deps.progress?.('Nothing has changed: sending the published site to the relays again', 90);
  } else {
    deps.progress?.('Signing the manifest', 88);
    event = await signer.signEvent(plan.manifest);
    deps.progress?.(`Publishing to ${plan.relays.length} relay${plan.relays.length === 1 ? '' : 's'}`, 92);
  }
  const relays = await publishEvent(event, plan.relays, deps, changed ? 'site’s manifest, so the site isn’t published (its files are uploaded: publishing again takes up from here)' : 'site’s manifest');

  let snapshot: PublishOutcome['snapshot'];
  if (options.snapshot) {
    deps.progress?.('Keeping this version', 96);
    try {
      const snap = await signer.signEvent(await buildSnapshot(event));
      snapshot = { event: snap, relays: await publishEvent(snap, plan.relays, deps, 'snapshot') };
    } catch (error) {
      throw new Error(`The site is published, but this version wasn’t kept: ${error instanceof Error ? error.message : String(error)} (din nsite snapshot keeps it)`, { cause: error });
    }
  }

  return { event, changed, uploaded, alreadyThere, problems, relays, snapshot };
}

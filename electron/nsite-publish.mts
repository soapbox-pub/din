// Publishing a folder as an nsite (NIP-5A), the main process's half: walking
// the folder into the paths a site serves, hashing each file, asking Blossom
// servers which they already have (BUD-01), and uploading the rest (BUD-02)
// with the authorizations the desktop signed. The desktop builds and signs
// the manifest (src/lib/nsitePublish.ts, `din nsite`); the files' bytes stay
// here, read from disk only while each one is uploaded, so a site with a
// video in it never passes through the desktop's process.
//
// Loaded the first time `din nsite` needs it, not at startup.

import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { mimeFor } from './nsite.mts';

/** One file of a site, as the manifest will name it. */
export interface ScannedFile {
  /** The path the site serves it at, `/index.html`. */
  path: string;
  sha256: string;
  size: number;
  type: string;
}

/** Something in the folder that won't be published, and why. */
export interface SkippedFile {
  path: string;
  reason: string;
}

/** nsyte's `.nsite/config.json`, as far as publishing reads it. */
export interface SiteConfig {
  id?: string;
  title?: string;
  description?: string;
  source?: string;
  fallback?: string;
  servers?: string[];
  relays?: string[];
  gateways?: string[];
}

export interface ScanResult {
  /** Names this scan's files for `missing` and `upload`. */
  id: string;
  root: string;
  files: ScannedFile[];
  skipped: SkippedFile[];
  /** The ignore file read, if any. */
  ignoreFile: string | null;
  /** The nsyte config read, if any, and what it says. */
  configFile: string | null;
  config: SiteConfig | null;
}

export interface ScanOptions {
  /** Where the command ran: an ignore file or nsyte config there counts too. */
  cwd?: string;
  /** An nsyte config to read; null for none; left out to look for `.nsite/config.json`. */
  config?: string | null;
}

/** A blob for a server, with the `Authorization` header that lets it be uploaded there. */
export interface UploadTask {
  server: string;
  sha256: string;
  authorization: string;
}

export interface UploadReport {
  stored: { server: string; sha256: string }[];
  failures: { server: string; sha256: string; error: string }[];
}

/** Says how a long step is getting on: `done` of `total`. */
export type Progress = (done: number, total: number) => void;

export const IGNORE_FILE = '.nsiteignore';
const CONFIG_FILE = path.join('.nsite', 'config.json');

/**
 * What's left out unless the site says otherwise. Dotfiles above all: `.env`,
 * `.git` and `.ssh` are what can't be taken back once published, and a static
 * site has no use for them, except `.well-known`, which sites do serve. These
 * are ordinary patterns read before the site's own, so a `!` line in its
 * .nsiteignore puts something back.
 */
const DEFAULT_IGNORE = ['.*', '!.well-known/', 'node_modules/', '.DS_Store', 'Thumbs.db', 'desktop.ini', IGNORE_FILE];

const HEAD_TIMEOUT_MS = 10_000;
const UPLOAD_TIMEOUT_MS = 300_000;
/** The biggest file published; Blossom servers turn away far smaller ones. */
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
/** How long a scan's files stay known for uploading. */
const SCAN_TTL_MS = 6 * 60 * 60_000;

/** Each scan's files, by hash: where on disk each blob is read from. */
const scans = new Map<string, { at: number; sources: Map<string, { file: string; type: string; size: number }> }>();

// ---------------------------------------------------------------------------
// Ignore rules (gitignore's, as far as a site needs them)
// ---------------------------------------------------------------------------

interface Rule {
  file: RegExp;
  directory: RegExp;
  negated: boolean;
}

function compile(pattern: string): Rule | null {
  let source = pattern;
  const negated = source.startsWith('!');
  if (negated) source = source.slice(1);
  const directoryOnly = source.endsWith('/');
  if (directoryOnly) source = source.slice(0, -1);
  // A pattern with a slash in it is anchored to the site's top, as gitignore has it.
  let anchored = source.includes('/');
  if (source.startsWith('/')) {
    source = source.slice(1);
    anchored = true;
  }
  if (!source) return null;
  let body = '';
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === '*') {
      if (source[i + 1] === '*') {
        if (source[i + 2] === '/') {
          body += '(?:.*/)?';
          i += 2;
        } else {
          body += '.*';
          i += 1;
        }
      } else {
        body += '[^/]*';
      }
    } else if (char === '?') {
      body += '[^/]';
    } else {
      body += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  const prefix = anchored ? '^' : '^(?:.*/)?';
  return {
    file: new RegExp(`${prefix}${body}${directoryOnly ? '/.+$' : '(?:/.+)?$'}`),
    directory: new RegExp(`${prefix}${body}(?:/.+)?$`),
    negated,
  };
}

/** Ignore lines as a matcher; the last rule that matches a path decides. */
export function parseIgnore(lines: string[]): { file(p: string): boolean; directory(p: string): boolean } {
  const rules: Rule[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const rule = compile(trimmed);
    if (rule) rules.push(rule);
  }
  const decide = (p: string, which: 'file' | 'directory') => {
    let ignored = false;
    for (const rule of rules) if (rule[which].test(p)) ignored = !rule.negated;
    return ignored;
  };
  return { file: (p) => decide(p, 'file'), directory: (p) => decide(p, 'directory') };
}

// ---------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((v): v is string => typeof v === 'string' && v.trim() !== '').map((v) => v.trim());
  return items.length ? items : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** nsyte's config file, read and never written: its `bunkerPubkey` and publish-list switches mean nothing here. */
async function readConfig(file: string): Promise<SiteConfig | null> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Couldn’t read ${file}: ${(error as Error).message}`, { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${file} isn’t valid JSON (--no-config leaves it out)`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const c = parsed as Record<string, unknown>;
  return {
    id: text(c.id),
    title: text(c.title),
    description: text(c.description),
    source: text(c.source),
    fallback: text(c.fallback),
    servers: strings(c.servers),
    relays: strings(c.relays),
    gateways: strings(c.gatewayHostnames),
  };
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Walk a folder into the files its site would publish. Every file is taken,
 * whatever its name (`_redirects`, `CNAME`), except what the ignore rules
 * leave out. A symlink is followed only to somewhere inside the folder: one
 * pointing out of it is skipped and said, so a stray link can't publish a
 * key from somewhere else.
 */
export async function scan(dir: string, options: ScanOptions = {}): Promise<ScanResult> {
  if (typeof dir !== 'string' || !dir) throw new Error('Give the folder to publish');
  const root = path.resolve(expandHome(dir));
  const info = await stat(root).catch(() => null);
  if (!info) throw new Error(`There’s nothing at ${root}`);
  if (!info.isDirectory()) throw new Error(`${root} is a file: give the folder the site is in (its build output, say dist)`);
  const realRoot = await realpath(root);
  const cwd = typeof options.cwd === 'string' && options.cwd ? path.resolve(expandHome(options.cwd)) : null;
  const places = cwd && cwd !== root ? [root, cwd] : [root];

  let ignoreFile: string | null = null;
  const lines = [...DEFAULT_IGNORE];
  for (const place of places) {
    const file = path.join(place, IGNORE_FILE);
    const contents = await readFile(file, 'utf8').catch(() => null);
    if (contents !== null) {
      ignoreFile = file;
      lines.push(...contents.split(/\r?\n/));
      break;
    }
  }
  const ignore = parseIgnore(lines);

  let configFile: string | null = null;
  let config: SiteConfig | null = null;
  if (typeof options.config === 'string') {
    configFile = path.resolve(cwd ?? root, expandHome(options.config));
    config = await readConfig(configFile);
    if (!config) throw new Error(`There’s no ${configFile}`);
  } else if (options.config !== null) {
    for (const place of [...(cwd ? [cwd] : []), root, path.dirname(root)]) {
      const file = path.join(place, CONFIG_FILE);
      const found = await readConfig(file);
      if (found) {
        configFile = file;
        config = found;
        break;
      }
    }
  }

  const files: ScannedFile[] = [];
  const skipped: SkippedFile[] = [];
  const sources = new Map<string, { file: string; type: string; size: number }>();
  const seen = new Set<string>();

  const walk = async (directory: string, prefix: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const source = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await realpath(source).catch(() => null);
        if (!target) {
          skipped.push({ path: `/${rel}`, reason: 'a broken link' });
          continue;
        }
        if (!inside(target, realRoot)) {
          if (!ignore.file(rel) && !ignore.directory(rel)) skipped.push({ path: `/${rel}`, reason: `a link to ${target}, outside the folder` });
          continue;
        }
      }
      const s = await stat(source).catch(() => null);
      if (!s) continue;
      if (s.isDirectory()) {
        if (ignore.directory(rel)) continue;
        const identity = `${s.dev}:${s.ino}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        await walk(source, rel);
      } else if (s.isFile()) {
        if (ignore.file(rel)) continue;
        if (s.size > MAX_FILE_BYTES) {
          skipped.push({ path: `/${rel}`, reason: `${Math.round(s.size / 1024 / 1024)} MB, over the 1 GB a file may be` });
          continue;
        }
        const sha256 = await sha256File(source);
        const type = mimeFor(rel);
        files.push({ path: `/${rel}`, sha256, size: s.size, type });
        if (!sources.has(sha256)) sources.set(sha256, { file: source, type, size: s.size });
      }
    }
  };
  seen.add(`${info.dev}:${info.ino}`);
  await walk(root, '');

  const now = Date.now();
  for (const [id, entry] of scans) if (now - entry.at > SCAN_TTL_MS) scans.delete(id);
  const id = randomUUID();
  scans.set(id, { at: now, sources });
  return { id, root, files, skipped, ignoreFile, configFile, config };
}

/** Forget a scan's files once its publish is done. */
export function release(id: string): void {
  scans.delete(id);
}

// ---------------------------------------------------------------------------
// Blossom
// ---------------------------------------------------------------------------

function serverBase(server: string): URL {
  const url = new URL(server);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${server} isn’t an http(s) Blossom server`);
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** Run tasks with a queue for each server, so a slow or dead one doesn't hold the rest up. */
async function eachServer<T extends { server: string }>(tasks: T[], concurrency: number, work: (task: T) => Promise<void>): Promise<void> {
  const queues = new Map<string, T[]>();
  for (const task of tasks) {
    const queue = queues.get(task.server);
    if (queue) queue.push(task);
    else queues.set(task.server, [task]);
  }
  await Promise.all([...queues.values()].map((queue) => {
    let next = 0;
    const worker = async () => {
      for (;;) {
        const task = queue[next++];
        if (!task) return;
        await work(task);
      }
    };
    return Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }));
}

function workers(concurrency: unknown): number {
  return typeof concurrency === 'number' && Number.isInteger(concurrency) && concurrency > 0 ? Math.min(concurrency, 16) : 4;
}

const HASH = /^[0-9a-f]{64}$/;

/**
 * Which blobs each server doesn't have (BUD-01's HEAD). Every server is
 * asked, whatever the last publish said: one that lost a blob gets it back.
 * One that can't be reached hasn't got it, and the upload will say why.
 */
export async function missing(servers: string[], hashes: string[], concurrency?: number, onProgress?: Progress): Promise<{ server: string; sha256: string }[]> {
  const pairs = servers.flatMap((server) => hashes.filter((h) => HASH.test(h)).map((sha256) => ({ server, sha256 })));
  const out: { server: string; sha256: string }[] = [];
  let done = 0;
  await eachServer(pairs, workers(concurrency), async ({ server, sha256 }) => {
    let has: boolean;
    try {
      const response = await fetch(new URL(sha256, serverBase(server)), { method: 'HEAD', signal: AbortSignal.timeout(HEAD_TIMEOUT_MS) });
      has = response.ok;
    } catch {
      has = false;
    }
    if (!has) out.push({ server, sha256 });
    onProgress?.(++done, pairs.length);
  });
  return out;
}

/**
 * Upload blobs of a scan (BUD-02's PUT /upload), each with the authorization
 * the desktop signed for it. A failure is reported, not thrown: with several
 * servers one refusing a blob can be survived, and only the caller knows
 * whether what landed is enough to publish.
 */
export async function upload(scanId: string, tasks: UploadTask[], concurrency?: number, onProgress?: Progress): Promise<UploadReport> {
  const entry = scans.get(scanId);
  if (!entry) throw new Error('That folder’s files aren’t known any more: publish it again');
  const report: UploadReport = { stored: [], failures: [] };
  let done = 0;
  await eachServer(tasks, workers(concurrency), async ({ server, sha256, authorization }) => {
    try {
      const source = entry.sources.get(sha256);
      if (!source) throw new Error('not a file of this site');
      const body = await readFile(source.file);
      if (createHash('sha256').update(body).digest('hex') !== sha256) {
        throw new Error(`${source.file} changed since it was read: publish again`);
      }
      const response = await fetch(new URL('upload', serverBase(server)), {
        method: 'PUT',
        headers: { authorization, 'content-type': source.type, 'x-sha-256': sha256 },
        body,
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      if (!response.ok) {
        const reason = response.headers.get('x-reason') ?? (await response.text().catch(() => '')).trim().slice(0, 200);
        throw new Error(`${response.status}${response.statusText ? ` ${response.statusText}` : ''}${reason ? `: ${reason}` : ''}`);
      }
      // A server that answers with a descriptor says what it kept; one that kept something else hasn't stored this.
      const descriptor = await response.json().catch(() => null) as { sha256?: unknown } | null;
      if (descriptor && typeof descriptor.sha256 === 'string' && descriptor.sha256.toLowerCase() !== sha256) {
        throw new Error('it kept something other than the file');
      }
      report.stored.push({ server, sha256 });
    } catch (error) {
      report.failures.push({ server, sha256, error: error instanceof Error ? error.message : String(error) });
    }
    onProgress?.(++done, tasks.length);
  });
  return report;
}

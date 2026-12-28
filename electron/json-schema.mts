// The JSON Schema a JSON page is described by, fetched for json-preload.cjs,
// which shows what it says of a property when the pointer's on it.
//
// A response names its schema in a header, as JSON Schema's own specification
// recommends (Link: </schema.json>; rel="describedby"), or, as editors take
// it, in a "$schema" of its own. The header reaches this module from
// whichever listener sees the session's responses, as Onion-Location does
// (site-locations.mts); no page can read its own.
//
// Neither the page nor the schema is to be trusted, so this process only
// fetches, and never parses, what they name; the page's own sandboxed
// renderer does that. And it fetches nothing the page couldn't have:
//
//   - A schema on the page's own origin, or on another over https, at a
//     public address, that lets the page read it (CORS). Redirects are
//     followed here, each checked the same.
//   - What a schema refers to ($ref) only on the origins it came from itself.
//   - Without cookies, logins or a Referer, in the page's own session, so
//     Tor's stays on Tor.
//   - No more than MAX_FILES, MAX_TOTAL_BYTES and TOTAL_MS for a page.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { ipcMain, net } from 'electron';
import { isPublicAddress, isPublicHost } from './napp-fetch.mts';

const MAX_FILES = 20;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const FILE_MS = 5_000;
const TOTAL_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_URL_LENGTH = 2_048;
const MAX_HEADER_LENGTH = 8_192;

/** How long a page waits to hear of its header, which may come in just after it does. */
const HEADER_WAIT_MS = 1_000;
/** Responses remembered until their page asks; most never do. */
const MAX_RESPONSES = 50;

/** A schema file, as text for the page to parse, and where it was in the end. */
export interface SchemaFile {
  url: string;
  text: string;
}

/** What a page's schema has cost so far, and where the rest of it may be. */
interface PageSchema {
  frameToken: string;
  origins: Set<string>;
  files: number;
  bytes: number;
  deadline: number;
}

/** The Link header of each session's latest top-level responses, by URL. */
const responses = new WeakMap<Electron.Session, Map<string, string | null>>();
const waiting = new Set<{ session: Electron.Session; url: string; answer: (link: string | null) => void }>();
const pages = new WeakMap<Electron.WebContents, PageSchema>();

const withoutHash = (url: string) => url.replace(/#.*$/s, '');

/** A top-level response in a browser session, with its Link headers as one (null without any). */
export function schemaLinkResponse(s: Electron.Session, url: string, link: string | null): void {
  const key = withoutHash(url);
  const header = link !== null && link.length <= MAX_HEADER_LENGTH ? link : null;
  let answered = false;
  for (const waiter of [...waiting]) {
    if (waiter.session !== s || waiter.url !== key) continue;
    waiter.answer(header);
    answered = true;
  }
  if (answered) return;
  let seen = responses.get(s);
  if (!seen) responses.set(s, (seen = new Map()));
  seen.delete(key);
  seen.set(key, header);
  if (seen.size > MAX_RESPONSES) seen.delete(seen.keys().next().value as string);
}

/** All of a response's Link headers, as one. */
export function linkHeader(headers: Record<string, string[]> | undefined): string | null {
  const values = Object.entries(headers ?? {}).flatMap(([name, value]) => (name.toLowerCase() === 'link' ? value : []));
  return values.length ? values.join(', ') : null;
}

/** The Link header a page came with, once: a reload brings its own. */
function takeLink(s: Electron.Session, url: string): Promise<string | null> {
  const key = withoutHash(url);
  const seen = responses.get(s);
  if (seen?.has(key)) {
    const link = seen.get(key) ?? null;
    seen.delete(key);
    return Promise.resolve(link);
  }
  return new Promise((resolve) => {
    const waiter = {
      session: s,
      url: key,
      answer: (link: string | null) => {
        clearTimeout(timer);
        waiting.delete(waiter);
        resolve(link);
      },
    };
    const timer = setTimeout(() => waiter.answer(null), HEADER_WAIT_MS);
    waiting.add(waiter);
  });
}

const LINK = /<([^<>]*)>((?:\s*;\s*[\w!#$%&'*+.^`|~-]+(?:\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^\s",;]*))?)*)/g;
const LINK_PARAM = /;\s*([\w!#$%&'*+.^`|~-]+)(?:\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s",;]*)))?/g;

/** Where a Link header says the response's JSON Schema is, as written there. */
export function describedBy(header: string): string | null {
  for (const [, target, params] of header.matchAll(LINK)) {
    const values = new Map<string, string>();
    for (const [, name, quoted, token] of params.matchAll(LINK_PARAM)) {
      const key = name.toLowerCase();
      if (!values.has(key)) values.set(key, quoted?.replace(/\\(.)/g, '$1') ?? token ?? '');
    }
    if (!(values.get('rel') ?? '').toLowerCase().split(/\s+/).includes('describedby')) continue;
    // About something else than the response, or a description that isn't JSON.
    if (values.has('anchor')) continue;
    const type = values.get('type');
    if (type && !/^[\w.+-]+\/(?:[\w.+-]+\+)?json\b/i.test(type)) continue;
    return target;
  }
  return null;
}

/** An address as a URL this may fetch from at all, or null. */
function parse(address: string, base?: string): URL | null {
  if (address.length > MAX_URL_LENGTH || !URL.canParse(address, base)) return null;
  const url = new URL(address, base);
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  url.hash = '';
  return url;
}

/**
 * Whether a host on another origin than the page's is on the internet, not
 * this computer or its network. Tor's session never looks names up here,
 * where the lookup itself would go around Tor; its exits refuse such
 * addresses themselves.
 */
async function isPublic(s: Electron.Session, url: URL, tor: boolean): Promise<boolean> {
  if (url.protocol !== 'https:' || !isPublicHost(url.hostname)) return false;
  if (tor) return true;
  const { endpoints } = await s.resolveHost(url.hostname.replace(/^\[|\]$/g, ''));
  return endpoints.length > 0 && endpoints.every(({ address }) => isPublicAddress(address));
}

/** What a request came to: somewhere else to look, or a body the page may read. */
type Answer = { redirect: string } | { text: string; bytes: number } | null;

/**
 * One request, never following a redirect itself (session.fetch can't say
 * where one goes: it fails). Null when it's refused, over `max` bytes, or
 * `readable` won't have who it's open to (its Access-Control-Allow-Origin).
 */
function request(
  s: Electron.Session,
  url: URL,
  origin: string | null,
  signal: AbortSignal,
  max: number,
  readable: (origins: string | null) => boolean,
): Promise<Answer> {
  return new Promise((resolve) => {
    const req = net.request({ url: url.href, session: s, credentials: 'omit', redirect: 'manual' });
    const abort = () => finish(null);
    const finish = (answer: Answer) => {
      signal.removeEventListener('abort', abort);
      resolve(answer);
      req.abort();
    };
    signal.addEventListener('abort', abort);
    req.setHeader('accept', 'application/schema+json, application/json;q=0.9, */*;q=0.1');
    if (origin) req.setHeader('origin', origin);
    req.on('error', () => finish(null));
    req.on('redirect', (_status, _method, redirect) => finish({ redirect }));
    req.on('response', (response) => {
      const origins = response.headers['access-control-allow-origin'];
      response.on('error', () => finish(null));
      if (response.statusCode !== 200 || !readable((Array.isArray(origins) ? origins.join(', ') : origins)?.trim() ?? null)) {
        finish(null);
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.byteLength;
        if (bytes > max) finish(null);
        else chunks.push(chunk);
      });
      response.on('end', () => finish({ text: new TextDecoder().decode(Buffer.concat(chunks)), bytes }));
    });
    if (signal.aborted) finish(null);
    else req.end();
  });
}

/** One schema file for a page, or null: refused, missing or over a limit. */
async function fetchFile(
  s: Electron.Session,
  tor: boolean,
  pageOrigin: string,
  page: PageSchema,
  start: URL,
  allowed: (url: URL) => boolean,
): Promise<SchemaFile | null> {
  if (page.files >= MAX_FILES) return null;
  page.files++;
  const left = page.deadline - Date.now();
  if (left <= 0) return null;
  const signal = AbortSignal.timeout(Math.min(FILE_MS, left));
  try {
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!allowed(url)) return null;
      const foreign = url.origin !== pageOrigin;
      if (foreign && !(await isPublic(s, url, tor))) return null;
      const max = Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - page.bytes);
      const body = await request(s, url, foreign ? pageOrigin : null, signal, max, (origins) => !foreign || origins === '*' || origins === pageOrigin);
      if (!body) return null;
      if ('redirect' in body) {
        const next = parse(body.redirect, url.href);
        if (!next) return null;
        url = next;
        continue;
      }
      // Files come in together, so what's left is counted again.
      page.bytes += body.bytes;
      if (page.bytes > MAX_TOTAL_BYTES) return null;
      return { url: url.href, text: body.text };
    }
  } catch {
    // Unreachable, or too slow: a page without tooltips.
  }
  return null;
}

export function setupJsonSchemas(options: {
  /** Browser tabs and installed web apps. */
  isWebGuest: (contents: Electron.WebContents) => boolean;
  isTorSession: (s: Electron.Session) => boolean;
}): void {
  /** The page asking, if it's one that may: a web page itself, never a frame in one. */
  const pageOf = (event: Electron.IpcMainInvokeEvent): { url: URL; frameToken: string } | null => {
    const frame = event.senderFrame;
    if (!frame || frame.parent || !options.isWebGuest(event.sender)) return null;
    const url = URL.canParse(frame.url) ? new URL(frame.url) : null;
    return url && /^https?:$/.test(url.protocol) ? { url, frameToken: frame.frameToken } : null;
  };

  // The page's schema: what its header names, or its own "$schema"; and the
  // part of the file that's it, where the address has one (#/$defs/info).
  ipcMain.handle('json-schema:open', async (event, own: unknown): Promise<(SchemaFile & { fragment: string }) | null> => {
    const asking = pageOf(event);
    if (!asking) return null;
    const contents = event.sender;
    const s = contents.session;
    // One schema a page: asking again starts nothing over.
    if (pages.get(contents)?.frameToken === asking.frameToken) return null;
    const page: PageSchema = {
      frameToken: asking.frameToken,
      origins: new Set(),
      files: 0,
      bytes: 0,
      deadline: Date.now() + HEADER_WAIT_MS + TOTAL_MS,
    };
    pages.set(contents, page);

    const header = await takeLink(s, asking.url.href);
    const address = (header && describedBy(header)) || (typeof own === 'string' ? own : null);
    const url = address ? parse(address, asking.url.href) : null;
    // JSON Schema's own, which a schema names as what it's written in, says nothing of its fields.
    if (!url || /(^|\.)json-schema\.org$/.test(url.hostname)) return null;
    page.deadline = Date.now() + TOTAL_MS;
    const file = await fetchFile(s, options.isTorSession(s), asking.url.origin, page, url, () => true);
    if (!file || !address) return null;
    page.origins = new Set([url.origin, new URL(file.url).origin]);
    return { ...file, fragment: new URL(address, asking.url.href).hash };
  });

  // Another file the page's schema refers to.
  ipcMain.handle('json-schema:ref', async (event, address: unknown): Promise<SchemaFile | null> => {
    const asking = pageOf(event);
    const page = pages.get(event.sender);
    if (!asking || !page || page.frameToken !== asking.frameToken || typeof address !== 'string') return null;
    const url = parse(address);
    if (!url) return null;
    const s = event.sender.session;
    return fetchFile(s, options.isTorSession(s), asking.url.origin, page, url, ({ origin }) => page.origins.has(origin));
  });
}

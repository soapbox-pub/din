import type { EventScope } from '@/lib/signerPermissions';

/**
 * Event kinds whose reach depends on their tags, not just their kind: an
 * HTTP auth event is only good at the server in its `u` tag, a Blossom token
 * on the servers it names, a relay AUTH at one relay, app data under one `d`.
 * Allowing such a kind outright allows it everywhere, so Din reads what each
 * request reaches (its scopes), remembers answers per scope, and asks in
 * those terms ("make API requests to api.example.com?").
 *
 * A scope is a string, stored as a key of a grant's `scopes`
 * (signerPermissions.ts), its kind first and its parts after, `|` apart:
 *
 * - `27235|origin=https://api.example.com` (NIP-98)
 * - `24242|t=upload|server=cdn.example.com`, `24242|t=delete|server=*` (BUD-11)
 * - `22242|relay=wss://relay.example.com` (NIP-42)
 * - `30078|d=myapp` (NIP-78; `d` is last, as it may hold anything)
 *
 * Reading also refuses, without asking, what could never work: what the
 * server must reject (a NIP-98 event made too long ago, a Blossom token
 * already expired) and, for web pages, what the browser would block (a
 * request to an http:// URL or ws:// relay from a secure page).
 *
 * Types only from signerPermissions.ts, which imports this.
 */

export const HTTP_AUTH_KIND = 27235;
export const BLOSSOM_AUTH_KIND = 24242;
export const RELAY_AUTH_KIND = 22242;
export const APP_DATA_KIND = 30078;

/** The kinds read here. */
export const SCOPED_KINDS: readonly number[] = [HTTP_AUTH_KIND, BLOSSOM_AUTH_KIND, RELAY_AUTH_KIND, APP_DATA_KIND];

export const BLOSSOM_ACTIONS = ['upload', 'get', 'list', 'delete', 'media'] as const;
export type BlossomAction = (typeof BLOSSOM_ACTIONS)[number];

/** NIP-98: servers reject an event further than this from their clock. */
const HTTP_AUTH_WINDOW_S = 60;
/** A Blossom token good for longer than this is asked about every time. */
const LONG_LIVED_TOKEN_S = 24 * 60 * 60;
const MAX_D_LENGTH = 200;

/** How to ask about a scoped request: "“site” wants to …". */
export interface ScopeDescription {
  /** What it does, after "Allow “site” to": "make API requests to api.example.com". */
  action: string;
  /** A line under it: "POST /upload". */
  detail?: string;
  /** Who "Always allow for …" means: "api.example.com". */
  target: string;
  /** What allowing the whole kind means, after "Always allow for": "any website". */
  everywhere: string;
}

export type ScopeReading =
  | {
      type: 'scoped';
      kind: number;
      scopes: EventScope[];
      describe: ScopeDescription;
      /** NIP-98 for the asking page's own origin, which a connected site may sign unasked. */
      sameOrigin?: boolean;
      /** Unix seconds a Blossom token is good until, when that's long enough to ask about every time. */
      longLivedUntil?: number;
    }
  | { type: 'reject'; errorName: 'NotAllowedError' | 'TypeError'; message: string };

/** What reading an event needs to know about who asks. */
export interface ScopeContext {
  /** The asker's origin (a bunker client's is its connection's). */
  origin: string;
  /** A web page, its worker or an app: what its browser would block is refused. */
  browser: boolean;
  /** Unix seconds. */
  now: number;
}

interface Template {
  kind: number;
  tags: string[][];
  created_at: number;
  content?: string;
}

const tag = (event: Template, name: string) => event.tags.find((t) => t[0] === name)?.[1];
const tagValues = (event: Template, name: string) => event.tags.filter((t) => t[0] === name).map((t) => t[1] ?? '');

const reject = (errorName: 'NotAllowedError' | 'TypeError', message: string): ScopeReading => ({
  type: 'reject',
  errorName,
  message,
});

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

/** Whether a page at `origin` is one whose insecure requests the browser blocks as mixed content. */
function blocksMixedContent(origin: string): boolean {
  return /^(https|nsite):/.test(origin);
}

/** A relay URL as scopes name it: `wss://host[:port][/path]`, or null if it isn't one. */
export function normalizeRelay(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'wss:' && url.protocol !== 'ws:') return null;
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${path}`;
  } catch {
    return null;
  }
}

/** An http(s) origin, exactly (no path), or null. */
export function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** A Blossom `server` value: a lowercase domain (with a port at most), or null. */
export function normalizeServer(value: string): string | null {
  const server = value.trim().toLowerCase();
  return /^[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?$/.test(server) ? server : null;
}

export function httpAuthScope(origin: string): string {
  return `${HTTP_AUTH_KIND}|origin=${origin}`;
}

export function blossomScope(action: BlossomAction, server: string | '*'): string {
  return `${BLOSSOM_AUTH_KIND}|t=${action}|server=${server}`;
}

export function relayAuthScope(relay: string): string {
  return `${RELAY_AUTH_KIND}|relay=${relay}`;
}

export function appDataScope(d: string): string {
  return `${APP_DATA_KIND}|d=${d}`;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
};

const BLOSSOM_VERBS: Record<BlossomAction, (where: string) => string> = {
  upload: (where) => `upload files to ${where}`,
  get: (where) => `download files from ${where}`,
  list: (where) => `list your files on ${where}`,
  delete: (where) => `delete files from ${where}`,
  media: (where) => `process media on ${where}`,
};

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What a signEvent request reaches, for a kind whose tags say (null for any
 * other kind), or why it's refused without asking.
 */
export function readEventScope(event: Template, context: ScopeContext): ScopeReading | null {
  switch (event.kind) {
    case HTTP_AUTH_KIND: {
      const u = tag(event, 'u');
      let url: URL;
      try {
        url = new URL(u ?? '');
      } catch {
        return reject('TypeError', 'Invalid HTTP auth event: its u tag must be an absolute URL');
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        return reject('TypeError', 'Invalid HTTP auth event: its u tag must be an http(s) URL');
      }
      if (Math.abs(context.now - event.created_at) > HTTP_AUTH_WINDOW_S) {
        return reject('NotAllowedError', 'An HTTP auth event has to be made at the time of its request');
      }
      if (context.browser && blocksMixedContent(context.origin) && url.protocol === 'http:' && !isLoopback(url.hostname)) {
        return reject('NotAllowedError', 'The browser blocks requests to http:// URLs from this page');
      }
      const method = (tag(event, 'method') ?? 'GET').toUpperCase().slice(0, 16);
      const path = url.pathname + (url.search ? '?…' : '');
      return {
        type: 'scoped',
        kind: event.kind,
        scopes: [{ key: httpAuthScope(url.origin) }],
        describe: {
          action: `make API requests to ${url.host}`,
          detail: `${method} ${path.length > 80 ? `${path.slice(0, 79)}…` : path}`,
          target: url.host,
          everywhere: 'any website',
        },
        sameOrigin: context.browser && url.origin === context.origin,
      };
    }

    case BLOSSOM_AUTH_KIND: {
      const action = tag(event, 't') as BlossomAction | undefined;
      if (!action || !BLOSSOM_ACTIONS.includes(action)) {
        return reject('TypeError', 'Invalid Blossom token: its t tag must be get, upload, list, delete or media');
      }
      const expiration = Number(tag(event, 'expiration'));
      if (!Number.isInteger(expiration)) return reject('TypeError', 'Invalid Blossom token: it needs an expiration tag');
      if (expiration <= context.now) return reject('TypeError', 'Invalid Blossom token: it has already expired');
      const raw = tagValues(event, 'server');
      const servers = [...new Set(raw.map(normalizeServer))];
      if (servers.some((s) => s === null)) {
        return reject('TypeError', 'Invalid Blossom token: a server tag must be a domain name');
      }
      const named = servers as string[];
      const where = named.length === 0 ? 'any server' : named.length === 1 ? named[0] : `${named.length} servers`;
      const content = (event.content ?? '').trim();
      return {
        type: 'scoped',
        kind: event.kind,
        scopes: named.length
          ? named.map((server) => ({ key: blossomScope(action, server), broader: blossomScope(action, '*') }))
          : [{ key: blossomScope(action, '*') }],
        describe: {
          action: BLOSSOM_VERBS[action](where),
          detail: content ? (content.length > 120 ? `${content.slice(0, 119)}…` : content) : undefined,
          target: where,
          everywhere: 'every Blossom action on any server',
        },
        longLivedUntil: expiration - context.now > LONG_LIVED_TOKEN_S ? expiration : undefined,
      };
    }

    case RELAY_AUTH_KIND: {
      const relay = normalizeRelay(tag(event, 'relay') ?? '');
      if (!relay) return reject('TypeError', 'Invalid relay AUTH event: its relay tag must be a ws(s):// URL');
      if (!tag(event, 'challenge')) return reject('TypeError', 'Invalid relay AUTH event: it needs a challenge tag');
      const url = new URL(relay);
      if (context.browser && blocksMixedContent(context.origin) && url.protocol === 'ws:' && !isLoopback(url.hostname)) {
        return reject('NotAllowedError', 'The browser blocks ws:// relays from this page');
      }
      return {
        type: 'scoped',
        kind: event.kind,
        scopes: [{ key: relayAuthScope(relay) }],
        describe: { action: `sign in to the relay ${url.host}`, target: url.host, everywhere: 'any relay' },
      };
    }

    case APP_DATA_KIND: {
      const d = tag(event, 'd') ?? '';
      if (d.length > MAX_D_LENGTH) return reject('TypeError', 'Invalid app data event: its d tag is too long');
      const name = d ? `“${d}”` : 'no name';
      return {
        type: 'scoped',
        kind: event.kind,
        scopes: [{ key: appDataScope(d) }],
        describe: { action: `save app data under ${name}`, target: name, everywhere: 'any app’s data' },
      };
    }

    default:
      return null;
  }
}

/** A scope as the user reads it in a list ("API requests to api.example.com"), or null if it isn't one. */
export function scopeLabel(scope: string): string | null {
  const bar = scope.indexOf('|');
  if (bar < 0) return null;
  const kind = Number(scope.slice(0, bar));
  const rest = scope.slice(bar + 1);
  switch (kind) {
    case HTTP_AUTH_KIND:
      return rest.startsWith('origin=') ? `API requests to ${hostOf(rest.slice(7))}` : null;
    case BLOSSOM_AUTH_KIND: {
      const match = /^t=([a-z]+)\|server=(.+)$/.exec(rest);
      const verb = match && BLOSSOM_VERBS[match[1] as BlossomAction];
      return verb ? capitalize(verb(match[2] === '*' ? 'any server' : match[2])) : null;
    }
    case RELAY_AUTH_KIND:
      return rest.startsWith('relay=') ? `Sign in to the relay ${hostOf(rest.slice(6))}` : null;
    case APP_DATA_KIND:
      return rest.startsWith('d=') ? `App data under ${rest.length > 2 ? `“${rest.slice(2)}”` : 'no name'}` : null;
    default:
      return null;
  }
}

/** The kind a scope belongs to, or null. */
export function scopeKind(scope: string): number | null {
  const kind = Number(scope.slice(0, scope.indexOf('|')));
  return SCOPED_KINDS.includes(kind) ? kind : null;
}

/** What allowing a scoped kind outright means, for its rule in a list. */
export function wholeKindLabel(kind: number): string | null {
  switch (kind) {
    case HTTP_AUTH_KIND:
      return 'API requests to any website';
    case BLOSSOM_AUTH_KIND:
      return 'Every Blossom action, on any server';
    case RELAY_AUTH_KIND:
      return 'Sign in to any relay';
    case APP_DATA_KIND:
      return 'Any app’s data';
    default:
      return null;
  }
}

/**
 * What a connect() permission for a scoped kind asks for, from its own
 * fields (window.nostr.connect({ permissions })): the scopes, or the whole
 * kind (an empty list). `broad` marks what the connect prompt starts off and
 * tucks away: requests reaching far more than an app usually needs. Null to
 * drop the entry (a field that's there but malformed). Fields it doesn't
 * know are ignored.
 */
export function connectScopes(
  kind: number,
  entry: Record<string, unknown>,
): { scopes: { scope: string; broad: boolean }[]; wholeKind?: { broad: boolean } } | null {
  const text = (name: string) => (typeof entry[name] === 'string' ? (entry[name] as string) : undefined);
  switch (kind) {
    case HTTP_AUTH_KIND: {
      const given = text('origin');
      if (given === undefined) return { scopes: [], wholeKind: { broad: true } };
      const origin = normalizeOrigin(given);
      return origin ? { scopes: [{ scope: httpAuthScope(origin), broad: false }] } : null;
    }
    case BLOSSOM_AUTH_KIND: {
      const givenServer = text('server');
      const server = givenServer === undefined ? '*' : normalizeServer(givenServer);
      if (server === null) return null;
      const givenAction = text('action');
      if (givenAction !== undefined && !BLOSSOM_ACTIONS.includes(givenAction as BlossomAction)) return null;
      // Deleting is only asked for by name.
      const actions: BlossomAction[] = givenAction ? [givenAction as BlossomAction] : ['upload', 'get', 'list', 'media'];
      return {
        scopes: actions.map((action) => ({
          scope: blossomScope(action, server),
          broad: server === '*' && action === 'delete',
        })),
      };
    }
    case RELAY_AUTH_KIND: {
      const given = text('relay');
      if (given === undefined) return { scopes: [], wholeKind: { broad: false } };
      const relay = normalizeRelay(given);
      return relay ? { scopes: [{ scope: relayAuthScope(relay), broad: false }] } : null;
    }
    case APP_DATA_KIND: {
      const d = text('d');
      if (d === undefined) return { scopes: [], wholeKind: { broad: true } };
      return d.length <= MAX_D_LENGTH ? { scopes: [{ scope: appDataScope(d), broad: false }] } : null;
    }
    default:
      return { scopes: [], wholeKind: { broad: false } };
  }
}

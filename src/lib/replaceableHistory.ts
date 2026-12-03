import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';
import { verifyEvent } from 'nostr-tools';
import { guardedKind, judgeReplacement, type ReplacementJudgement } from '@/lib/replaceableGuard';

/**
 * The latest version of each guarded replaceable event (replaceableGuard.ts)
 * of Din's accounts, for the signer to compare what it's asked to sign with:
 * what the user's relays answer within a moment, and what this computer last
 * saw or signed, whichever is newer. Kept on this computer (IndexedDB), so a
 * relay that's down or slow doesn't leave the signer blind to an event it
 * signed itself.
 *
 * Nothing here ever holds signing up for long or stops it: a relay that
 * doesn't answer in time, a broken store, anything that goes wrong, and the
 * check just has nothing to say.
 */

const DB_NAME = 'din-replaceables';
const STORE = 'latest';
/** How long the signer waits for relays before deciding with what it has. */
const QUERY_TIMEOUT_MS = 2500;

interface Querier {
  query(filters: NostrFilter[], opts?: { signal?: AbortSignal }): Promise<NostrEvent[]>;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

const keyOf = (pubkey: string, kind: number) => `${pubkey}:${kind}`;

async function cached(pubkey: string, kind: number): Promise<NostrEvent | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const request = db.transaction(STORE, 'readonly').objectStore(STORE).get(keyOf(pubkey, kind));
      request.onsuccess = () => resolve((request.result as NostrEvent | undefined) ?? null);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Newer, as NIP-01 settles it: the later created_at, then the lower id. */
function newer(a: NostrEvent | null, b: NostrEvent | null): NostrEvent | null {
  if (!a) return b;
  if (!b) return a;
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? a : b;
  return a.id < b.id ? a : b;
}

/** Keep a guarded event of one of Din's accounts if it's newer than what's kept. */
export async function rememberReplaceable(event: NostrEvent): Promise<void> {
  if (!guardedKind(event.kind)) return;
  const db = await openDb();
  if (!db) return;
  const kept = await cached(event.pubkey, event.kind);
  if (newer(kept, event) !== event || kept?.id === event.id) return;
  try {
    db.transaction(STORE, 'readwrite').objectStore(STORE).put(event, keyOf(event.pubkey, event.kind));
  } catch {
    // Not kept; the relays still answer next time.
  }
}

/** What the relays say is `pubkey`'s latest of `kind`, or null if they don't answer in time. */
async function fromRelays(nostr: Querier, pubkey: string, kind: number): Promise<NostrEvent | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), QUERY_TIMEOUT_MS);
  try {
    const events = await Promise.race([
      nostr.query([{ kinds: [kind], authors: [pubkey], limit: 1 }], { signal: controller.signal }),
      new Promise<NostrEvent[]>((resolve) => controller.signal.addEventListener('abort', () => resolve([]))),
    ]);
    let latest: NostrEvent | null = null;
    for (const event of events) {
      if (event.pubkey !== pubkey || event.kind !== kind || !verifyEvent(event)) continue;
      latest = newer(latest, event);
    }
    return latest;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether signing `template` as `pubkey` would wipe out most of the version
 * it replaces (replaceableGuard.ts's judgeReplacement), or null: not a
 * guarded kind, nothing to compare with, an event older than the latest (it
 * replaces nothing), or anything gone wrong.
 */
export async function checkReplacement(
  nostr: Querier,
  pubkey: string,
  template: { kind: number; content: string; tags: string[][]; created_at: number },
): Promise<ReplacementJudgement | null> {
  if (!guardedKind(template.kind)) return null;
  try {
    const [local, remote] = await Promise.all([cached(pubkey, template.kind), fromRelays(nostr, pubkey, template.kind)]);
    if (remote) void rememberReplaceable(remote);
    const latest = newer(local, remote);
    if (!latest || template.created_at < latest.created_at) return null;
    return judgeReplacement(latest, template);
  } catch {
    return null;
  }
}

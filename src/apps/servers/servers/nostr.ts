import { useMemo } from 'react';
import { NPool, NRelay1, type NostrEvent, type NostrFilter } from '@nostrify/nostrify';
import { useQuery } from '@tanstack/react-query';
import { parseAppNaddr, parsePubkey } from '@/lib/nip82';
import { NSITE_CATALOG_PUBKEYS, NSITE_CATALOG_RELAY } from '@/lib/nsiteCatalog';
import { fetchServerApp, fetchServerApps } from '@/lib/serverApps';
import type { CatalogApp, ServerInfo } from '@/lib/servers';
import type { Nip07 } from '@/sdk/din';
import { useServersStatus } from './bridge';

/**
 * Server apps on Nostr, for Discover (src/lib/serverApps.ts): read in this
 * window's own process from the user's read relays and the relay Din's
 * catalog is published to, as the App Store reads its catalog; nothing is
 * signed or published. Listed by Din's publishers, the user and the people
 * they follow; anyone's by address or npub.
 */

/** Where to look when the user has no relay list, or isn't signed in. */
const FALLBACK_RELAYS = ['wss://relay.ditto.pub', 'wss://relay.primal.net', 'wss://relay.damus.io'];

function signer(): Nip07 | null {
  return (window as Window & { nostr?: Nip07 }).nostr ?? null;
}

/** The relays the window's pool reads now. */
let routed: string[] = [NSITE_CATALOG_RELAY, ...FALLBACK_RELAYS];

let pool: NPool | null = null;

function poolFor(): NPool {
  pool ??= new NPool({
    open: (url) => new NRelay1(url),
    reqRouter: (filters) => new Map(routed.map((url) => [url, filters])),
    eventRouter: () => [],
    eoseTimeout: 600,
  });
  return pool;
}

async function query(filters: NostrFilter[], signal?: AbortSignal): Promise<NostrEvent[]> {
  const timeout = AbortSignal.timeout(10_000);
  return poolFor().query(filters, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

/** The signed-in user's pubkey, or null. */
function usePubkey(): string | null {
  const { data } = useQuery({
    queryKey: ['servers', 'nostr', 'pubkey'],
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    queryFn: async () => (await signer()?.getPublicKey().catch(() => null)) ?? null,
  });
  return data ?? null;
}

/** The user's read relays and who they follow, each from their own newest event; the pool reads their relays from then on. */
function useAccount(pubkey: string | null) {
  return useQuery({
    queryKey: ['servers', 'nostr', 'account', pubkey],
    enabled: !!pubkey,
    staleTime: 5 * 60_000,
    queryFn: async ({ signal }) => {
      const events = (await query([{ kinds: [10002], authors: [pubkey!], limit: 1 }, { kinds: [3], authors: [pubkey!], limit: 1 }], signal)).filter((e) => e.pubkey === pubkey);
      const newest = (kind: number) => events.filter((e) => e.kind === kind).sort((a, b) => b.created_at - a.created_at)[0];
      const relays = (newest(10002)?.tags ?? []).filter(([n, url, marker]) => n === 'r' && /^wss:\/\//.test(url ?? '') && marker !== 'write').map(([, url]) => url);
      const follows = (newest(3)?.tags ?? []).filter(([n, v]) => n === 'p' && /^[0-9a-f]{64}$/.test(v ?? '')).map(([, v]) => v);
      routed = [...new Set([NSITE_CATALOG_RELAY, ...(relays.length ? relays : FALLBACK_RELAYS)])];
      return { relays, follows };
    },
  });
}

/** Who Discover lists apps by: Din's publishers, the user, and the people they follow. */
function useAuthors(): { authors: string[]; ready: boolean } {
  const pubkey = usePubkey();
  const account = useAccount(pubkey);
  const authors = useMemo(() => {
    const set = new Set(NSITE_CATALOG_PUBKEYS);
    if (pubkey) set.add(pubkey);
    for (const p of account.data?.follows ?? []) set.add(p);
    return [...set];
  }, [pubkey, account.data]);
  return { authors, ready: !pubkey || !account.isPending };
}

function usePlatform(): string | null {
  return useServersStatus().data?.platform ?? null;
}

/** The server apps on Nostr Discover lists. */
export function useNostrServerApps() {
  const { authors, ready } = useAuthors();
  const platform = usePlatform();
  return useQuery({
    queryKey: ['servers', 'nostr', 'catalog', authors, platform],
    enabled: ready && !!platform,
    staleTime: 5 * 60_000,
    queryFn: ({ signal }) => fetchServerApps(authors, platform, query, signal),
  });
}

/** What a search names on Nostr: one app by its naddr1…, or every one a publisher's npub1… publishes. */
export function useNostrLookup(search: string) {
  const platform = usePlatform();
  const text = search.trim();
  const address = parseAppNaddr(text);
  const author = address ? null : parsePubkey(text);
  const result = useQuery({
    queryKey: ['servers', 'nostr', 'lookup', text, platform],
    enabled: (!!address || !!author) && !!platform,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<CatalogApp[]> => {
      if (address) {
        const app = await fetchServerApp(address, platform, query, signal);
        return app ? [app] : [];
      }
      return fetchServerApps([author!], platform, query, signal);
    },
  });
  return { ...result, isAddress: !!address || !!author };
}

/** The newest release of each app servers from Nostr were installed from, by server id. */
export function useNostrReleases(servers: ServerInfo[]) {
  const platform = usePlatform();
  const wanted = servers.flatMap((s) => (s.source?.nostr && !s.source.detached ? [{ id: s.id, pubkey: s.source.nostr.pubkey, identifier: s.source.nostr.identifier }] : []));
  const key = wanted.map((w) => `${w.id}:${w.pubkey}:${w.identifier}`).join(' ');
  const { data } = useQuery({
    queryKey: ['servers', 'nostr', 'releases', key, platform],
    enabled: wanted.length > 0 && !!platform,
    staleTime: 5 * 60_000,
    refetchInterval: 30 * 60_000,
    queryFn: async ({ signal }) => {
      const out = new Map<string, CatalogApp>();
      await Promise.all(
        wanted.map(async (w) => {
          const app = await fetchServerApp(w, platform, query, signal).catch(() => null);
          if (app) out.set(w.id, app);
        }),
      );
      return out;
    },
  });
  return data;
}

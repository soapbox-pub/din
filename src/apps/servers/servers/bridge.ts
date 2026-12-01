/**
 * The Servers app's view of din.system.servers: queries over the servers,
 * their logs and what they use, kept current by main's `servers:changed`
 * and a slow poll (containers stop and start behind Din's back), and over
 * the app stores' catalog, fetched again on `servers:catalog`.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDin } from '@/sdk/react';
import { needsSettings, type ServerInfo, type ServersBridge, type ServerState } from '@/lib/servers';

const KEY = ['servers'] as const;

export function useBridge(): ServersBridge | undefined {
  return useDin().system.servers;
}

/** The servers, replaced whenever main says they changed. */
export function useServers() {
  const bridge = useBridge();
  const queryClient = useQueryClient();
  useEffect(() => bridge?.onChanged((servers) => queryClient.setQueryData([...KEY, 'list'], servers)), [bridge, queryClient]);
  return useQuery({
    queryKey: [...KEY, 'list'],
    queryFn: () => bridge!.list(),
    enabled: !!bridge,
    refetchInterval: 5_000,
  });
}

export function useServersStatus() {
  const bridge = useBridge();
  return useQuery({
    queryKey: [...KEY, 'status'],
    queryFn: () => bridge!.status(),
    enabled: !!bridge,
    staleTime: Infinity,
    // Until they can run: Linux containers may be being installed.
    refetchInterval: (query) => (query.state.data && !query.state.data.available ? 3_000 : false),
  });
}

export function useServerLogs(id: string, service: string | null, enabled: boolean) {
  const bridge = useBridge();
  return useQuery({
    queryKey: [...KEY, 'logs', id, service],
    queryFn: () => bridge!.logs(id, { service: service ?? undefined, tail: 500 }),
    enabled: !!bridge && enabled,
    refetchInterval: 3_000,
  });
}

export function useServerStats(id: string, enabled: boolean) {
  const bridge = useBridge();
  return useQuery({
    queryKey: [...KEY, 'stats', id],
    queryFn: () => bridge!.stats(id),
    enabled: !!bridge && enabled,
    refetchInterval: 4_000,
  });
}

/** The stores' apps, fetched again when main says the stores changed. */
export function useCatalog() {
  const bridge = useBridge();
  const queryClient = useQueryClient();
  useEffect(() => bridge?.onCatalogChanged(() => void queryClient.invalidateQueries({ queryKey: [...KEY, 'catalog'] })), [bridge, queryClient]);
  return useQuery({
    queryKey: [...KEY, 'catalog'],
    queryFn: () => bridge!.catalog(),
    enabled: !!bridge,
    staleTime: 60_000,
  });
}

/** Whether anything of it is up: what stops it, restarts it, has logs to follow. */
export function isUp(server: ServerInfo): boolean {
  return server.state !== 'stopped' && server.state !== 'failed';
}

export function needsApproval(server: ServerInfo): boolean {
  return server.risks.length > 0 && !server.approved;
}

const DOT: Record<ServerState, string> = {
  stopped: 'bg-muted-foreground/50',
  starting: 'bg-warning motion-safe:animate-pulse',
  running: 'bg-success',
  degraded: 'bg-warning',
  stopping: 'bg-warning motion-safe:animate-pulse',
  failed: 'bg-destructive',
};

export function stateDotClass(server: ServerInfo): string {
  if (server.busy) return 'bg-warning motion-safe:animate-pulse';
  if (server.state === 'stopped' && (needsApproval(server) || needsSettings(server).length > 0)) return 'bg-warning';
  return DOT[server.state];
}

export function formatBytes(bytes: number): string {
  if (bytes < 1e6) return `${Math.max(0, Math.round(bytes / 1e3))} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

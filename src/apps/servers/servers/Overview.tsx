import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Box, Copy, FolderOpen, Loader2, Play, ShieldAlert } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import type { ServerContainer, ServerInfo, ServerNetwork, ServerStats } from '@/lib/servers';
import { cleanServersError, serverStateLabel } from '@/lib/servers';
import { cn } from '@/lib/utils';
import { PillButton, SegmentedControl, ToolButton } from '@/shared/appChrome';
import { toast } from '@/shared/toast';
import type { ServerAction } from './actions';
import { formatBytes, isUp, needsApproval, useServerLogs, useServerStats } from './bridge';
import { StateDot } from './Sidebar';

function Section({ title, trailing, children }: { title: string; trailing?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex min-h-8 items-center gap-2 px-1">
        <h3 className="flex-1 text-sm font-semibold">{title}</h3>
        {trailing}
      </div>
      {children}
    </section>
  );
}

function copy(text: string) {
  void navigator.clipboard.writeText(text).then(() => toast(`Copied ${text}`));
}

/** A server: what it's doing, its way in, its containers, its logs and where it's kept. */
export function Overview({
  server,
  working,
  onAction,
  onNetwork,
  onAutostart,
}: {
  server: ServerInfo;
  working: boolean;
  onAction: (action: ServerAction) => void;
  onNetwork: (network: ServerNetwork) => void;
  onAutostart: (autostart: boolean) => void;
}) {
  const up = isUp(server);
  const { data: stats } = useServerStats(server.id, up);
  const { config } = server;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-8 px-6 pt-6 pb-10">
        <header className="flex flex-wrap items-center gap-4">
          <div className="grid size-16 shrink-0 place-items-center rounded-2xl bg-card clay">
            <Box className="size-8 text-ink-accent" strokeWidth={1.5} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-[family-name:var(--font-title)] text-2xl font-semibold tracking-tight">{config.name}</h2>
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <StateDot server={server} />
              {serverStateLabel(server)}
              {config.description && <span className="truncate"> · {config.description}</span>}
            </p>
          </div>
          {up ? (
            server.url && (
              <PillButton variant="primary" onClick={() => onAction('open')}>
                <ArrowUpRight aria-hidden />
                {config.entry?.web === false ? 'Copy Address' : 'Open'}
              </PillButton>
            )
          ) : needsApproval(server) ? (
            <PillButton variant="primary" onClick={() => onAction('approve')} disabled={working}>
              <ShieldAlert aria-hidden />
              Review and Allow…
            </PillButton>
          ) : (
            <PillButton variant="primary" onClick={() => onAction('start')} disabled={working}>
              {working ? <Loader2 className="animate-spin" aria-hidden /> : <Play aria-hidden />}
              Start
            </PillButton>
          )}
        </header>

        {server.error && (
          <div role="alert" className="flex gap-3 rounded-xl bg-destructive/10 p-4 text-sm">
            <AlertTriangle className="mt-0.5 size-4.5 shrink-0 text-destructive" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{server.state === 'failed' ? 'It couldn’t start' : 'Something went wrong'}</p>
              <p className="font-mono text-xs break-words whitespace-pre-wrap text-muted-foreground">{server.error}</p>
            </div>
          </div>
        )}

        {needsApproval(server) && (
          <div className="flex gap-3 rounded-xl bg-warning/10 p-4 text-sm">
            <ShieldAlert className="mt-0.5 size-4.5 shrink-0 text-warning" aria-hidden />
            <div className="min-w-0 space-y-2">
              <p className="font-medium">It won’t start until you allow what it asks for</p>
              <ul className="list-disc space-y-0.5 pl-5 text-muted-foreground">
                {server.risks.map((r) => (
                  <li key={r}>{r}</li>
                ))}
              </ul>
            </div>
          </div>
        )}

        <Section title="Way In">
          <div className="space-y-3 rounded-xl bg-card p-4 clay">
            {server.url ? (
              <>
                <Address label="On this computer" url={server.url} web={config.entry?.web !== false} live={up} />
                {server.lanUrl && <Address label="On your network" url={server.lanUrl} web={config.entry?.web !== false} live={up} />}
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <span className="text-sm text-muted-foreground">Who can reach it</span>
                  <SegmentedControl
                    label="Who can reach it"
                    value={config.network}
                    disabled={working}
                    onValueChange={onNetwork}
                    options={[
                      { value: 'local', label: 'This computer' },
                      { value: 'lan', label: 'Your network' },
                    ]}
                  />
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                It has no way in yet: choose the service and port people use in{' '}
                <button type="button" className="font-medium text-ink-accent underline-offset-2 hover:underline" onClick={() => onAction('settings')}>
                  Settings
                </button>
                .
              </p>
            )}
          </div>
        </Section>

        <Section title="Containers">
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl bg-card clay">
            {server.containers.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                {server.services.length ? `Not created yet: ${server.services.join(', ')}.` : 'Its compose file has no services.'}
              </p>
            ) : (
              server.containers.map((c) => <ContainerRow key={c.id} container={c} stats={stats?.find((s) => s.name === c.name)} />)
            )}
          </div>
        </Section>

        <Logs server={server} />

        <Section title="Details">
          <div className="divide-y divide-border/60 rounded-xl bg-card clay">
            <label className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                Start when the computer starts
                <span className="block text-xs text-muted-foreground">It runs with nobody signed in, and with Din closed.</span>
              </span>
              <Switch checked={config.autostart} disabled={working} onCheckedChange={onAutostart} />
            </label>
            <div className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                Folder
                <span className="block truncate font-mono text-xs text-muted-foreground">{server.dir}</span>
              </span>
              <ToolButton label="Show in Files" size="sm" onClick={() => onAction('showInFiles')}>
                <FolderOpen className="size-4.5" strokeWidth={1.75} />
              </ToolButton>
            </div>
          </div>
        </Section>
      </div>
    </div>
  );
}

function Address({ label, url, web, live }: { label: string; url: string; web: boolean; live: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="truncate font-mono text-sm">{url}</p>
      </div>
      <ToolButton label={`Copy ${url}`} size="sm" onClick={() => copy(url)}>
        <Copy className="size-4" strokeWidth={1.75} />
      </ToolButton>
      {web && (
        <ToolButton label={`Open ${url}`} size="sm" disabled={!live} onClick={() => void window.open(url)}>
          <ArrowUpRight className="size-4.5" strokeWidth={1.75} />
        </ToolButton>
      )}
    </div>
  );
}

const CONTAINER_DOT: Record<string, string> = {
  running: 'bg-success',
  restarting: 'bg-warning motion-safe:animate-pulse',
  paused: 'bg-warning',
  created: 'bg-muted-foreground/50',
  exited: 'bg-muted-foreground/50',
};

function ContainerRow({ container: c, stats }: { container: ServerContainer; stats?: ServerStats }) {
  const bad = c.health === 'unhealthy' || c.state === 'restarting' || (c.state === 'exited' && !/Exited \(0\)/.test(c.status));
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', bad ? 'bg-destructive' : (CONTAINER_DOT[c.state] ?? 'bg-muted-foreground/50'))} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{c.service || c.name}</p>
        <p className="truncate font-mono text-xs text-muted-foreground" title={c.image}>
          {c.image}
        </p>
      </div>
      <div className="shrink-0 text-right text-xs text-muted-foreground tabular-nums">
        <p>{c.status}</p>
        {stats && c.state === 'running' && (
          <p>
            {stats.cpuPercent.toFixed(1)}% CPU · {formatBytes(stats.memoryBytes)}
          </p>
        )}
      </div>
    </div>
  );
}

/** What its containers have said, followed while it runs. */
function Logs({ server }: { server: ServerInfo }) {
  const [service, setService] = useState<string | null>(null);
  const shownService = service && server.services.includes(service) ? service : null;
  const hasAny = server.containers.length > 0 || server.state === 'starting' || server.state === 'failed';
  const { data, error, isLoading } = useServerLogs(server.id, shownService, hasAny);
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [data]);

  return (
    <Section
      title="Logs"
      trailing={
        server.services.length > 1 && (
          <SegmentedControl
            label="Whose logs"
            value={shownService ?? ''}
            onValueChange={(v) => setService(v || null)}
            options={[{ value: '', label: 'All' }, ...server.services.map((s) => ({ value: s, label: s }))]}
          />
        )
      }
    >
      <pre
        ref={ref}
        role="log"
        aria-label="Logs"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        className="h-80 overflow-auto rounded-xl bg-foreground/[0.04] p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/85"
      >
        {!hasAny
          ? 'It hasn’t run yet.'
          : error
            ? cleanServersError(error)
            : isLoading
              ? 'Loading…'
              : data?.trim() || 'Nothing yet.'}
      </pre>
    </Section>
  );
}

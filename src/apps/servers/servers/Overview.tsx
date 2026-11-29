import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Box, Copy, FolderOpen, Loader2, Play, ShieldAlert } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import type { ServerContainer, ServerInfo, ServerNetwork, ServerPort, ServerStats } from '@/lib/servers';
import { cleanServersError, serverStateLabel, webPort } from '@/lib/servers';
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

/** A server: what it's doing, its ports, its containers, its logs and where it's kept. */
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
  const web = webPort(server);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-8 px-6 pt-6 pb-10">
        <header className="flex flex-wrap items-center gap-4">
          <div className="grid size-16 shrink-0 place-items-center rounded-2xl bg-card clay">
            <Box className="size-8 text-ink-accent" strokeWidth={1.5} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-[family-name:var(--font-title)] text-2xl font-semibold tracking-tight">{server.id}</h2>
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <StateDot server={server} />
              {serverStateLabel(server)}
            </p>
          </div>
          {up ? (
            web && (
              <PillButton variant="primary" onClick={() => onAction('open')}>
                <ArrowUpRight aria-hidden />
                Open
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

        <Section title="Ports">
          <div className="overflow-hidden rounded-xl bg-card clay">
            {server.ports.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">Its compose file publishes no ports, so nothing outside its containers can reach it.</p>
            ) : (
              <>
                <div className="divide-y divide-border/60">
                  {server.ports.map((p) => (
                    <PortRow key={`${p.service}:${p.containerPort}/${p.protocol}`} port={p} lan={server.network === 'lan'} />
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-3 border-t border-border/60 px-4 py-3">
                  <span className="min-w-0 flex-1 text-sm text-muted-foreground">Who can reach them</span>
                  <SegmentedControl
                    label="Who can reach them"
                    value={server.network}
                    disabled={working}
                    onValueChange={onNetwork}
                    options={[
                      { value: 'local', label: 'This computer' },
                      { value: 'lan', label: 'Your network' },
                    ]}
                  />
                </div>
              </>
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
              <Switch checked={server.autostart} disabled={working} onCheckedChange={onAutostart} />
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

/** A port compose.yaml publishes: where it is here (and on the network), and Open for a web page. */
function PortRow({ port, lan }: { port: ServerPort; lan: boolean }) {
  const kind = port.web === true ? 'Web page' : port.protocol === 'udp' ? 'UDP' : port.web === false ? 'TCP' : 'Not running';
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="truncate font-mono text-sm">{port.url ?? `Port ${port.containerPort}, published when it runs`}</p>
        <p className="truncate text-xs text-muted-foreground">
          {kind} · {port.service}:{port.containerPort}
          {lan && port.lanUrl && <> · {port.lanUrl} on your network</>}
        </p>
      </div>
      {port.url && (
        <ToolButton label={`Copy ${port.url}`} size="sm" onClick={() => copy(port.url!)}>
          <Copy className="size-4" strokeWidth={1.75} />
        </ToolButton>
      )}
      {port.web && port.url && (
        <ToolButton label={`Open ${port.url}`} size="sm" onClick={() => void window.open(port.url!)}>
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

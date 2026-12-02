import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Copy, Eye, EyeOff, FolderOpen, Loader2, Play, RefreshCw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import type { CatalogApp, ServerContainer, ServerInfo, ServerStats } from '@/lib/servers';
import { cleanServersError, needsSettings, serverOrigin, serverStateLabel } from '@/lib/servers';
import { cn } from '@/lib/utils';
import { PillButton, SegmentedControl, ToolButton } from '@/shared/appChrome';
import { toast } from '@/shared/toast';
import type { ServerAction } from './actions';
import { formatBytes, isUp, needsApproval, useServerLogs, useServerStats } from './bridge';
import { ServerIcon } from './ServerIcon';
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

function copy(text: string, what = text) {
  void navigator.clipboard.writeText(text).then(() => toast(`Copied ${what}`));
}

/** A server: what it's doing, where to open it, how to sign in, where it came from, its containers and logs. */
export function Overview({
  server,
  app,
  working,
  onAction,
  onAutostart,
  onSettings,
}: {
  server: ServerInfo;
  /** Its app in its store, or its newest release on Nostr, for what's new in an update. */
  app: CatalogApp | null;
  working: boolean;
  onAction: (action: ServerAction) => void;
  onAutostart: (autostart: boolean) => void;
  /** Keep its settings, and start it with them when `start`. */
  onSettings: (settings: Record<string, string>, start: boolean) => Promise<void>;
}) {
  const up = isUp(server);
  const unset = needsSettings(server);
  const { data: stats } = useServerStats(server.id, up);
  const source = server.source;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-8 px-6 pt-6 pb-10">
        <header className="flex flex-wrap items-center gap-4">
          <ServerIcon src={server.icon} className="size-16" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate font-[family-name:var(--font-title)] text-2xl font-semibold tracking-tight">{server.name}</h2>
            {server.tagline && <p className="truncate text-sm text-muted-foreground">{server.tagline}</p>}
            <p className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <StateDot server={server} />
              {serverStateLabel(server)}
              {working && <Loader2 className="size-3.5 animate-spin" aria-label="Working" />}
            </p>
          </div>
          {up ? (
            server.url && (
              <PillButton variant="primary" onClick={() => onAction('open')}>
                <ArrowUpRight aria-hidden />
                Open
              </PillButton>
            )
          ) : needsApproval(server) ? (
            <PillButton variant="primary" onClick={() => onAction('approve')} disabled={working || !!server.busy}>
              <ShieldAlert aria-hidden />
              Review and Allow…
            </PillButton>
          ) : (
            <PillButton variant="primary" onClick={() => onAction('start')} disabled={working || !!server.busy || unset.length > 0}>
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

        {!up && unset.length > 0 && (
          <div className="flex gap-3 rounded-xl bg-warning/10 p-4 text-sm">
            <SlidersHorizontal className="mt-0.5 size-4.5 shrink-0 text-warning" aria-hidden />
            <p className="min-w-0 font-medium">It won’t start until it has {unset.map((s) => s.label).join(', ')}: fill {unset.length > 1 ? 'them' : 'it'} in under Settings.</p>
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

        {source?.updateAvailable && (
          <div className="flex flex-wrap items-start gap-3 rounded-xl bg-selected p-4 text-sm">
            <RefreshCw className="mt-0.5 size-4.5 shrink-0 text-ink-accent" aria-hidden />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-medium">
                Version {source.latest} is available{source.version ? `; this is ${source.version}` : ''}
              </p>
              {app?.releaseNotes && <p className="line-clamp-6 whitespace-pre-line text-muted-foreground">{app.releaseNotes}</p>}
              {source.modified && (
                <p className="text-muted-foreground">
                  {source.kind === 'nostr' ? 'Its compose file was changed since it was installed: updating replaces it with the release’s.' : 'Its files were changed since it was installed: updating replaces them with the store’s.'}
                </p>
              )}
            </div>
            <PillButton size="sm" variant="primary" onClick={() => onAction('update')} disabled={working || !!server.busy || needsApproval(server)}>
              Update
            </PillButton>
          </div>
        )}

        {server.credentials && <SignIn credentials={server.credentials} />}

        {server.secrets.length > 0 && <Secrets secrets={server.secrets} />}

        {server.settings.length > 0 && (
          <SettingsForm key={JSON.stringify(server.settings)} server={server} working={working || !!server.busy} onSave={onSettings} />
        )}

        <Section title="Containers">
          <div className="divide-y divide-border/60 overflow-hidden rounded-xl bg-card clay">
            {server.containers.length === 0 ? (
              <p className="px-4 py-3 text-sm text-muted-foreground">
                {server.services.length ? `Not created yet: ${server.services.join(', ')}.` : 'None yet.'}
              </p>
            ) : (
              server.containers.map((c) => <ContainerRow key={c.id} container={c} stats={stats?.find((s) => s.name === c.name)} />)
            )}
          </div>
        </Section>

        <Logs server={server} />

        <Section title="Details">
          <div className="divide-y divide-border/60 rounded-xl bg-card clay">
            {server.url && (
              <div className="flex items-center gap-3 px-4 py-3">
                <span className="min-w-0 flex-1 text-sm">
                  Address
                  <span className="block truncate font-mono text-xs text-muted-foreground">{server.url}</span>
                  <span className="block text-xs text-muted-foreground">On this computer only</span>
                </span>
                <ToolButton label={`Copy ${server.url}`} size="sm" onClick={() => copy(server.url!)}>
                  <Copy className="size-4" strokeWidth={1.75} />
                </ToolButton>
              </div>
            )}
            <label className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                Start when the computer starts
                <span className="block text-xs text-muted-foreground">It runs with nobody signed in, and with Din closed.</span>
              </span>
              <Switch checked={server.autostart} disabled={working} onCheckedChange={onAutostart} />
            </label>
            <div className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                {serverOrigin(server)}
                <span className="block truncate text-xs text-muted-foreground">
                  {source
                    ? [
                        `${source.app}${source.version ? ` ${source.version}` : ''}`,
                        source.detached ? 'updated only by you' : source.kind === 'nostr' ? 'updates from its publisher' : source.latest === null ? 'no longer in the store' : 'updates from the store',
                      ].join(' · ')
                    : server.local
                      ? 'Run where it is; only you change it'
                      : 'Only you change it'}
                </span>
              </span>
              {source && !source.detached && (
                <PillButton size="sm" onClick={() => onAction('detach')} disabled={working || !!server.busy}>
                  Detach…
                </PillButton>
              )}
            </div>
            <div className="flex items-center gap-3 px-4 py-3">
              <span className="min-w-0 flex-1 text-sm">
                {server.file ? 'Compose file' : 'Folder'}
                <span className="block truncate font-mono text-xs text-muted-foreground">{server.file ?? server.dir}</span>
              </span>
              <ToolButton label="Show in Files" size="sm" onClick={() => onAction('showInFiles')}>
                <FolderOpen className="size-4.5" strokeWidth={1.75} />
              </ToolButton>
            </div>
          </div>
        </Section>

        {server.description && (
          <Section title="About">
            <p className="px-1 text-sm leading-relaxed whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{server.description}</p>
          </Section>
        )}
      </div>
    </div>
  );
}

/**
 * A compose file's settings: each variable it reads (its label from
 * `${VAR:?Label}`, its default from `${VAR:-default}`), saved to the server.
 * One that needs a setting to start starts once it's saved; one that's
 * running takes them when it's restarted.
 */
function SettingsForm({ server, working, onSave }: { server: ServerInfo; working: boolean; onSave: (settings: Record<string, string>, start: boolean) => Promise<void> }) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(server.settings.map((s) => [s.name, s.value ?? ''])));
  const [saving, setSaving] = useState(false);
  const blocked = server.settings.some((s) => s.required && !values[s.name]?.trim());
  const dirty = server.settings.some((s) => (s.value ?? '') !== (values[s.name] ?? ''));
  const startAfter = needsSettings(server).length > 0 && !isUp(server);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    void onSave(values, startAfter).finally(() => setSaving(false));
  };
  return (
    <Section title="Settings">
      <form onSubmit={submit} className="divide-y divide-border/60 rounded-xl bg-card clay">
        {server.settings.map((s) => (
          <label key={s.name} className="flex flex-col gap-2 px-4 py-3 @xl:flex-row @xl:items-center @xl:gap-4">
            <span className="min-w-0 flex-1 text-sm">
              {s.label}
              {s.required && <span className="text-muted-foreground"> (required)</span>}
              <span className="block truncate font-mono text-xs text-muted-foreground">{s.name}</span>
            </span>
            <Input
              value={values[s.name] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [s.name]: e.target.value }))}
              placeholder={s.fallback ?? (s.required ? 'Required' : 'Not set')}
              aria-label={s.label}
              aria-invalid={s.required && !values[s.name]?.trim() ? true : undefined}
              spellCheck={false}
              autoComplete="off"
              disabled={working}
              className="@xl:w-72"
            />
          </label>
        ))}
        <div className="flex items-center gap-3 px-4 py-3">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">{isUp(server) ? 'It takes new settings when it’s restarted.' : 'Kept with the server, on this computer.'}</p>
          <PillButton type="submit" size="sm" variant="primary" disabled={working || saving || blocked || (!dirty && !startAfter)}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            {startAfter ? 'Save and Start' : 'Save'}
          </PillButton>
        </div>
      </form>
    </Section>
  );
}

/** The secrets Din made it (a password to sign in to its page, say), hidden until asked for. */
function Secrets({ secrets }: { secrets: ServerInfo['secrets'] }) {
  const [shown, setShown] = useState<Set<string>>(new Set());
  const toggle = (name: string) =>
    setShown((s) => {
      const next = new Set(s);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  return (
    <Section title="Secrets">
      <div className="divide-y divide-border/60 rounded-xl bg-card clay">
        {secrets.map(({ name, value }) => (
          <div key={name} className="flex items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1 text-sm">
              <span className="font-mono">{name}</span>
              <span className="block truncate font-mono text-xs text-muted-foreground">{shown.has(name) ? value : '••••••••••••'}</span>
            </span>
            <ToolButton label={shown.has(name) ? `Hide ${name}` : `Show ${name}`} size="sm" onClick={() => toggle(name)}>
              {shown.has(name) ? <EyeOff className="size-4" strokeWidth={1.75} /> : <Eye className="size-4" strokeWidth={1.75} />}
            </ToolButton>
            <ToolButton label={`Copy ${name}`} size="sm" onClick={() => copy(value, name)}>
              <Copy className="size-4" strokeWidth={1.75} />
            </ToolButton>
          </div>
        ))}
      </div>
    </Section>
  );
}

/** What to sign in with: its app's default, or the password Din derived for it. */
function SignIn({ credentials }: { credentials: NonNullable<ServerInfo['credentials']> }) {
  const [shown, setShown] = useState(false);
  return (
    <Section title="Sign In">
      <div className="divide-y divide-border/60 rounded-xl bg-card clay">
        {credentials.username && (
          <div className="flex items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1 text-sm">
              Username
              <span className="block truncate font-mono text-xs text-muted-foreground">{credentials.username}</span>
            </span>
            <ToolButton label="Copy the username" size="sm" onClick={() => copy(credentials.username!, 'the username')}>
              <Copy className="size-4" strokeWidth={1.75} />
            </ToolButton>
          </div>
        )}
        {credentials.password && (
          <div className="flex items-center gap-3 px-4 py-3">
            <span className="min-w-0 flex-1 text-sm">
              Password
              <span className="block truncate font-mono text-xs text-muted-foreground">{shown ? credentials.password : '••••••••••••'}</span>
            </span>
            <ToolButton label={shown ? 'Hide the password' : 'Show the password'} size="sm" onClick={() => setShown((s) => !s)}>
              {shown ? <EyeOff className="size-4" strokeWidth={1.75} /> : <Eye className="size-4" strokeWidth={1.75} />}
            </ToolButton>
            <ToolButton label="Copy the password" size="sm" onClick={() => copy(credentials.password!, 'the password')}>
              <Copy className="size-4" strokeWidth={1.75} />
            </ToolButton>
          </div>
        )}
      </div>
    </Section>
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
        server.services.length > 1 &&
        server.services.length <= 6 && (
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
        {!hasAny ? 'It hasn’t run yet.' : error ? cleanServersError(error) : isLoading ? 'Loading…' : data?.trim() || 'Nothing yet.'}
      </pre>
    </Section>
  );
}

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Check, Copy, Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import type { CatalogApp, ServerInfo, ServersCatalog } from '@/lib/servers';
import { cn } from '@/lib/utils';
import { PillButton } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { settingsGroup } from '@/shared/settingsChromeStyles';
import { MoreSentinel } from '@/shared/store/common';
import { appKey, categoryName } from './categories';
import { ServerIcon } from './ServerIcon';

function matches(app: CatalogApp, q: string): boolean {
  return [app.name, app.id, app.tagline, app.category, app.developer, app.description].some((f) => f?.toLowerCase().includes(q));
}

/** The apps' categories, the biggest first. */
function categories(apps: CatalogApp[]): string[] {
  const counts = new Map<string, number>();
  for (const a of apps) if (a.category) counts.set(a.category.toLowerCase(), (counts.get(a.category.toLowerCase()) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
}

/**
 * The stores' apps to choose from: a category at a time (or all), or what a
 * search finds across them.
 */
const PAGE = 48;

export const Discover = memo(function Discover({
  catalog,
  loading,
  search,
  lookup,
  onOpen,
}: {
  catalog: ServersCatalog | undefined;
  loading: boolean;
  search: string;
  /** What an naddr1… or npub1… in the search names on Nostr, in place of a search. */
  lookup: { apps: CatalogApp[]; loading: boolean } | null;
  onOpen: (app: CatalogApp) => void;
}) {
  const [category, setCategory] = useState<string | null>(null);
  const apps = useMemo(() => catalog?.apps ?? [], [catalog]);
  const cats = useMemo(() => categories(apps), [apps]);
  const q = search.trim().toLowerCase();
  const shown = useMemo(
    () => (lookup ? lookup.apps : q ? apps.filter((a) => matches(a, q)) : category ? apps.filter((a) => a.category?.toLowerCase() === category) : apps),
    [apps, q, category, lookup],
  );
  const pending = lookup ? lookup.loading : loading;
  const failing = catalog?.stores.filter((s) => s.error) ?? [];
  // A page of cards at a time, more as the end comes near: four hundred at
  // once is too many to lay out and paint.
  // A new search or category starts again at the first page.
  const listKey = `${q}\u0000${category ?? ''}`;
  const [paged, setPaged] = useState({ key: listKey, count: PAGE });
  const count = paged.key === listKey ? paged.count : PAGE;
  const more = useCallback(() => setPaged((p) => ({ key: listKey, count: (p.key === listKey ? p.count : PAGE) + PAGE })), [listKey]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-5xl flex-col gap-6 p-4 @2xl:p-6">
        {!q && (
          <header className="flex flex-col gap-2 pt-2">
            <h1 className="font-[family-name:var(--font-title)] text-4xl font-semibold tracking-tight">Discover</h1>
            <p className="max-w-2xl text-lg text-muted-foreground">
              Self-hosted apps to run on this computer, published on Nostr by Din’s publishers and the people you follow, and in app stores. They keep running with Din closed, and start when the computer does.
            </p>
          </header>
        )}

        {failing.map((s) => (
          <p key={s.url} role="alert" className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {s.name}: {s.error}
          </p>
        ))}

        {!q && cats.length > 1 && (
          <div role="tablist" aria-label="Categories" className="-mx-1 flex flex-wrap gap-2 px-1">
            {[null, ...cats].map((c) => (
              <button
                key={c ?? 'all'}
                type="button"
                role="tab"
                aria-selected={category === c}
                onClick={() => setCategory(c)}
                className={cn(
                  'h-8 rounded-full px-3.5 text-sm font-medium transition-colors',
                  focusRing,
                  category === c ? 'bg-selected text-foreground' : 'bg-foreground/[0.05] text-muted-foreground hover:bg-foreground/[0.09] hover:text-foreground',
                )}
              >
                {c ? categoryName(c) : 'All'}
              </button>
            ))}
          </div>
        )}

        {q && <h2 className="text-lg font-semibold [overflow-wrap:anywhere]">{lookup ? 'On Nostr' : `Results for “${search.trim()}”`}</h2>}

        {pending && (lookup || !catalog) ? (
          <CatalogSkeleton />
        ) : shown.length === 0 ? (
          <div className="rounded-xl border border-dashed px-8 py-12 text-center text-muted-foreground">
            {lookup
              ? 'No server app is published there on your relays.'
              : q
              ? `No apps match “${search.trim()}”.`
              : catalog && !catalog.stores.length
                ? 'There are no app stores. Add one in the App Stores window.'
                : 'No apps yet. The stores may still be being fetched; check the App Stores window.'}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3">
              {shown.slice(0, count).map((app) => (
                <AppCard key={appKey(app)} app={app} onOpen={onOpen} />
              ))}
            </div>
            {count < shown.length && <MoreSentinel onReached={more} paused={false} />}
          </>
        )}
      </div>
    </div>
  );
});

const AppCard = memo(function AppCard({ app, onOpen }: { app: CatalogApp; onOpen: (app: CatalogApp) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(app)}
      // Off screen, a card is neither laid out nor painted.
      className={cn('flex min-w-0 flex-col gap-3 rounded-xl bg-card p-4 text-left clay [contain-intrinsic-size:auto_136px] [content-visibility:auto] hover:bg-card/80', focusRing)}
    >
      <div className="flex w-full items-center gap-3">
        <ServerIcon src={app.icon} className="size-14" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold">{app.name}</p>
          <p className="truncate text-xs text-muted-foreground">{app.category ? categoryName(app.category.toLowerCase()) : app.storeName}</p>
        </div>
        {app.installed.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-foreground/[0.07] px-2 py-0.5 text-xs font-medium text-muted-foreground">
            <Check className="size-3" aria-hidden />
            Installed
          </span>
        )}
      </div>
      <p className="line-clamp-2 min-h-10 text-sm text-muted-foreground [overflow-wrap:anywhere]">{app.tagline}</p>
    </button>
  );
});

function CatalogSkeleton() {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-3">
      {Array.from({ length: 9 }, (_, i) => (
        <div key={i} className="flex flex-col gap-3 rounded-xl bg-card p-4 clay">
          <div className="flex items-center gap-3">
            <Skeleton className="size-14 rounded-[22%]" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-2/5" />
              <Skeleton className="h-3 w-1/4" />
            </div>
          </div>
          <Skeleton className="h-4 w-4/5" />
        </div>
      ))}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1e9) return `${Math.round(bytes / 1e6)} MB`;
  return `${(bytes / 1e9).toFixed(1)} GB`;
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * An app's page: its screenshots, what it is, what's new in it, and
 * Install (or Open, and Install Another Copy where it can run twice).
 */
export function AppPage({
  app,
  catalog,
  servers,
  installing,
  onInstall,
  onOpenServer,
}: {
  app: CatalogApp;
  catalog: ServersCatalog | undefined;
  servers: ServerInfo[];
  installing: boolean;
  onInstall: (app: CatalogApp, copy: boolean) => void;
  onOpenServer: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const installed = servers.filter((s) => app.installed.includes(s.id));
  const nameOf = (dep: string) => catalog?.apps.find((a) => a.id === dep)?.name ?? dep;
  const missing = app.dependencies.filter((dep) => !servers.some((s) => s.app === dep));
  const [copied, setCopied] = useState(false);

  return (
    <div ref={ref} tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto outline-none" aria-label={`${app.name}`}>
      <div className="border-b border-border/60">
        <div className="mx-auto flex max-w-5xl flex-col gap-4 p-4 @2xl:flex-row @2xl:items-center @2xl:gap-6 @2xl:p-6">
          <ServerIcon src={app.icon} className="size-24 drop-shadow-md @2xl:size-28" />
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div className="min-w-0">
              <h1 className="font-[family-name:var(--font-title)] text-4xl font-semibold tracking-tight break-words">{app.name}</h1>
              {app.tagline && <p className="mt-1 text-lg text-muted-foreground">{app.tagline}</p>}
              <p className="mt-1 text-sm text-muted-foreground">
                {[app.developer && `by ${app.developer}`, app.version && `version ${app.version}`].filter(Boolean).join(' · ')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {installed.length > 0 ? (
                <>
                  <PillButton variant="primary" onClick={() => onOpenServer(installed[0].id)}>
                    <ArrowUpRight aria-hidden />
                    {installed.length > 1 ? `Show ${installed[0].name}` : 'Show Server'}
                  </PillButton>
                  {app.copies && (
                    <PillButton onClick={() => onInstall(app, true)} disabled={installing || missing.length > 0}>
                      {installing && <Loader2 className="animate-spin" aria-hidden />}
                      Install Another Copy
                    </PillButton>
                  )}
                </>
              ) : (
                <PillButton variant="primary" onClick={() => onInstall(app, false)} disabled={installing || missing.length > 0}>
                  {installing && <Loader2 className="animate-spin" aria-hidden />}
                  Install
                </PillButton>
              )}
              {app.website && /^https:\/\//.test(app.website) && (
                <PillButton onClick={() => void window.open(app.website!)}>
                  <ArrowUpRight aria-hidden />
                  Website
                </PillButton>
              )}
            </div>
            {missing.length > 0 && (
              <p className="text-sm text-muted-foreground">It needs {missing.map(nameOf).join(' and ')} installed first.</p>
            )}
          </div>
        </div>
      </div>

      <div className="mx-auto flex max-w-5xl flex-col gap-8 p-4 @2xl:p-6">
        <Gallery app={app} />

        {app.description && <p className="max-w-prose text-base leading-relaxed whitespace-pre-line [overflow-wrap:anywhere]">{app.description}</p>}

        {app.releaseNotes && (
          <section className="flex flex-col gap-2" aria-label="What’s new">
            <h2 className="text-lg font-semibold">What’s New{app.version ? ` in ${app.version}` : ''}</h2>
            <p className="max-w-prose text-sm leading-relaxed whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{app.releaseNotes}</p>
          </section>
        )}

        <section className="flex flex-col gap-2" aria-label="Information">
          <h2 className="text-lg font-semibold">Information</h2>
          <dl className={cn(settingsGroup, 'text-sm')}>
            {app.version && <InfoRow label="Version">{app.version}</InfoRow>}
            {app.category && <InfoRow label="Category">{categoryName(app.category.toLowerCase())}</InfoRow>}
            {app.developer && <InfoRow label="Developer">{app.developer}</InfoRow>}
            <InfoRow label={app.nostr ? 'From' : 'Store'}>{app.storeName}</InfoRow>
            {app.publisher && (
              <InfoRow label="Publisher">
                <span className="font-mono text-xs" title={app.publisher}>{`${app.publisher.slice(0, 12)}…${app.publisher.slice(-6)}`}</span>
              </InfoRow>
            )}
            {app.dependencies.length > 0 && <InfoRow label="Needs">{app.dependencies.map(nameOf).join(', ')}</InfoRow>}
            {app.installSize && <InfoRow label="Size">{formatSize(app.installSize)}</InfoRow>}
            {app.port && <InfoRow label="Opens at">{`localhost:${app.port}`}</InfoRow>}
            {(app.defaultUsername || app.defaultPassword) && (
              <InfoRow label="Signs in with">
                <span className="inline-flex items-center gap-2">
                  <span className="font-mono text-xs">{[app.defaultUsername, app.defaultPassword].filter(Boolean).join(' / ')}</span>
                  {app.defaultPassword && (
                    <button
                      type="button"
                      aria-label={copied ? 'Password copied' : 'Copy the password'}
                      onClick={() => void navigator.clipboard.writeText(app.defaultPassword!).then(() => setCopied(true))}
                      className={cn('grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-foreground/10 hover:text-foreground', focusRing)}
                    >
                      {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                    </button>
                  )}
                </span>
              </InfoRow>
            )}
            {!app.copies && <InfoRow label="Copies">One per computer</InfoRow>}
          </dl>
        </section>
      </div>
    </div>
  );
}

/** Its screenshots in a shelf; one opens full size. */
function Gallery({ app }: { app: CatalogApp }) {
  const [open, setOpen] = useState<number | null>(null);
  const [failed, setFailed] = useState<Set<string>>(new Set());
  const shots = app.gallery.filter((src) => !failed.has(src));
  if (!shots.length) return null;
  const current = open === null ? null : (shots[open] ?? null);
  return (
    <section aria-label="Screenshots">
      <div className="-mx-1 flex snap-x snap-mandatory gap-4 overflow-x-auto px-1 pb-2">
        {shots.map((src, i) => (
          <button
            key={src}
            type="button"
            onClick={() => setOpen(i)}
            aria-label={`Screenshot ${i + 1} of ${app.name}, full size`}
            className={cn('shrink-0 snap-start overflow-hidden rounded-xl border border-border bg-muted shadow-sm', focusRing)}
          >
            <img
              src={src}
              alt={`Screenshot ${i + 1} of ${app.name}`}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setFailed((f) => new Set(f).add(src))}
              className="block h-56 w-auto max-w-none object-contain"
            />
          </button>
        ))}
      </div>
      <Dialog open={current !== null} onOpenChange={(next) => !next && setOpen(null)}>
        <DialogContent
          className="max-h-[calc(100%-2rem)] gap-3 p-3 sm:max-w-[min(calc(100%-2rem),72rem)]"
          onKeyDown={(e) => {
            if (open === null) return;
            if (e.key === 'ArrowRight') setOpen((open + 1) % shots.length);
            if (e.key === 'ArrowLeft') setOpen((open - 1 + shots.length) % shots.length);
          }}
        >
          <DialogTitle className="pr-8 text-sm font-medium">
            {app.name}, screenshot {(open ?? 0) + 1} of {shots.length}
          </DialogTitle>
          {current && <img src={current} alt="" referrerPolicy="no-referrer" className="max-h-[calc(100vh-8rem)] w-full rounded-md object-contain" />}
        </DialogContent>
      </Dialog>
    </section>
  );
}


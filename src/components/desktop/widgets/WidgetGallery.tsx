import { useMemo, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNostr } from '@nostrify/react';
import type { NostrEvent } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';
import { AlertTriangle, FolderOpen, Plus, Search, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useFilePicker } from '@/contexts/FilePickerContext';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAuthor } from '@/hooks/useAuthor';
import { useDesktopTheme } from '@/hooks/useDesktopTheme';
import { GuestSurface } from '@/platform/GuestSurface';
import { guestsAvailable } from '@/platform/guest';
import type { AppComponentProps } from '@/lib/apps';
import { cn } from '@/lib/utils';
import {
  builtinWidget,
  builtinWidgets,
  declaredDomains,
  getWidgetsBridge,
  isPermissionDomain,
  missingDomains,
  nappletFilter,
  parseFileWidget,
  parseNappletManifest,
  spanPixels,
  WIDGET_SIZES,
  WIDGETS_PARTITION,
  widgetOnGlass,
  widgetUrl,
  type FileSource,
  type NappletSource,
  type PermissionDomain,
  type PlacedWidget,
  type WidgetSize,
} from '@/lib/widgets';
import { ContentPane, PillButton, SidebarHeading, SidebarRow, SidebarTitle, SidebarTitleIcon } from '@/shared/appChrome';
import { sidebarRowClass, sidebarWidthClass } from '@/shared/appChromeStyles';
import { BuiltinIcon, NappletIcon, PermissionRow } from './permissions';
import { useNappletHost } from './useNappletHost';
import { WidgetGlass } from './WidgetFrame';


/** Each napplet once, its newest manifest, of those that check out. */
function napplets(events: NostrEvent[]): NappletSource[] {
  const newest = new Map<string, { at: number; source: NappletSource }>();
  for (const event of events) {
    try {
      const source = parseNappletManifest(event);
      const seen = newest.get(source.address);
      if (!seen || event.created_at > seen.at) newest.set(source.address, { at: event.created_at, source });
    } catch {
      // Not a valid widget.
    }
  }
  return [...newest.values()].sort((a, b) => b.at - a.at).map((n) => n.source);
}

type Pane =
  | { kind: 'builtin'; id: string }
  | { kind: 'nostr' }
  | { kind: 'folder' }
  | { kind: 'confirm'; source: NappletSource | FileSource };

/** The gallery's icon, in its sidebar's title and the Dock. */
const GALLERY_ICON = '/icons/apps/customize.png';

/** The side's rows below the built-in widgets. */
const OTHER_PANES = [
  { kind: 'nostr', label: 'From Nostr', icon: Search },
  { kind: 'folder', label: 'From a Folder', icon: FolderOpen },
] as const;

/** Which of those a pane belongs to. */
function otherPane(pane: Pane): 'nostr' | 'folder' | null {
  if (pane.kind === 'confirm') return pane.source.type === 'file' ? 'folder' : 'nostr';
  return pane.kind === 'builtin' ? null : pane.kind;
}

/**
 * Add Widgets…, a window of its own (src/lib/widgetWindows.ts), from the
 * desktop's right-click menu: the built-in widgets, live on the user's
 * wallpaper, widgets from Nostr, and from folders, in a sidebar to browse
 * them by. Adding one puts it on the desktop and closes the window.
 */
export function WidgetGalleryWindow({ windowId }: AppComponentProps) {
  const { add } = useWidgets();
  const { close } = useWindowActions();
  useWindowTitle('Add Widgets');
  useOwnWindowHeader();
  const first = [...builtinWidgets().keys()][0] ?? '';
  const [pane, setPane] = useState<Pane>({ kind: 'builtin', id: first });
  const { pickFiles } = useFilePicker();
  const [folder, setFolder] = useState<FolderState>({ state: 'idle' });

  const chooseFolder = async () => {
    const bridge = getWidgetsBridge();
    if (!bridge) return;
    const picked = await pickFiles({ title: 'Choose a Widget Folder', confirmLabel: 'Choose', directory: true });
    const path = picked?.paths[0];
    if (!path) return;
    setFolder({ state: 'opening' });
    try {
      setPane({ kind: 'confirm', source: parseFileWidget(await bridge.folder(path)) });
      setFolder({ state: 'idle' });
    } catch (error) {
      setFolder({ state: 'error', message: error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error) });
    }
  };

  const done = () => close(windowId);

  return (
    <div
      className="@container flex h-full w-full text-foreground"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        done();
      }}
    >
      <nav aria-label="Widgets" className={cn('hidden min-h-0 shrink-0 flex-col @2xl:flex', sidebarWidthClass)}>
        <SidebarTitle region={WindowDragRegion} icon={<SidebarTitleIcon src={GALLERY_ICON} />} title="Add Widgets" />
        <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2 [&>*]:shrink-0">
          <SidebarHeading>Din’s Widgets</SidebarHeading>
          {[...builtinWidgets()].map(([id, manifest]) => {
            const selected = pane.kind === 'builtin' && pane.id === id;
            return (
              <button key={id} type="button" aria-current={selected || undefined} onClick={() => setPane({ kind: 'builtin', id })} className={sidebarRowClass(selected)}>
                <BuiltinIcon name={manifest.icon} className="size-4.5 shrink-0 text-ink-accent" />
                <span className="min-w-0 flex-1 truncate">{manifest.name}</span>
              </button>
            );
          })}
          <SidebarHeading className="mt-3">More Widgets</SidebarHeading>
          {OTHER_PANES.map(({ kind, label, icon }) => (
            <SidebarRow key={kind} icon={icon} label={label} selected={otherPane(pane) === kind} onClick={() => setPane({ kind })} />
          ))}
        </div>
      </nav>

      <div className="flex min-w-0 flex-1 flex-col">
        <WindowDragRegion className="flex h-12 shrink-0 items-center gap-2 pr-3 pl-4 @2xl:pl-2">
          <h2 className="min-w-0 flex-1 truncate font-[family-name:var(--font-title)] text-lg font-medium text-foreground/90 @2xl:hidden">Add Widgets</h2>
          <span className="hidden flex-1 @2xl:block" />
          <WindowControls />
        </WindowDragRegion>
        <ContentPane className="ml-2 @2xl:ml-0">
          <div className="min-h-0 flex-1 overflow-y-auto">
            {/* In a narrow window, where the sidebar is hidden. */}
            <div className="flex flex-wrap gap-2 px-6 pt-6 @2xl:hidden">
              <PillButton size="sm" variant={pane.kind === 'builtin' ? 'primary' : 'outline'} onClick={() => setPane({ kind: 'builtin', id: first })}>
                Din’s Widgets
              </PillButton>
              {OTHER_PANES.map(({ kind, label }) => (
                <PillButton key={kind} size="sm" variant={otherPane(pane) === kind ? 'primary' : 'outline'} onClick={() => setPane({ kind })}>
                  {label}
                </PillButton>
              ))}
            </div>
            {pane.kind === 'builtin' && (
              <BuiltinPane
                id={pane.id}
                onPick={(id) => setPane({ kind: 'builtin', id })}
                onAdd={(size) => {
                  add({ type: 'builtin', id: pane.id }, { size });
                  done();
                }}
              />
            )}
            {pane.kind === 'nostr' && <NostrPane onPick={(source) => setPane({ kind: 'confirm', source })} />}
            {pane.kind === 'folder' && <FolderPane state={folder} onChoose={() => void chooseFolder()} />}
            {pane.kind === 'confirm' && (
              <PermissionScreen
                source={pane.source}
                onCancel={() => setPane({ kind: pane.source.type === 'file' ? 'folder' : 'nostr' })}
                onAdd={(denied) => {
                  add(pane.source, { denied });
                  done();
                }}
              />
            )}
          </div>
        </ContentPane>
      </div>
    </div>
  );
}

/** The user's wallpaper, for widgets to be seen on as they'd look on the desktop. */
function WallpaperStage({ children, className }: { children: React.ReactNode; className?: string }) {
  const theme = useDesktopTheme();
  const image = theme
    ? theme.background?.mimeType.startsWith('image/') ? theme.background.url : null
    : '/wallpaper.jpg';
  return (
    <div className={cn('relative isolate overflow-hidden rounded-2xl bg-background', className)}>
      {image && <img src={image} alt="" aria-hidden draggable={false} className="absolute inset-0 -z-10 size-full object-cover" />}
      {children}
    </div>
  );
}

function BuiltinPane({ id, onPick, onAdd }: { id: string; onPick: (id: string) => void; onAdd: (size: WidgetSize) => void }) {
  const manifest = builtinWidget(id);
  if (!manifest) return null;
  return (
    <div className="flex flex-col gap-6 p-6">
      <div className="space-y-1">
        <h2 className="text-2xl font-semibold tracking-tight">{manifest.name}</h2>
        <p className="text-muted-foreground">{manifest.description}</p>
      </div>
      {/* In a narrow window, where the sidebar is hidden. */}
      <div className="flex flex-wrap gap-2 @2xl:hidden">
        {[...builtinWidgets()].map(([other, m]) => (
          <Button key={other} size="sm" variant={other === id ? 'default' : 'outline'} onClick={() => onPick(other)}>{m.name}</Button>
        ))}
      </div>
      <WallpaperStage className="p-8">
        <div className="flex flex-wrap items-start justify-center gap-8">
          {manifest.sizes.map((size) => (
            <div key={`${id}:${size}`} className="flex flex-col items-center gap-3">
              <button
                type="button"
                onClick={() => onAdd(size)}
                aria-label={`Add ${manifest.name}, ${WIDGET_SIZES[size].label}`}
                className="group relative rounded-3xl focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
              >
                <WidgetPreview id={id} size={size} />
                <span className="absolute -top-2 -left-2 grid size-7 place-items-center rounded-full bg-white text-slate-900 opacity-0 shadow-md transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                  <Plus className="size-4" aria-hidden />
                </span>
              </button>
              <span className="rounded-full bg-black/40 px-3 py-0.5 text-sm text-white backdrop-blur">{WIDGET_SIZES[size].label}</span>
            </div>
          ))}
        </div>
      </WallpaperStage>
      <div className="flex justify-end">
        <Button onClick={() => onAdd(manifest.size)}>
          <Plus aria-hidden /> Add Widget
        </Button>
      </div>
    </div>
  );
}

/** A built-in widget, live, at a size: its own guest, answered like any other, but not to be touched. */
function WidgetPreview({ id, size }: { id: string; size: WidgetSize }) {
  const widget = useMemo<PlacedWidget>(
    () => ({ id: `preview:${id}`, source: { type: 'builtin', id }, monitor: '', col: 0, row: 0, cols: WIDGET_SIZES[size].cols, rows: WIDGET_SIZES[size].rows }),
    [id, size],
  );
  const [webContentsId, setWebContentsId] = useState<number | null>(null);
  useNappletHost(webContentsId, widget, () => {});
  const { width, height } = spanPixels(WIDGET_SIZES[size]);
  return (
    <div className="pointer-events-none relative" style={{ width, height }}>
      {guestsAvailable() && widgetOnGlass(widget.source) && <WidgetGlass />}
      {guestsAvailable() ? (
        <GuestSurface
          src={widgetUrl(widget.source)}
          partition={WIDGETS_PARTITION}
          className="relative h-full w-full overflow-hidden rounded-3xl"
          onAttach={setWebContentsId}
        />
      ) : (
        <div className="grid h-full place-items-center rounded-3xl bg-black/30 text-sm text-white">Preview in Din's desktop app</div>
      )}
      <div className="absolute inset-0" />
    </div>
  );
}

function NostrPane({ onPick }: { onPick: (source: NappletSource) => void }) {
  const { nostr } = useNostr();
  const [address, setAddress] = useState('');
  const [lookup, setLookup] = useState<{ state: 'idle' | 'finding' } | { state: 'error'; message: string }>({ state: 'idle' });

  const browse = useQuery({
    queryKey: ['napplets', 'recent'],
    staleTime: 5 * 60 * 1000,
    queryFn: async ({ signal }) =>
      napplets(await nostr.query([{ kinds: [35129], limit: 40 }], { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) })),
  });

  const find = async (e: FormEvent) => {
    e.preventDefault();
    const target = nappletFilter(address);
    if (!target) {
      setLookup({ state: 'error', message: 'That isn\'t a widget address. Widget addresses start with naddr1.' });
      return;
    }
    setLookup({ state: 'finding' });
    const signal = AbortSignal.timeout(8000);
    const pools = target.relays.length > 0 ? [nostr, nostr.group(target.relays)] : [nostr];
    const found = (await Promise.all(pools.map((p) => p.query([target.filter], { signal }).catch(() => [])))).flat();
    const [source] = napplets(found);
    if (!source) {
      setLookup({ state: 'error', message: 'No widget was found at that address, or it isn\'t valid.' });
      return;
    }
    setLookup({ state: 'idle' });
    onPick(source);
  };

  return (
    <div className="flex flex-col gap-6 p-6">
      <div className="space-y-1">
        <h2 className="text-2xl font-semibold tracking-tight">From Nostr</h2>
        <p className="text-muted-foreground">Widgets anyone can publish. You choose what each one may do.</p>
      </div>
      <form onSubmit={find} className="flex gap-2">
        <Input
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="naddr1…"
          aria-label="Widget address"
          aria-invalid={lookup.state === 'error' || undefined}
          spellCheck={false}
        />
        <Button type="submit" variant="secondary" disabled={!address.trim() || lookup.state === 'finding'}>
          <Search aria-hidden /> Find
        </Button>
      </form>
      {lookup.state === 'error' && <p className="-mt-4 text-sm text-destructive" role="alert">{lookup.message}</p>}
      {browse.isPending ? (
        <div className="grid gap-3 @3xl:grid-cols-2">
          {[0, 1, 2, 3].map((i) => (
            <Card key={i}>
              <CardContent className="flex gap-4 p-4">
                <Skeleton className="size-12 rounded-2xl" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-1/2" />
                  <Skeleton className="h-3 w-full" />
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      ) : browse.data && browse.data.length > 0 ? (
        <div className="grid gap-3 @3xl:grid-cols-2">
          {browse.data.map((source) => <NappletCard key={source.address} source={source} onPick={() => onPick(source)} />)}
        </div>
      ) : (
        <Card>
          <CardContent className="px-8 py-12 text-center">
            <p className="mx-auto max-w-sm text-muted-foreground">
              No widgets were found on your relays. Paste a widget's address above to add it.
            </p>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

type FolderState = { state: 'idle' | 'opening' } | { state: 'error'; message: string };

function FolderPane({ state, onChoose }: { state: FolderState; onChoose: () => void }) {
  const bridge = getWidgetsBridge();

  return (
    <div className="flex flex-col gap-6 p-6">
      <div className="space-y-1">
        <h2 className="text-2xl font-semibold tracking-tight">From a Folder</h2>
        <p className="text-muted-foreground">Make your own widget, and see it on your desktop as you work on it.</p>
      </div>
      <Card>
        <CardContent className="flex flex-col items-center gap-4 px-8 py-12 text-center">
          <span className="grid size-14 place-items-center rounded-2xl bg-gradient-to-br from-warning/25 to-warning/5 text-warning">
            <FolderOpen className="size-7" aria-hidden />
          </span>
          <p className="max-w-md text-sm text-muted-foreground">
            Choose a folder with an <code className="font-mono">index.html</code>. Its scripts, styles and images are
            put into the page, and it reloads whenever you save a file in it.
          </p>
          <Button onClick={onChoose} disabled={!bridge || state.state === 'opening'}>
            <FolderOpen aria-hidden /> Choose Folder…
          </Button>
          {!bridge && <p className="text-sm text-muted-foreground">Widgets from folders work in Din's desktop app.</p>}
          {state.state === 'error' && <p className="text-sm text-destructive" role="alert">{state.message}</p>}
        </CardContent>
      </Card>
      <div className="space-y-2 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">Describing your widget</p>
        <p>
          Din reads NIP-5D's metadata from the page's <code className="font-mono">&lt;head&gt;</code>: its{' '}
          <code className="font-mono">&lt;title&gt;</code>, <code className="font-mono">&lt;meta name="description"&gt;</code>,
          and <code className="font-mono">napplet-requires</code> and <code className="font-mono">napplet-optional</code> for
          the domains it uses (<code className="font-mono">theme</code>, <code className="font-mono">storage</code>,{' '}
          <code className="font-mono">identity</code>, <code className="font-mono">resource</code>). It reaches Din through{' '}
          <code className="font-mono">window.napplet</code>, and nothing on the web directly.
        </p>
        <p>When it's ready, right-click it and choose Publish to Nostr… to share it.</p>
      </div>
    </div>
  );
}

function useAuthorName(pubkey: string): string {
  const author = useAuthor(pubkey);
  return author.data?.metadata?.display_name || author.data?.metadata?.name || `${nip19.npubEncode(pubkey).slice(0, 16)}…`;
}

function NappletCard({ source, onPick }: { source: NappletSource; onPick: () => void }) {
  const author = useAuthorName(source.pubkey);
  return (
    <button
      type="button"
      onClick={onPick}
      className="flex items-start gap-4 rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <NappletIcon source={source} className="size-12 shrink-0 text-xl" />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{source.title}</span>
        <span className="block truncate text-xs text-muted-foreground">by {author}</span>
        <span className="mt-1 line-clamp-2 text-sm text-muted-foreground">{source.description}</span>
      </span>
    </button>
  );
}

/** Who a widget is from: its author's name, or its folder. */
function WidgetOrigin({ source }: { source: NappletSource | FileSource }) {
  return source.type === 'file' ? <>From <span className="break-all">{source.path}</span></> : <NappletAuthor pubkey={source.pubkey} />;
}

function NappletAuthor({ pubkey }: { pubkey: string }) {
  return <>A widget by {useAuthorName(pubkey)}</>;
}

/** Android-style: who it is, then each permission it asks for with a switch, then Add or Cancel. */
export function PermissionScreen({ source, onCancel, onAdd }: { source: NappletSource | FileSource; onCancel: () => void; onAdd: (denied: PermissionDomain[]) => void }) {
  const asked = declaredDomains(source).filter(isPermissionDomain);
  const missing = missingDomains(source);
  const [denied, setDenied] = useState<PermissionDomain[]>([]);

  return (
    <div className="mx-auto flex max-w-lg flex-col items-center gap-6 px-6 py-10">
      <NappletIcon source={source} className="size-20 text-3xl shadow-md" />
      <div className="space-y-2 text-center">
        <h2 className="text-2xl font-semibold tracking-tight">Add {source.title} to your desktop?</h2>
        <p className="text-sm text-muted-foreground"><WidgetOrigin source={source} /></p>
        <p className="line-clamp-4 text-sm whitespace-pre-line text-muted-foreground">{source.description}</p>
      </div>
      <div className="w-full rounded-2xl border bg-card px-4">
        {asked.length === 0 ? (
          <div className="flex items-start gap-4 py-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-full bg-success/15 text-success">
              <ShieldCheck className="size-5" aria-hidden />
            </span>
            <div>
              <p className="font-medium">No special permissions</p>
              <p className="text-sm text-muted-foreground">It can't reach the internet, your account or your files.</p>
            </div>
          </div>
        ) : (
          <div className="divide-y">
            <p className="py-3 text-sm font-medium text-muted-foreground">This widget wants to use</p>
            {asked.map((domain) => (
              <PermissionRow
                key={domain}
                domain={domain}
                allowed={!denied.includes(domain)}
                required={source.requires.includes(domain)}
                onChange={(allowed) => setDenied((list) => (allowed ? list.filter((d) => d !== domain) : [...list, domain]))}
              />
            ))}
          </div>
        )}
      </div>
      {missing.length > 0 && (
        <p className="flex gap-2 text-sm text-muted-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          It also asks for things Din doesn't offer widgets yet ({missing.join(', ')}), so parts of it may not work.
        </p>
      )}
      <p className="text-center text-xs text-muted-foreground">You can change these later in About This Widget.</p>
      <div className="flex w-full flex-col gap-2">
        <Button size="lg" className="w-full rounded-full" onClick={() => onAdd(denied)}>Add Widget</Button>
        <Button size="lg" variant="ghost" className="w-full rounded-full" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

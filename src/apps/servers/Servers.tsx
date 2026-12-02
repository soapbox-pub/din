import { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, ArrowUpRight, ChevronLeft, MoreHorizontal, PanelLeft, Play, RotateCcw, Server, ShieldAlert, Square } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { installedFrom, withRelease } from '@/lib/serverApps';
import { cleanServersError, needsSettings, type CatalogApp, type ServerInfo, type ServersBridge, type ServersCatalog } from '@/lib/servers';
import { cn } from '@/lib/utils';
import type { MenuItem } from '@/sdk';
import { useDin, useMenuBar, useWindowTitle, WindowControls, WindowDragRegion } from '@/sdk/react';
import { ContentPane, EmptyState, SearchField, ToolButton } from '@/shared/appChrome';
import { titleSearch, toolIcon } from '@/shared/appChromeStyles';
import { FeatureInstallButton } from '@/shared/FeatureInstall';
import { appLink, windowLaunch, type Launch } from '@/shared/launch';
import { toast } from '@/shared/toast';
import { serverMenuItems, type ServerAction } from './servers/actions';
import { ServerActionItems } from './servers/ActionItems';
import { isUp, needsApproval, useBridge, useCatalog, useServers, useServersStatus } from './servers/bridge';
import { AppPage, Discover } from './servers/Catalog';
import { appKey } from './servers/categories';
import { useNostrLookup, useNostrReleases, useNostrServerApps } from './servers/nostr';
import { Overview } from './servers/Overview';
import { Sidebar } from './servers/Sidebar';
import { StoresWindow } from './servers/StoresWindow';
import { openServerWindow, useServerWindowMessages, type ServerWindow } from './servers/windows';

const SELECTED_KEY = 'servers:selected';

/**
 * Servers: apps that keep running on this computer, by rootless Podman
 * under the user's systemd (din.system.servers, the `servers` permission;
 * electron/servers.mts): compose files published on Nostr (found here, on
 * relays: servers/nostr.ts), Umbrel apps from app stores (the App Stores
 * window's list, Umbrel's to begin with), or a folder of the user's own.
 * They go on with this window closed and Din restarting, and start with the
 * computer.
 */
function windowKind({ params }: Launch): ServerWindow | null {
  if (params.window === 'stores') return { window: 'stores' };
  return null;
}

function TitleBar({ children, className }: { children?: React.ReactNode; className?: string }) {
  return (
    <WindowDragRegion className={cn('flex h-12 shrink-0 items-center gap-1 px-3', className)}>
      {children ?? <div className="flex-1" />}
      <WindowControls />
    </WindowDragRegion>
  );
}

export function Servers() {
  const bridge = useBridge();
  const { data: status } = useServersStatus();
  const [kind] = useState(() => windowKind(windowLaunch()));
  useWindowTitle(kind?.window === 'stores' ? 'App Stores' : 'Servers');

  let body: React.ReactNode;
  if (!bridge) {
    body = <p className="m-auto max-w-sm p-8 text-center text-sm text-muted-foreground">Servers works in Din’s desktop app.</p>;
  } else if (!status) {
    body = <Skeleton className="m-auto h-24 w-72 rounded-xl" />;
  } else if (!status.available && status.optionalFeature) {
    body = (
      <EmptyState
        icon={Server}
        title="Servers need Linux containers"
        className="m-auto"
        action={
          <FeatureInstallButton
            feature="containers"
            fallback={<Button onClick={() => void window.open(appLink('settings', { section: 'features' }))}>Open Optional Features</Button>}
          />
        }
      >
        Podman runs each server in containers of its own. This window is ready as soon as it’s installed.
      </EmptyState>
    );
  } else if (!status.available) {
    body = (
      <EmptyState icon={AlertTriangle} title={status.problem ? 'Podman doesn’t work here' : 'Servers can’t run here'} className="m-auto">
        <span className="whitespace-pre-wrap break-words">{status.problem ?? `This computer is missing ${status.missing.join(' and ')}.`}</span>
      </EmptyState>
    );
  } else if (kind?.window === 'stores') {
    return <StoresWindow />;
  } else {
    return <Main bridge={bridge} />;
  }
  return (
    <div className="flex h-full w-full flex-col text-foreground">
      <TitleBar />
      <ContentPane inset={false} className="border-t-0">
        {body}
      </ContentPane>
    </div>
  );
}

/** Settings → Battery & Power, where a laptop is told to keep running with its lid closed. */
function openLidSettings(): void {
  void window.open(appLink('settings', { section: 'power' }));
}

type View = { kind: 'discover' } | { kind: 'app'; key: string } | { kind: 'server'; id: string };

function Main({ bridge }: { bridge: ServersBridge }) {
  const din = useDin();
  const queryClient = useQueryClient();
  const { data: listed = [], isLoading } = useServers();
  const { data: storeCatalog, isLoading: catalogLoading } = useCatalog();
  const { data: nostrApps, isLoading: nostrLoading } = useNostrServerApps();
  const releases = useNostrReleases(listed);
  // Servers from Nostr as they stand with their apps' newest releases, which main can't see.
  const servers = useMemo(() => listed.map((s) => withRelease(s, releases?.get(s.id))), [listed, releases]);
  const [view, setView] = useState<View>(() => {
    const saved = localStorage.getItem(SELECTED_KEY);
    return saved ? { kind: 'server', id: saved } : { kind: 'discover' };
  });
  const [search, setSearch] = useState('');
  const lookup = useNostrLookup(search);
  // Nostr's apps first (they're the publishers' own), then the stores'.
  const catalog = useMemo<ServersCatalog | undefined>(() => {
    if (!storeCatalog && !nostrApps) return undefined;
    const fromNostr = [...(nostrApps ?? []), ...(lookup.data ?? [])].map((a) => ({ ...a, installed: installedFrom(a, servers) }));
    const seen = new Set<string>();
    const apps = [...fromNostr, ...(storeCatalog?.apps ?? [])].filter((a) => !seen.has(appKey(a)) && !!seen.add(appKey(a)));
    return { stores: storeCatalog?.stores ?? [], apps };
  }, [storeCatalog, nostrApps, lookup.data, servers]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [installing, setInstalling] = useState<string | null>(null);
  const [removing, setRemoving] = useState<ServerInfo | null>(null);
  const [approving, setApproving] = useState<ServerInfo | null>(null);
  const [renaming, setRenaming] = useState<ServerInfo | null>(null);
  const [detaching, setDetaching] = useState<ServerInfo | null>(null);
  const [replacing, setReplacing] = useState<ServerInfo | null>(null);

  // A server that's gone (removed, or never here) shows Discover.
  const server = view.kind === 'server' ? (servers.find((s) => s.id === view.id) ?? null) : null;
  const shownView: View = view.kind === 'server' && !server && !isLoading ? { kind: 'discover' } : view;
  const app = shownView.kind === 'app' ? (catalog?.apps.find((a) => appKey(a) === shownView.key) ?? null) : null;
  const serverApp = useMemo(
    () =>
      server?.source?.kind === 'nostr'
        ? (releases?.get(server.id) ?? null)
        : server?.source
          ? (catalog?.apps.find((a) => a.store === server.source!.store && a.id === server.source!.app) ?? null)
          : null,
    [server, catalog, releases],
  );
  /** A server's update: the newest release of its app on Nostr, or (left out) its store's new version. */
  const updateTo = useCallback((target: ServerInfo) => (target.source?.kind === 'nostr' && target.source.updateAvailable ? releases?.get(target.id)?.nostr : undefined), [releases]);

  const go = useCallback((next: View) => {
    setView(next);
    setSidebarOpen(false);
    if (next.kind === 'server') localStorage.setItem(SELECTED_KEY, next.id);
    else localStorage.removeItem(SELECTED_KEY);
  }, []);

  const openApp = useCallback((a: CatalogApp) => go({ kind: 'app', key: appKey(a) }), [go]);

  const fail = useCallback((err: unknown) => toast('Servers couldn’t do that', { body: cleanServersError(err), destructive: true }), []);

  /** Run something on a server, its buttons held while it does. */
  const busy = useCallback(
    async (id: string, fn: () => Promise<unknown>) => {
      setPending((p) => new Set(p).add(id));
      try {
        await fn();
      } catch (err) {
        fail(err);
      } finally {
        setPending((p) => {
          const next = new Set(p);
          next.delete(id);
          return next;
        });
      }
    },
    [fail],
  );

  const showInFiles = useCallback(
    async (target: ServerInfo) => {
      try {
        const [folder] = await din.files.requestAccess([target.dir], `Servers shows ${target.name}’s folder in Files.`);
        if (folder) await din.app.launch(appLink('file-browser'), [folder]);
      } catch (err) {
        toast('Servers couldn’t show that in Files', { body: cleanServersError(err), destructive: true });
      }
    },
    [din],
  );

  const act = useCallback(
    (target: ServerInfo, action: ServerAction) => {
      const id = target.id;
      switch (action) {
        case 'open':
          if (target.url) void window.open(target.url);
          return;
        case 'start':
          return void busy(id, () => bridge.start(id));
        case 'stop':
          return void busy(id, () => bridge.stop(id));
        case 'restart':
          return void busy(id, () => bridge.restart(id));
        case 'update':
          if (target.source?.updateAvailable && target.source.modified) return setReplacing(target);
          return void busy(id, () => bridge.update(id, { nostr: updateTo(target) }));
        case 'approve':
          return setApproving(target);
        case 'detach':
          return setDetaching(target);
        case 'rename':
          return setRenaming(target);
        case 'showInFiles':
          return void showInFiles(target);
        case 'remove':
          return setRemoving(target);
      }
    },
    [bridge, busy, showInFiles, updateTo],
  );

  const install = useCallback(
    async (target: CatalogApp, copy: boolean) => {
      setInstalling(appKey(target));
      try {
        const made = await bridge.install(target.nostr ? { nostr: target.nostr, copy } : { store: target.store, app: target.id, copy });
        await queryClient.invalidateQueries({ queryKey: ['servers'] });
        go({ kind: 'server', id: made.id });
        if (needsApproval(made)) setApproving(made);
      } catch (err) {
        fail(err);
      } finally {
        setInstalling(null);
      }
    },
    [bridge, fail, go, queryClient],
  );

  const addFile = useCallback(async () => {
    let handle: FileSystemFileHandle;
    try {
      [handle] = await window.showOpenFilePicker({
        title: 'Choose a Compose File',
        confirmLabel: 'Add Server',
        mode: 'read',
        types: [{ description: 'Compose files', accept: { 'application/yaml': ['.yaml', '.yml'] } }],
      });
    } catch {
      return;
    }
    try {
      const made = await bridge.addFile({ path: din.files.path(handle) });
      await queryClient.invalidateQueries({ queryKey: ['servers'] });
      go({ kind: 'server', id: made.id });
      if (needsApproval(made)) setApproving(made);
    } catch (err) {
      toast('That compose file can’t be a server', { body: cleanServersError(err), destructive: true });
    }
  }, [bridge, din, go, queryClient]);

  useServerWindowMessages(useCallback(() => void queryClient.invalidateQueries({ queryKey: ['servers', 'catalog'] }), [queryClient]));

  const menus: { label: string; items: MenuItem[] }[] = [
    {
      label: 'Server',
      items: [
        { id: 'discover', label: 'Discover' },
        { id: 'file', label: 'Add a Compose File…' },
        { id: 'stores', label: 'App Stores…' },
        ...(server ? [{ type: 'separator' } as const, ...serverMenuItems(server)] : []),
      ],
    },
    { label: 'Power', items: [{ id: 'lid', label: 'When the Lid Is Closed…' }] },
  ];
  useMenuBar(menus, (id) => {
    if (id === 'discover') go({ kind: 'discover' });
    else if (id === 'file') void addFile();
    else if (id === 'stores') openServerWindow({ window: 'stores' });
    else if (id === 'lid') openLidSettings();
    else if (id.startsWith('server:') && server) act(server, id.slice(7) as ServerAction);
  });

  const working = server ? pending.has(server.id) || !!server.busy : false;
  const up = server ? isUp(server) : false;

  let content: React.ReactNode;
  if (shownView.kind === 'server') {
    content = server ? (
      <Overview
        key={server.id}
        server={server}
        app={serverApp}
        working={working}
        onAction={(action) => act(server, action)}
        onAutostart={(autostart) => void busy(server.id, () => bridge.configure(server.id, { autostart }))}
        onSettings={(settings, start) =>
          busy(server.id, async () => {
            const next = await bridge.configure(server.id, { settings });
            if (start && needsApproval(next)) setApproving(next);
            else if (start) await bridge.start(server.id);
          })
        }
      />
    ) : (
      <Skeleton className="m-auto h-40 w-80 rounded-xl" />
    );
  } else if (shownView.kind === 'app' && app) {
    content = (
      <AppPage
        key={appKey(app)}
        app={app}
        catalog={catalog}
        servers={servers}
        installing={installing === appKey(app)}
        onInstall={(a, copy) => void install(a, copy)}
        onOpenServer={(id) => go({ kind: 'server', id })}
      />
    );
  } else {
    content = (
      <Discover
        catalog={catalog}
        loading={catalogLoading || nostrLoading}
        search={search}
        lookup={lookup.isAddress ? { apps: (lookup.data ?? []).map((a) => ({ ...a, installed: installedFrom(a, servers) })), loading: lookup.isLoading } : null}
        onOpen={openApp}
      />
    );
  }

  return (
    <div className="@container/servers relative flex h-full w-full text-foreground">
      <WindowDragRegion className="absolute inset-x-0 top-0 h-2" />
      <Sidebar
        servers={servers}
        loading={isLoading}
        discovering={shownView.kind !== 'server'}
        selected={server?.id ?? null}
        onDiscover={() => go({ kind: 'discover' })}
        onSelect={(id) => go({ kind: 'server', id })}
        onAddFile={() => void addFile()}
        onStores={() => openServerWindow({ window: 'stores' })}
        onAction={act}
        className={cn(
          sidebarOpen ? 'absolute inset-y-0 left-0 z-30 flex bg-background shadow-xl' : 'hidden',
          '@3xl/servers:static @3xl/servers:flex @3xl/servers:bg-transparent @3xl/servers:shadow-none',
        )}
      />
      {sidebarOpen && (
        <button type="button" aria-label="Close the sidebar" className="absolute inset-0 z-20 bg-background/40 @3xl/servers:hidden" onClick={() => setSidebarOpen(false)} />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <WindowDragRegion className="flex h-12 shrink-0 items-center gap-1 pr-3 pl-2">
          <ToolButton label="Show the sidebar" className="@3xl/servers:hidden" onClick={() => setSidebarOpen(true)}>
            <PanelLeft {...toolIcon} />
          </ToolButton>
          {shownView.kind === 'server' && server ? (
            <>
              {up ? (
                <ToolButton label="Stop" onClick={() => act(server, 'stop')} disabled={working || server.state === 'stopping'}>
                  <Square {...toolIcon} />
                </ToolButton>
              ) : (
                <ToolButton
                  label={needsApproval(server) ? 'Review and Allow' : 'Start'}
                  onClick={() => act(server, needsApproval(server) ? 'approve' : 'start')}
                  disabled={working || (!needsApproval(server) && needsSettings(server).length > 0)}
                >
                  {needsApproval(server) ? <ShieldAlert {...toolIcon} /> : <Play {...toolIcon} />}
                </ToolButton>
              )}
              <ToolButton label="Restart" onClick={() => act(server, 'restart')} disabled={working || !up || server.state === 'starting' || server.state === 'stopping'}>
                <RotateCcw {...toolIcon} />
              </ToolButton>
              <ToolButton label="Open" onClick={() => act(server, 'open')} disabled={!server.url || !up}>
                <ArrowUpRight {...toolIcon} />
              </ToolButton>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <ToolButton label={`Actions for ${server.name}`}>
                    <MoreHorizontal {...toolIcon} />
                  </ToolButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  <ServerActionItems server={server} kind="dropdown" onAction={(action) => act(server, action)} />
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : (
            <>
              {shownView.kind === 'app' && (
                <ToolButton label="Back to Discover" onClick={() => go({ kind: 'discover' })}>
                  <ChevronLeft {...toolIcon} />
                </ToolButton>
              )}
              <SearchField
                value={search}
                onValueChange={(value) => {
                  setSearch(value);
                  if (shownView.kind !== 'discover') go({ kind: 'discover' });
                }}
                placeholder="Search apps, or paste an naddr or npub"
                aria-label="Search the apps"
                autoComplete="off"
                spellCheck={false}
                className={titleSearch}
              />
            </>
          )}
          <div className="min-w-2 flex-1" />
          <WindowControls />
        </WindowDragRegion>

        <ContentPane>{content}</ContentPane>
      </div>

      <AlertDialog open={!!approving} onOpenChange={(o) => !o && setApproving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Let “{approving?.name}” run with more access?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>It asks for what servers don’t get by themselves:</p>
                <ul className="list-disc space-y-1 pl-5">
                  {approving?.risks.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
                <p>It can then reach more of this computer. Allow it only if you trust where it came from.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() =>
                approving &&
                void busy(approving.id, async () => {
                  await bridge.approve(approving.id);
                  await bridge.start(approving.id);
                })
              }
            >
              Allow and Start
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!replacing} onOpenChange={(o) => !o && setReplacing(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Replace your changes to “{replacing?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              {replacing?.source?.kind === 'nostr'
                ? `Its compose file was changed since it was installed. Updating to ${replacing.source.latest} replaces it with the release’s; its volumes, secrets and settings stay. To keep your changes, detach it instead: it then gets no more releases.`
                : `Its files were changed since it was installed. Updating to ${replacing?.source?.latest} replaces them with the store’s; what it keeps in data/ stays. To keep your changes, detach it from the store instead: it then gets no more updates from there.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button variant="outline" onClick={() => replacing && (setReplacing(null), void busy(replacing.id, () => bridge.detach(replacing.id)))}>
              Keep Them and Detach
            </Button>
            <AlertDialogAction onClick={() => replacing && void busy(replacing.id, () => bridge.update(replacing.id, { replaceChanges: true, nostr: updateTo(replacing) }))}>
              Replace and Update
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!detaching} onOpenChange={(o) => !o && setDetaching(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Detach “{detaching?.name}” from {detaching?.source?.kind === 'nostr' ? 'its publisher' : detaching?.source?.storeName}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {detaching?.source?.kind === 'nostr'
                ? 'It keeps running as it is, and gets no more releases from its publisher. Its compose file is then yours to change.'
                : 'It keeps running as it is, and gets no more updates from the store. Its files are then yours to change.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => detaching && void busy(detaching.id, () => bridge.detach(detaching.id))}>Detach</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {renaming && (
        <RenameDialog
          server={renaming}
          onClose={() => setRenaming(null)}
          onRename={(name) => busy(renaming.id, () => bridge.configure(renaming.id, { name }))}
        />
      )}

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove “{removing?.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              {removing?.local
                ? `Its containers are deleted. Its files, in ${removing.dir}, stay where they are.`
                : 'Its containers and their volumes are deleted. Its folder, with what it keeps in data/, goes to the Trash.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => removing && void busy(removing.id, () => bridge.remove(removing.id))}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** A name of its own for a server, or its app's again when left empty. */
function RenameDialog({ server, onClose, onRename }: { server: ServerInfo; onClose: () => void; onRename: (name: string) => Promise<void> }) {
  const [name, setName] = useState(server.name);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (name.trim() === server.name) return onClose();
    void onRename(name.trim()).finally(onClose);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Rename “{server.name}”</DialogTitle>
            <DialogDescription>Its name in Servers. Leave it empty for its app’s name.</DialogDescription>
          </DialogHeader>
          <Input autoFocus aria-label="Name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">Rename</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

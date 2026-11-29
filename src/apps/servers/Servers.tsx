import { useCallback, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Loader2, MoreHorizontal, PanelLeft, Play, Plus, RotateCcw, Server, ShieldAlert, Square } from 'lucide-react';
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
import { cleanFsError, parentPath } from '@/lib/fs';
import { cleanServersError, serverNameProblem, serverStateLabel, webPort, type ServerInfo, type ServersBridge, type ServersStatus } from '@/lib/servers';
import { cn } from '@/lib/utils';
import type { MenuItem } from '@/sdk';
import { useDin, useMenuBar, useWindowTitle, WindowControls, WindowDragRegion } from '@/sdk/react';
import { ContentPane, EmptyState, PillButton, ToolButton } from '@/shared/appChrome';
import { flushPane, toolIcon } from '@/shared/appChromeStyles';
import { FeatureInstallButton } from '@/shared/FeatureInstall';
import { bundledIconProps } from '@/shared/iconSizes';
import { appLink, windowLaunch, type Launch } from '@/shared/launch';
import { toast } from '@/shared/toast';
import { serverMenuItems, type ServerAction } from './servers/actions';
import { ServerActionItems } from './servers/ActionItems';
import { isUp, needsApproval, useBridge, useServers, useServersStatus } from './servers/bridge';
import { ComposeWindow } from './servers/ComposeWindow';
import { NewServerWindow } from './servers/NewServerWindow';
import { Overview } from './servers/Overview';
import { Sidebar, StateDot } from './servers/Sidebar';
import { openServerWindow, useServerWindowMessages, type ServerWindow } from './servers/windows';

const SELECTED_KEY = 'servers:selected';

/**
 * Servers: services that keep running on this computer, each a compose
 * project in a folder of ~/Servers, run by rootless Podman under the user's
 * systemd (din.system.servers, the `servers` permission;
 * electron/servers.mts). They go on with this window closed and Din
 * restarting, and start with the computer.
 */
function windowKind({ params }: Launch): ServerWindow | null {
  if (params.window === 'compose' && typeof params.server === 'string') return { window: 'compose', server: params.server };
  if (params.window === 'new') return { window: 'new' };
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
  useWindowTitle(kind?.window === 'new' ? 'New Server' : kind?.window === 'compose' ? 'Compose File' : 'Servers');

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
  } else if (kind) {
    return <FormWindowFor kind={kind} status={status} />;
  } else {
    return <Main bridge={bridge} status={status} />;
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

/** A window Servers opened beside its own: a new server, or a compose file. */
function FormWindowFor({ kind, status }: { kind: ServerWindow; status: ServersStatus }) {
  const { data: servers, isLoading } = useServers();
  if (kind.window === 'new') return <NewServerWindow status={status} />;
  const server = servers?.find((s) => s.id === kind.server);
  if (server) return <ComposeWindow key={server.id} server={server} />;
  return (
    <div className="flex h-full w-full flex-col text-foreground">
      <TitleBar />
      <ContentPane inset={false} className="border-t-0">
        {isLoading ? <Skeleton className="m-auto h-24 w-72 rounded-xl" /> : <p className="m-auto p-8 text-sm text-muted-foreground">This server isn’t here any more.</p>}
      </ContentPane>
    </div>
  );
}

/** Open a server in the browser: the first of its ports that's a web page. */
function openWayIn(server: ServerInfo): void {
  const port = webPort(server);
  if (port?.url) void window.open(port.url);
}

function Main({ bridge, status }: { bridge: ServersBridge; status: ServersStatus }) {
  const din = useDin();
  const { data: servers = [], isLoading } = useServers();
  const [chosen, setChosen] = useState<string | null>(() => localStorage.getItem(SELECTED_KEY));
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [removing, setRemoving] = useState<ServerInfo | null>(null);
  const [approving, setApproving] = useState<ServerInfo | null>(null);
  const [opening, setOpening] = useState<ServerInfo | null>(null);
  const [renaming, setRenaming] = useState<ServerInfo | null>(null);

  const server = servers.find((s) => s.id === chosen) ?? servers[0] ?? null;
  const select = (id: string) => {
    setChosen(id);
    localStorage.setItem(SELECTED_KEY, id);
    setSidebarOpen(false);
  };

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

  const act = useCallback(
    (target: ServerInfo, action: ServerAction) => {
      const id = target.id;
      switch (action) {
        case 'open':
          return openWayIn(target);
        case 'start':
          return void busy(id, () => bridge.start(id));
        case 'stop':
          return void busy(id, () => bridge.stop(id));
        case 'restart':
          return void busy(id, () => bridge.restart(id));
        case 'update':
          return void busy(id, () => bridge.update(id));
        case 'approve':
          return setApproving(target);
        case 'compose':
          return openServerWindow({ window: 'compose', server: id });
        case 'rename':
          return setRenaming(target);
        case 'showInFiles':
          // Files opens at a folder it's handed, not one named in its params.
          return void din.files.fromPath(parentPath(target.dir)).then(
            (folder) => din.app.launch(appLink('file-browser', { select: target.id }), [folder]),
            (err: unknown) => toast('Servers couldn’t show that in Files', { body: cleanFsError(err), destructive: true }),
          );
        case 'remove':
          return setRemoving(target);
      }
    },
    [bridge, busy, din],
  );

  const setNetwork = (target: ServerInfo, network: 'local' | 'lan') => {
    if (network === target.network) return;
    if (network === 'lan') setOpening(target);
    else void busy(target.id, () => bridge.configure(target.id, { network }));
  };

  useServerWindowMessages(useCallback((message) => select(message.id), []));

  const menus: { label: string; items: MenuItem[] }[] = [
    {
      label: 'Server',
      items: [{ id: 'new', label: 'New Server…' }, ...(server ? [{ type: 'separator' } as const, ...serverMenuItems(server)] : [])],
    },
    {
      label: 'Power',
      items: [{ id: 'lid', label: 'When the Lid Is Closed…' }],
    },
  ];
  useMenuBar(menus, (id) => {
    if (id === 'new') openServerWindow({ window: 'new' });
    else if (id === 'lid') openLidSettings();
    else if (id.startsWith('server:') && server) act(server, id.slice(7) as ServerAction);
  });

  const working = server ? pending.has(server.id) || !!server.busy : false;
  const up = server ? isUp(server) : false;

  return (
    <div className="@container/servers relative flex h-full w-full text-foreground">
      <WindowDragRegion className="absolute inset-x-0 top-0 h-2" />
      <Sidebar
        servers={servers}
        loading={isLoading}
        selected={server?.id ?? null}
        onSelect={select}
        onNew={() => openServerWindow({ window: 'new' })}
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
        <WindowDragRegion className="flex h-12 shrink-0 items-center gap-1 px-3">
          <ToolButton label="Show the sidebar" className="@3xl/servers:hidden" onClick={() => setSidebarOpen(true)}>
            <PanelLeft {...toolIcon} />
          </ToolButton>
          {server && (
            <>
              {up ? (
                <ToolButton label="Stop" onClick={() => act(server, 'stop')} disabled={working || server.state === 'stopping'}>
                  <Square {...toolIcon} />
                </ToolButton>
              ) : (
                <ToolButton
                  label={needsApproval(server) ? 'Review and Allow' : 'Start'}
                  onClick={() => act(server, needsApproval(server) ? 'approve' : 'start')}
                  disabled={working}
                >
                  {needsApproval(server) ? <ShieldAlert {...toolIcon} /> : <Play {...toolIcon} />}
                </ToolButton>
              )}
              <ToolButton label="Restart" onClick={() => act(server, 'restart')} disabled={working || !up || server.state === 'starting' || server.state === 'stopping'}>
                <RotateCcw {...toolIcon} />
              </ToolButton>
              <ToolButton
                label="Open in Browser"
                onClick={() => act(server, 'open')}
                disabled={!webPort(server) || !up}
              >
                <ArrowUpRight {...toolIcon} />
              </ToolButton>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <ToolButton label={`Actions for ${server.id}`}>
                    <MoreHorizontal {...toolIcon} />
                  </ToolButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  <ServerActionItems server={server} kind="dropdown" onAction={(action) => act(server, action)} />
                </DropdownMenuContent>
              </DropdownMenu>
              {/* New is the sidebar's while it shows. */}
              <ToolButton label="New Server" className="@3xl/servers:hidden" onClick={() => openServerWindow({ window: 'new' })}>
                <Plus {...toolIcon} />
              </ToolButton>
              <div className="ml-2 flex min-w-0 items-center gap-2">
                <h1 className="truncate text-sm font-semibold @3xl/servers:sr-only">{server.id}</h1>
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <StateDot server={server} />
                  {serverStateLabel(server)}
                </span>
                {working && <Loader2 className="size-3.5 animate-spin text-muted-foreground" aria-label="Working" />}
              </div>
            </>
          )}
          <div className="min-w-2 flex-1" />
          <WindowControls />
        </WindowDragRegion>

        <main
          className={cn(
            '@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border/60 bg-background',
            '@3xl/servers:mr-2 @3xl/servers:mb-2 @3xl/servers:rounded-2xl @3xl/servers:border-t-0 @3xl/servers:clay',
            flushPane,
          )}
        >
          {!server ? (
            isLoading ? (
              <Skeleton className="m-auto h-40 w-80 rounded-xl" />
            ) : (
              <Welcome status={status} />
            )
          ) : (
            <Overview
              key={server.id}
              server={server}
              working={working}
              onAction={(action) => act(server, action)}
              onNetwork={(network) => setNetwork(server, network)}
              onAutostart={(autostart) => void busy(server.id, () => bridge.configure(server.id, { autostart }))}
            />
          )}
        </main>
      </div>

      <AlertDialog open={!!approving} onOpenChange={(o) => !o && setApproving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Let “{approving?.id}” run with more access?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2">
                <p>Its compose file asks for what servers don’t get by themselves:</p>
                <ul className="list-disc space-y-1 pl-5">
                  {approving?.risks.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
                <p>It can then reach more of this computer. Allow it only if you trust where the compose file came from.</p>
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

      <AlertDialog open={!!opening} onOpenChange={(o) => !o && setOpening(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Let other devices reach “{opening?.id}”?</AlertDialogTitle>
            <AlertDialogDescription>
              The ports its compose file publishes are opened to your network and let through the firewall. Anything on the network can then reach them, and so can the internet if this computer is reachable from it.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => opening && void busy(opening.id, () => bridge.configure(opening.id, { network: 'lan' }))}>Allow</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {renaming && (
        <RenameDialog
          server={renaming}
          onClose={() => setRenaming(null)}
          onRename={(name) =>
            busy(renaming.id, async () => {
              const next = await bridge.configure(renaming.id, { name });
              select(next.id);
            })
          }
        />
      )}

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove “{removing?.id}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its containers and their volumes are deleted. Its folder, with what it keeps in data/, goes to the Trash.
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

/** Naming a server anew: its folder's renamed, and it's brought up again under its new name if it was running. */
function RenameDialog({ server, onClose, onRename }: { server: ServerInfo; onClose: () => void; onRename: (name: string) => Promise<void> }) {
  const [name, setName] = useState(server.id);
  const problem = name.trim() === server.id ? null : serverNameProblem(name);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (problem || name.trim() === server.id) return onClose();
    void onRename(name.trim()).finally(onClose);
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Rename “{server.id}”</DialogTitle>
            <DialogDescription>Its folder in Servers is renamed. If it’s running, it’s brought up again under the new name.</DialogDescription>
          </DialogHeader>
          <Input autoFocus aria-label="Name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} aria-invalid={!!problem} />
          {problem && <p className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!problem || !name.trim()}>
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Settings → Battery & Power, where a laptop is told to keep running with its lid closed. */
function openLidSettings(): void {
  void window.open(appLink('settings', { section: 'power' }));
}

function Welcome({ status }: { status: ServersStatus }) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-xl flex-col items-center gap-6 px-6 py-16 text-center">
        <img {...bundledIconProps('/icons/apps/servers.png')} alt="" aria-hidden className="size-24" draggable={false} />
        <div className="space-y-3">
          <h1 className="font-[family-name:var(--font-title)] text-4xl font-semibold tracking-tight">Your own servers</h1>
          <p className="text-lg text-muted-foreground">
            Run a photo library, a media server, a Nostr relay or a game server on this computer. They keep running with this window closed, and start when the computer does.
          </p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <PillButton variant="primary" onClick={() => openServerWindow({ window: 'new' })}>
            <Plus aria-hidden />
            New Server…
          </PillButton>
        </div>
        <p className="text-sm text-muted-foreground">
          On a laptop, servers stop while it sleeps.{' '}
          <button type="button" className="font-medium text-ink-accent underline-offset-2 hover:underline" onClick={openLidSettings}>
            Keep it running with the lid closed…
          </button>
        </p>
        <p className="text-xs text-muted-foreground">Servers are kept in {status.dir}.</p>
      </div>
    </div>
  );
}

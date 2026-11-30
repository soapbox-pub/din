import { Compass, FolderPlus, Store } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import type { ServerInfo } from '@/lib/servers';
import { serverStateLabel } from '@/lib/servers';
import { SidebarHeading, SidebarRow, SidebarTitle, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { sidebarWidthClass, toolIcon } from '@/shared/appChromeStyles';
import { ServerActionItems } from './ActionItems';
import type { ServerAction } from './actions';
import { stateDotClass } from './bridge';
import { rowIcon } from './rowIcon';

export function StateDot({ server, className }: { server: ServerInfo; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', stateDotClass(server), className)} />;
}

/** Discover, then the servers on this computer, each with how it's doing and whether it has an update. */
export function Sidebar({
  servers,
  loading,
  discovering,
  selected,
  onDiscover,
  onSelect,
  onAddFolder,
  onStores,
  onAction,
  className,
}: {
  servers: ServerInfo[];
  loading: boolean;
  discovering: boolean;
  selected: string | null;
  onDiscover: () => void;
  onSelect: (id: string) => void;
  onAddFolder: () => void;
  onStores: () => void;
  onAction: (server: ServerInfo, action: ServerAction) => void;
  className?: string;
}) {
  const updates = servers.filter((s) => s.source?.updateAvailable).length;
  return (
    <nav aria-label="Servers" className={cn('flex h-full shrink-0 flex-col', sidebarWidthClass, className)}>
      <SidebarTitle icon={<SidebarTitleIcon src="/icons/apps/servers.png" />} title="Servers">
        <ToolButton label="Add a Server from a Folder…" onClick={onAddFolder}>
          <FolderPlus {...toolIcon} />
        </ToolButton>
        <ToolButton label="App Stores…" onClick={onStores}>
          <Store {...toolIcon} />
        </ToolButton>
      </SidebarTitle>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pt-2 pb-2 [&>*]:shrink-0">
        <SidebarRow icon={Compass} label="Discover" selected={discovering} onClick={onDiscover} />
        {(loading || servers.length > 0) && (
          <SidebarHeading className="mt-3">
            On This Computer{updates > 0 && <span className="ml-auto text-xs font-normal text-muted-foreground">{updates === 1 ? '1 update' : `${updates} updates`}</span>}
          </SidebarHeading>
        )}
        {loading &&
          Array.from({ length: 3 }, (_, i) => (
            <div key={i} className="flex h-8 items-center gap-2.5 px-2.5">
              <Skeleton className="size-5 rounded-md" />
              <Skeleton className="h-3.5 w-28" />
            </div>
          ))}
        {servers.map((server) => (
          <ContextMenu key={server.id}>
            <ContextMenuTrigger asChild>
              <SidebarRow
                icon={rowIcon(server.icon)}
                label={server.name}
                title={`${server.name}: ${serverStateLabel(server)}${server.source?.updateAvailable ? `, update to ${server.source.latest}` : ''}`}
                selected={!discovering && server.id === selected}
                onClick={() => onSelect(server.id)}
                trailing={
                  <span className="mr-1 flex shrink-0 items-center gap-1.5">
                    {server.source?.updateAvailable && <span className="rounded-full bg-pigment px-1.5 text-[10px] leading-4 font-semibold text-primary-foreground">Update</span>}
                    <StateDot server={server} />
                  </span>
                }
              />
            </ContextMenuTrigger>
            <ContextMenuContent className="w-56">
              <ServerActionItems server={server} kind="context" onAction={(action) => onAction(server, action)} />
            </ContextMenuContent>
          </ContextMenu>
        ))}
      </div>
    </nav>
  );
}

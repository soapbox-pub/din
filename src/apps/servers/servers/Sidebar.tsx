import { Plus, Server } from 'lucide-react';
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

export function StateDot({ server, className }: { server: ServerInfo; className?: string }) {
  return <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', stateDotClass(server), className)} />;
}

export function Sidebar({
  servers,
  loading,
  selected,
  onSelect,
  onNew,
  onAction,
  className,
}: {
  servers: ServerInfo[];
  loading: boolean;
  selected: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onAction: (server: ServerInfo, action: ServerAction) => void;
  className?: string;
}) {
  return (
    <nav aria-label="Servers" className={cn('flex h-full shrink-0 flex-col', sidebarWidthClass, className)}>
      <SidebarTitle icon={<SidebarTitleIcon src="/icons/apps/servers.png" />} title="Servers">
        <ToolButton label="New Server" onClick={onNew}>
          <Plus {...toolIcon} />
        </ToolButton>
      </SidebarTitle>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {(loading || servers.length > 0) && <SidebarHeading>On This Computer</SidebarHeading>}
        <div className="space-y-0.5">
          {loading &&
            Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="flex h-8 items-center gap-2.5 px-2.5">
                <Skeleton className="size-4.5 rounded-md" />
                <Skeleton className="h-3.5 w-28" />
              </div>
            ))}
          {servers.map((server) => (
            <ContextMenu key={server.id}>
              <ContextMenuTrigger asChild>
                <SidebarRow
                  icon={Server}
                  label={server.config.name}
                  title={`${server.config.name}: ${serverStateLabel(server)}`}
                  selected={server.id === selected}
                  onClick={() => onSelect(server.id)}
                  trailing={<StateDot server={server} className="mr-1" />}
                />
              </ContextMenuTrigger>
              <ContextMenuContent className="w-56">
                <ServerActionItems server={server} kind="context" onAction={(action) => onAction(server, action)} />
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>
      </div>
    </nav>
  );
}

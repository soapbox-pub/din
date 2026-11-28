import type { ComponentType } from 'react';
import { ArrowUpRight, FileCode, FolderOpen, Play, RefreshCw, RotateCcw, Settings, ShieldCheck, Square, Trash2 } from 'lucide-react';
import type { ServerInfo } from '@/lib/servers';
import type { MenuItem } from '@/sdk';
import { isUp, needsApproval } from './bridge';

export type ServerAction = 'open' | 'start' | 'stop' | 'restart' | 'update' | 'approve' | 'compose' | 'settings' | 'showInFiles' | 'remove';

export interface ActionItem {
  id: ServerAction;
  label: string;
  icon: ComponentType<{ className?: string }>;
  enabled: boolean;
  destructive?: boolean;
}

/** What can be done to a server as it is now, in groups: for its ⋯ menu, its right-click menu and the menu bar. */
export function serverActions(server: ServerInfo): ActionItem[][] {
  const up = isUp(server);
  const settled = !server.busy && server.state !== 'starting' && server.state !== 'stopping';
  const approval = needsApproval(server);
  return [
    [
      { id: 'open', label: server.config.entry?.web === false ? 'Copy Address' : 'Open in Browser', icon: ArrowUpRight, enabled: !!server.url && up },
    ],
    [
      up
        ? { id: 'stop', label: 'Stop', icon: Square, enabled: settled || server.state === 'starting' }
        : approval
          ? { id: 'approve', label: 'Review and Allow…', icon: ShieldCheck, enabled: !server.busy }
          : { id: 'start', label: 'Start', icon: Play, enabled: !server.busy && !server.error?.startsWith('compose') },
      { id: 'restart', label: 'Restart', icon: RotateCcw, enabled: up && settled && !approval },
      { id: 'update', label: 'Update', icon: RefreshCw, enabled: settled && !approval },
    ],
    [
      { id: 'compose', label: 'Edit Compose File…', icon: FileCode, enabled: !server.busy },
      { id: 'settings', label: 'Settings…', icon: Settings, enabled: !server.busy },
      { id: 'showInFiles', label: 'Show in Files', icon: FolderOpen, enabled: true },
    ],
    [{ id: 'remove', label: 'Remove…', icon: Trash2, enabled: server.busy !== 'removing', destructive: true }],
  ];
}

/** The same actions for Din's menu bar, their ids prefixed `server:`. */
export function serverMenuItems(server: ServerInfo | null): MenuItem[] {
  if (!server) return [];
  const items: MenuItem[] = [];
  serverActions(server).forEach((group, i) => {
    if (i > 0) items.push({ type: 'separator' });
    for (const { id, label, enabled, destructive } of group) items.push({ id: `server:${id}`, label, enabled, destructive });
  });
  return items;
}

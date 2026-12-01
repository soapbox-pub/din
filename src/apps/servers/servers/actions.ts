import type { ComponentType } from 'react';
import { ArrowUpRight, FolderOpen, Pencil, Play, RefreshCw, RotateCcw, ShieldCheck, Square, Trash2, Unlink } from 'lucide-react';
import { needsSettings, type ServerInfo } from '@/lib/servers';
import type { MenuItem } from '@/sdk';
import { isUp, needsApproval } from './bridge';

export type ServerAction = 'open' | 'start' | 'stop' | 'restart' | 'update' | 'approve' | 'detach' | 'rename' | 'showInFiles' | 'remove';

export interface ActionItem {
  id: ServerAction;
  label: string;
  icon: ComponentType<{ className?: string }>;
  enabled: boolean;
  destructive?: boolean;
}

/** What Update does to it: the store's or its publisher's new version, or its images pulled again. */
export function updateLabel(server: ServerInfo): string {
  return server.source?.updateAvailable ? `Update to ${server.source.latest}` : 'Pull Images Again';
}

/** What can be done to a server as it is now, in groups: for its ⋯ menu, its right-click menu and the menu bar. */
export function serverActions(server: ServerInfo): ActionItem[][] {
  const up = isUp(server);
  const settled = !server.busy && server.state !== 'starting' && server.state !== 'stopping';
  const approval = needsApproval(server);
  return [
    [{ id: 'open', label: 'Open', icon: ArrowUpRight, enabled: up && !!server.url }],
    [
      up
        ? { id: 'stop', label: 'Stop', icon: Square, enabled: settled || server.state === 'starting' }
        : approval
          ? { id: 'approve', label: 'Review and Allow…', icon: ShieldCheck, enabled: !server.busy }
          : { id: 'start', label: 'Start', icon: Play, enabled: !server.busy && !needsSettings(server).length },
      { id: 'restart', label: 'Restart', icon: RotateCcw, enabled: up && settled && !approval },
      { id: 'update', label: updateLabel(server), icon: RefreshCw, enabled: settled && !approval },
    ],
    [
      ...(server.source && !server.source.detached
        ? [{ id: 'detach' as const, label: server.source.kind === 'nostr' ? 'Detach from Publisher…' : 'Detach from Store…', icon: Unlink, enabled: !server.busy }]
        : []),
      { id: 'rename', label: 'Rename…', icon: Pencil, enabled: !server.busy },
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

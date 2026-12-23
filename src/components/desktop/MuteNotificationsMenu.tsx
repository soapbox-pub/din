import { Bell, BellOff } from 'lucide-react';
import {
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from '@/components/ui/context-menu';
import { MUTE_DURATIONS, mutedLabel, muteUntil } from '@/lib/muteDurations';
import { appMutedUntil, muteApp, useNotificationCenter } from '@/lib/notificationCenter';
import { cn } from '@/lib/utils';

/**
 * "Mute notifications" in an app's right-click menu, opening how long for: an
 * hour to always. While it's muted, that also says until when and unmutes it.
 * Nothing for an app whose notifications are off altogether.
 */
export function MuteNotificationsMenu({
  appId,
  name,
  className,
}: {
  appId: string;
  name: string;
  /** For the menu of durations, to match the menu it opens from. */
  className?: string;
}) {
  const { appsOff } = useNotificationCenter();
  if (appsOff.includes(appId)) return null;
  const mutedUntil = appMutedUntil(appId);
  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger>
        <BellOff aria-hidden /> Mute notifications
      </ContextMenuSubTrigger>
      <ContextMenuSubContent className={cn('w-56', className)}>
        {mutedUntil !== null && (
          <>
            <ContextMenuLabel className="text-xs font-normal text-muted-foreground">{mutedLabel(mutedUntil)}</ContextMenuLabel>
            <ContextMenuItem onSelect={() => muteApp(appId, null)}>
              <Bell aria-hidden /> Unmute
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuLabel className="truncate text-xs font-normal text-muted-foreground">Mute {name} for…</ContextMenuLabel>
        {MUTE_DURATIONS.map(({ id, label }) => (
          <ContextMenuItem key={id} onSelect={() => muteApp(appId, muteUntil(id))}>
            {label}
          </ContextMenuItem>
        ))}
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

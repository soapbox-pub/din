import { Info, MailCheck, Maximize2, Minimize2, Minus, PackagePlus, Pin, PinOff, Plus, SquareArrowOutUpRight, Trash2, X } from 'lucide-react';
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
} from '@/components/ui/context-menu';
import { MuteNotificationsMenu } from '@/components/desktop/MuteNotificationsMenu';
import type { MenuAboveContentProps } from '@/hooks/useMenuAbove';
import { INSTALL_APPIMAGE_APP_ID, installAppImageParams } from '@/lib/appImages';
import type { AppDefinition } from '@/lib/apps';
import type { DockControls, DockWindow } from '@/lib/dockTileActions';
import { markInboxesRead, useMailUnseen } from '@/lib/mailInbox';
import { isUnlistedAppId } from '@/lib/nativeApps';
import { notify } from '@/lib/notificationCenter';
import { APP_INFO_APP_ID, appInfoParams } from '@/lib/settingsWindows';
import { cn } from '@/lib/utils';
import { roomyMenu } from '@/shared/appChromeStyles';

/**
 * A Dock or taskbar tile's right-click menu: its app's windows by what
 * they're showing, the app's own actions (and, for Mail, Mark All as Read
 * while it has unread mail), a new window, pin or unpin
 * (Install… for an AppImage that isn't installed), muting its
 * notifications for a while, App Info (where its badge is hidden or shown),
 * close, and uninstall. `bar`
 * names the bar in the pin item ("Keep in Dock"). Given `taskWindow`, it's
 * the menu of that one window's taskbar button, which leads with what can be
 * done to the window and closes it alone. Roomier than other menus: it's
 * reached for with the pointer at the screen's edge, and read at a glance.
 */
export function TileMenuContent({
  app,
  appWindows,
  activeWindowId,
  controls,
  isPinned,
  bar,
  onTogglePin,
  onUninstall,
  taskWindow,
  above,
}: {
  app: AppDefinition;
  appWindows: DockWindow[];
  activeWindowId: string | null;
  controls: DockControls;
  isPinned: boolean;
  bar: 'dock' | 'taskbar';
  onTogglePin: (appId: string) => void;
  /** Present only for apps that can be uninstalled. */
  onUninstall?: (appId: string) => void;
  taskWindow?: {
    id: string;
    minimized: boolean;
    maximized: boolean;
    toggleMaximize: (id: string) => void;
    close: (id: string) => void;
  };
  /** Opens the menu above its tile (`useMenuAbove`). */
  above?: MenuAboveContentProps;
}) {
  const { open, focus, minimize, closeAll } = controls;
  return (
    <ContextMenuContent
      className={cn('z-[10000] w-60', roomyMenu)}
      {...above}
    >
      {taskWindow && (
        <>
          {taskWindow.minimized ? (
            <ContextMenuItem onSelect={() => focus(taskWindow.id)}>
              <SquareArrowOutUpRight aria-hidden /> Restore
            </ContextMenuItem>
          ) : (
            <ContextMenuItem onSelect={() => minimize(taskWindow.id)}>
              <Minus aria-hidden /> Minimize
            </ContextMenuItem>
          )}
          <ContextMenuItem
            onSelect={() => {
              taskWindow.toggleMaximize(taskWindow.id);
              focus(taskWindow.id);
            }}
          >
            {taskWindow.maximized ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}{' '}
            {taskWindow.maximized ? 'Restore down' : 'Maximize'}
          </ContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      {/* Every window by what it's showing, to jump straight to one rather
          than cycling there. */}
      {!taskWindow && appWindows.length > 1 && (
        <>
          {appWindows.map((w, i) => (
            <ContextMenuItem
              key={w.id}
              inset
              onSelect={() => focus(w.id)}
              className={cn(w.id === activeWindowId && 'font-semibold', w.minimized && 'text-muted-foreground')}
            >
              <span className="truncate">{w.title ?? `${app.name} ${i + 1}`}</span>
            </ContextMenuItem>
          ))}
          <ContextMenuSeparator />
        </>
      )}
      {app.actions && app.actions.length > 0 && (
        <>
          {app.actions.map((action) => (
            <ContextMenuItem key={action.label} inset onSelect={() => open(app.id, { ...action.params, actionAt: Date.now() })}>
              {action.label}
            </ContextMenuItem>
          ))}
          <ContextMenuSeparator />
        </>
      )}
      {app.id === 'mail' && !taskWindow && <MailTileItems />}
      {!app.singleInstance && (
        <ContextMenuItem onSelect={() => open(app.id)}>
          {/* Native apps decide for themselves whether a second launch opens
              another window or just raises the running one. */}
          <Plus aria-hidden /> {app.native ? 'New instance' : 'New window'}
        </ContextMenuItem>
      )}
      {/* A program that isn't installed is here only while it runs: an
          AppImage can be installed, then pinned; no other can be. */}
      {!isUnlistedAppId(app.id) ? (
        <ContextMenuItem onSelect={() => onTogglePin(app.id)}>
          {isPinned ? (
            <>
              <PinOff aria-hidden /> {bar === 'dock' ? 'Remove from Dock' : 'Unpin from taskbar'}
            </>
          ) : (
            <>
              <Pin aria-hidden /> {bar === 'dock' ? 'Keep in Dock' : 'Pin to taskbar'}
            </>
          )}
        </ContextMenuItem>
      ) : app.appImage && (
        <ContextMenuItem onSelect={() => open(INSTALL_APPIMAGE_APP_ID, installAppImageParams(app.appImage!))}>
          <PackagePlus aria-hidden /> Install…
        </ContextMenuItem>
      )}
      <MuteNotificationsMenu appId={app.id} name={app.name} className={cn('z-[10000]', roomyMenu)} />
      {app.id !== APP_INFO_APP_ID && (
        <ContextMenuItem onSelect={() => open(APP_INFO_APP_ID, appInfoParams(app.id))}>
          <Info aria-hidden /> App Info
        </ContextMenuItem>
      )}
      {taskWindow ? (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => taskWindow.close(taskWindow.id)}>
            <X aria-hidden /> Close window
          </ContextMenuItem>
        </>
      ) : appWindows.length > 0 && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => closeAll(app.id, appWindows)}>
            <X aria-hidden />{' '}
            {appWindows.length > 1 ? 'Close all windows' : 'Close window'}
          </ContextMenuItem>
        </>
      )}
      {onUninstall && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onSelect={() => onUninstall(app.id)}>
            <Trash2 aria-hidden /> Uninstall
          </ContextMenuItem>
        </>
      )}
    </ContextMenuContent>
  );
}

/**
 * Mail's own: Mark All as Read, while its tile counts unread mail, which marks
 * every account's inbox read (on the server too) without opening Mail, as
 * `din mail mark-read` does for the inbox.
 */
function MailTileItems() {
  const unseen = useMailUnseen();
  if (!unseen) return null;
  const markAll = () => {
    markInboxesRead().catch((e: unknown) => {
      notify({
        source: { appId: 'mail', name: 'Mail' },
        title: 'Couldn’t mark your mail read',
        body: e instanceof Error ? e.message : String(e),
      });
    });
  };
  return (
    <>
      <ContextMenuItem onSelect={markAll}>
        <MailCheck aria-hidden /> Mark All as Read
      </ContextMenuItem>
      <ContextMenuSeparator />
    </>
  );
}

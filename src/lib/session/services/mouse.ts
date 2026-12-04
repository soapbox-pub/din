import { watch, type SessionContext } from '@/lib/session/context';
import { focusedWindow } from '@/hooks/useWindows';
import { publishBrowserHotkey } from '@/lib/browserTabBus';
import { getMouseBridge, mouseSettings } from '@/lib/mouse';
import { getShellShortcuts } from '@/lib/shellShortcuts';

/** The built-in Web Browser's app id (see src/lib/apps.ts). */
const WEB_BROWSER_APP_ID = 'web-browser';

/**
 * The mouse, under din-shell.
 *
 * - Settings → Mouse's settings go to din-shell, which applies them
 *   (electron/mouse.mts), now and as they change.
 * - A mouse's Back and Forward buttons, and a Magic Mouse's two-finger
 *   swipe, go Back and Forward in the focused Web Browser window; the swipe
 *   can show the workspace beside instead, as a touchpad's three-finger
 *   swipe does. din-shell tells them.
 */
export default function mouse(ctx: SessionContext): () => void {
  // Compared as JSON, so only a change to the mouse's own settings goes out.
  const stopSettings = watch(
    ctx.appContext,
    ({ config }) => JSON.stringify(mouseSettings(config)),
    (key) => {
      void getMouseBridge()?.set(JSON.parse(key)).catch(() => {});
    },
  );

  const offShortcut = getShellShortcuts()?.onShortcut((shortcut) => {
    if (shortcut.action === 'workspace-step') {
      ctx.actions.stepWorkspace(shortcut.step);
    } else if (shortcut.action === 'history') {
      const top = focusedWindow(ctx.windows.get().windows);
      if (top?.appId === WEB_BROWSER_APP_ID) {
        publishBrowserHotkey({ windowId: top.id, action: shortcut.back ? 'back' : 'forward' });
      }
    }
  });

  return () => {
    stopSettings();
    offShortcut?.();
  };
}

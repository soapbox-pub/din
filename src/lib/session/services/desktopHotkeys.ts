import { toggleAppsMenu } from '@/lib/appsMenu';
import {
  holdAssistantPromptDictation,
  releaseAssistantPromptDictation,
  sendAssistantPrompt,
  toggleAssistantPrompt,
} from '@/lib/assistantPrompt';
import { cancelDictation, finishDictation, getDictationState, isDictating, toggleDictation } from '@/lib/dictation';
import { toggleEmojiPicker } from '@/lib/emojiPicker';
import { publishBrowserHotkey, type BrowserHotkey } from '@/lib/browserTabBus';
import { getShellShortcuts } from '@/lib/shellShortcuts';
import { isSecurityOptionsActive, showSecurityOptions } from '@/lib/securityOptions';
import { isScreenshotSessionActive, requestScreenshot } from '@/lib/screenshot';
import { isWebviewAvailable } from '@/lib/isElectron';
import { isWindowSwitcherActive } from '@/lib/windowSwitcherState';
import { focusedWindow } from '@/hooks/useWindows';
import { wmCommandFor, wmShortcuts, type WmCommand } from '@/lib/wmBindings';
import { cursorEffects } from '@/lib/cursorEffects';
import { currentArea, leaveArea, runFocusKey, type FocusKey } from '@/lib/desktopFocus';
import { isZoomableWindow, stepAppZoom } from '@/lib/appZoom';
import { findGuest } from '@/platform/guest';
import { watch, type SessionContext } from '@/lib/session/context';

/** The built-in Web Browser's app id (see src/lib/apps.ts). */
const WEB_BROWSER_APP_ID = 'web-browser';
/** The Terminal's and Settings' app ids (see src/lib/apps.ts). */
const TERMINAL_APP_ID = 'terminal';
const SETTINGS_APP_ID = 'settings';
/** The System Monitor's app id (see src/lib/apps.ts). */
const SYSTEM_MONITOR_APP_ID = 'system-monitor';
/** Super+A held this long dictates into the prompt instead of toggling it. */
const ASSISTANT_HOLD_MS = 300;

/**
 * Ctrl+F2 / F3 / F8 and Ctrl+F6 (Shift: backwards), as on a Mac. Keep in
 * step with shellShortcutForInput in electron/main.mts.
 */
function focusAreaFor(e: KeyboardEvent): FocusKey | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.shiftKey) return e.key === 'F6' ? 'previous' : null;
  return ({ F2: 'menu-bar', F3: 'dock', F6: 'next', F8: 'status' } as Record<string, FocusKey>)[e.key] ?? null;
}

/**
 * Ctrl+= or Ctrl++ (1), Ctrl+- or Ctrl+_ (-1), Ctrl+0 (0): page zoom, with
 * or without Shift (Ctrl+Shift+0 by its key's place, and first: what it
 * types varies, and on some layouts, German's, it's "=").
 * Keep in step with shellShortcutForInput in electron/main.mts.
 */
function zoomStepFor(e: KeyboardEvent): 1 | -1 | 0 | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.shiftKey ? e.code === 'Digit0' : e.key === '0') return 0;
  if (e.key === '=' || e.key === '+') return 1;
  if (e.key === '-' || e.key === '_') return -1;
  return null;
}

/** Whether the keyboard is in a window: something in it has focus, or nothing in particular does. */
function keyboardIn(windowId: string): boolean {
  const active = document.activeElement;
  if (!active || active === document.body || active === document.documentElement) return true;
  return active.closest('[data-window-id]')?.getAttribute('data-window-id') === windowId;
}

let assistantHoldTimer: ReturnType<typeof setTimeout> | null = null;
let assistantHeld = false;
/** The key down is the Copilot key, whose hold sends what was said. */
let assistantSends = false;

/**
 * Super+A or the Copilot key went down: a tap or a hold, depending on when
 * it comes up. `send`: the Copilot key, which sends what was said when a
 * hold ends, where Super+A leaves it in the prompt.
 */
function assistantKeyDown(send = false): void {
  if (assistantHoldTimer !== null || assistantHeld) return;
  assistantSends = send;
  assistantHoldTimer = setTimeout(() => {
    assistantHoldTimer = null;
    assistantHeld = true;
    holdAssistantPromptDictation();
  }, ASSISTANT_HOLD_MS);
}

/**
 * Super+A came up (its A, or Super), or the Copilot key: toggle the prompt,
 * or finish dictating (and, for the Copilot key, send it).
 */
function assistantKeyUp(): void {
  if (assistantHoldTimer !== null) {
    clearTimeout(assistantHoldTimer);
    assistantHoldTimer = null;
    toggleAssistantPrompt();
  } else if (assistantHeld) {
    assistantHeld = false;
    releaseAssistantPromptDictation();
    // Only a hold that got as far as listening sends: one let go before the
    // prompt opened leaves it open and empty.
    if (getDictationState().held) {
      const send = assistantSends;
      void finishDictation().then(() => send && sendAssistantPrompt());
    }
  }
}

function isAssistantKeyPressed(): boolean {
  return assistantHoldTimer !== null || assistantHeld;
}

/**
 * Desktop-wide keyboard shortcuts, for as long as the session runs.
 *
 * (Alt+Tab / Alt+Shift+Tab window switching lives in its sibling
 * WindowSwitcher, which owns the keyboard for the duration of the gesture;
 * this service stands down while it's active.)
 *
 * - Print Screen takes a full-screen capture on the spot, and Shift+Print
 *   Screen starts an area grab (the dedicated box-select key on newer
 *   laptops reaches the shell as the 'screenshot-area' bridge shortcut
 *   instead - see electron/main.mts). ScreenshotHost does the capturing.
 *   Both are ignored while a capture session is already running.
 * - Super+A opens the assistant's prompt (AssistantHost), or closes it.
 *   Held, it opens the prompt listening, and what was said is typed into it
 *   (unsent) when the key comes up. The Copilot key (Shift+Super+F23) does
 *   the same, except that a hold sends what was said, and the reply is read
 *   aloud, as holding the power button does on Android. Chromium can't name
 *   it (XKB makes F23 XF86TouchpadOff), so din-shell tells the main process
 *   when it goes down and up, which comes here as the 'assistant' shortcut
 *   with `send` and 'assistant-released'; under another compositor it does
 *   nothing.
 * - Super+H dictates into whatever has focus (src/lib/dictation.ts), or
 *   finishes; Esc cancels.
 * - Super+. (a binding, so it can be changed) opens the emoji picker by
 *   the caret, to type an emoji there (src/lib/emojiPicker.ts).
 * - Ctrl+Shift+Escape opens the System Monitor, or brings it forward, as
 *   on Windows.
 * - Ctrl+F2 gives the keyboard to the menu bar (the taskbar's Start
 *   button), Ctrl+F3 to the Dock or the taskbar's buttons, Ctrl+F8 to the
 *   status icons, and Ctrl+F6 (Shift: backwards) goes round them, the
 *   window and the notifications, as on a Mac; Escape there goes back to
 *   the window (src/lib/desktopFocus.ts).
 * - Ctrl+Alt+Delete opens the security options screen (SecurityOptions):
 *   lock, switch account, sign out, change the password, System Monitor,
 *   restart and shut down. Everything else stands down while it's up.
 * - Super plus a key manages windows and workspaces, Hyprland style (the
 *   bindings are in src/lib/wmBindings.ts): Super+arrows focus, Super+1..0
 *   switch workspace, Super+Shift+T turns tiling on or off, and Super+Space
 *   opens App Search by default.
 * - Ctrl+T / Ctrl+W act on the focused window's tabs when it's the Web
 *   Browser (open / close a tab), and Ctrl+L focuses its address bar.
 *   Deliberately scoped: other apps keep these keys (e.g. Ctrl+W is
 *   delete-word in a terminal shell).
 * - Ctrl+Shift+= and Ctrl+Shift+- zoom the focused window's app, and
 *   Ctrl+Shift+0 puts it back to 100%: every window but the Web Browser's
 *   (they zoom its tab) and Linux apps' (see src/lib/appZoom.ts). An app
 *   keeps Ctrl+=, Ctrl+- and Ctrl+0 for itself.
 * - Inside the Electron shell (webview mode), the rest of the browser's
 *   shortcut set is also scoped to a focused Web Browser window: Ctrl+F
 *   (find bar), Ctrl+R / F5 and Ctrl+Shift+R / Shift+F5 (reload),
 *   Ctrl+Tab / Ctrl+Shift+Tab (cycle tabs), Ctrl+1..9 (tab by position),
 *   and Alt+Left/Right (history), plus Ctrl+PageUp/PageDown (cycle tabs),
 *   Alt+D / F6 (address bar), Ctrl+Shift+T (reopen a closed tab), Ctrl+N /
 *   Ctrl+Shift+N (new normal / private window), Ctrl+Shift+W (close the
 *   window), Ctrl+Shift+Delete (clear browsing data), Ctrl+= / Ctrl+- /
 *   Ctrl+0 (page zoom), and F11 (the page in full screen). These are NOT
 *   intercepted in the
 *   plain-browser dev loop, where the host browser needs them itself
 *   (its own find bar, reload, tab and history navigation).
 *
 * Each action is fed from two sources:
 *  - a window-level keydown listener (capture phase, so it wins over app
 *    content) for keys pressed while focus is in the shell DOM, and
 *  - the shell-shortcut bridge for keys pressed inside Electron <webview>
 *    guests, where keydown never reaches the shell DOM (the main process
 *    intercepts them via before-input-event - see src/lib/shellShortcuts;
 *    tab shortcuts from guests route by WebContents id directly in the
 *    Web Browser app).
 *
 * Note: when Din runs windowed inside a desktop environment, the host
 * window manager usually consumes Alt+Tab (and the OS may grab Print
 * Screen) first; in the DinOS kiosk (din-shell) and the plain-browser dev
 * loop the shortcuts reach us.
 */
export default function desktopHotkeys(ctx: SessionContext): () => void {
  const { actions } = ctx;
  /** The focused window: highest z among those on screen (as the Dock). */
  const topWindow = () => focusedWindow(ctx.windows.get().windows);

  // Main catches the bindings in pages and native apps, so it's told them
  // now and again whenever they change.
  const stopBindings = watch(
    ctx.appContext,
    (app) => app.config.wmBindings,
    (bindings) => {
      getShellShortcuts()?.setWmShortcuts(wmShortcuts(bindings));
    },
  );

  // Whether windows tile. A binding that turns it on or off sets it at once,
  // so a second press before the config comes back reads the change.
  let tiling = ctx.appContext.get().config.tilingEnabled;
  const stopTiling = watch(
    ctx.appContext,
    (app) => app.config.tilingEnabled,
    (enabled) => {
      tiling = enabled;
    },
  );
  const setTiling = (enabled: boolean) => {
    tiling = enabled;
    ctx.appContext.get().updateConfig((current) => ({ ...current, tilingEnabled: enabled }));
  };

  // Runs a window-management binding, from either key source below.
  const runWm: (cmd: WmCommand) => void = (cmd) => {
    const top = topWindow();
    switch (cmd.type) {
      case 'focus':
        return actions.focusDirection(cmd.dir);
      case 'swap':
        return actions.swapDirection(cmd.dir);
      case 'move-to-monitor':
        return top && actions.moveToMonitor(top.id, cmd.dir);
      case 'move-workspace-to-monitor':
        return actions.moveWorkspaceToMonitor(cmd.dir);
      case 'workspace':
        return actions.showWorkspace(cmd.n);
      case 'move-to-workspace':
        return top && actions.moveToWorkspace(top.id, cmd.n, cmd.follow);
      case 'workspace-step':
        return actions.stepWorkspace(cmd.step);
      case 'workspace-previous':
        return actions.previousWorkspace();
      case 'toggle-scratchpad':
        return actions.toggleScratchpad();
      case 'move-to-scratchpad':
        return top && actions.moveToScratchpad(top.id);
      case 'close':
        return top && actions.close(top.id);
      case 'toggle-float':
        // With tiling off, Super+T is the way in: tiling comes on, with
        // this window tiled.
        if (!tiling) setTiling(true);
        return top && actions.toggleFloating(top.id);
      case 'toggle-tiling':
        return setTiling(!tiling);
      case 'fullscreen':
        // Omarchy's full screen while windows tile; the floating desktop
        // keeps maximizing, as it always has.
        if (!top) return;
        return tiling || top.presentation === 'screen' ? actions.present(top.id, 'screen') : actions.toggleMaximize(top.id);
      case 'client-screen':
        return top && actions.present(top.id, 'client');
      case 'zoom':
        return top && actions.toggleZoom(top.id);
      case 'toggle-pseudo':
        return top && actions.togglePseudo(top.id);
      case 'pop':
        return top && actions.togglePop(top.id);
      case 'toggle-split':
        return top && actions.toggleSplit(top.id);
      case 'minimize':
        return top && actions.minimize(top.id);
      case 'resize':
        return top && actions.resizeBy(top.id, cmd.dx, cmd.dy);
      case 'terminal':
        actions.open(TERMINAL_APP_ID);
        return;
      case 'apps-menu':
        toggleAppsMenu();
        return;
      case 'help':
        actions.open(SETTINGS_APP_ID, { section: 'windows' });
        return;
      case 'show-mouse':
        return cursorEffects.toggleShowMouse();
      case 'clear-fire-paint':
        return cursorEffects.clearPaint();
      case 'emoji-picker':
        return toggleEmojiPicker();
    }
  };

  // Shortcuts that would fight the host browser (find, reload, tab and
  // history navigation) are only intercepted inside the Electron shell.
  const guests = isWebviewAvailable();

  const onKeyDown = (e: KeyboardEvent) => {
    // The window switcher owns the keyboard while an Alt+Tab gesture is
    // open (its own listener handles navigation/commit); stand down so we
    // don't, e.g., read its Alt+Arrow selection as browser history.
    if (isWindowSwitcherActive()) return;

    // Ctrl+Alt+Delete: the security options screen, as on Windows. Checked
    // before anything else, and swallowed so a native app doesn't get it.
    if (e.key === 'Delete' && e.ctrlKey && e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      showSecurityOptions();
      return;
    }
    // The screen has the keyboard while it's up.
    if (isSecurityOptionsActive()) return;

    if (e.target instanceof Element && e.target.closest('[data-recording-wm-shortcut]')) return;

    // Print Screen: full-screen capture. Shift+Print Screen: select an
    // area (the same session the dedicated box-select key starts via the
    // Electron host's evdev watch). The session flag guards against a
    // press mid-capture.
    if (e.key === 'PrintScreen' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (!isScreenshotSessionActive()) {
        e.preventDefault();
        requestScreenshot(e.shiftKey ? 'area' : 'screen');
      }
      return;
    }

    // Super+A: the assistant's prompt, on the way up (holding it dictates).
    // While it's down, its A doesn't type (if Super comes up first).
    if (
      e.key.toLowerCase() === 'a' &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      (e.metaKey || isAssistantKeyPressed())
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) assistantKeyDown();
      return;
    }

    // Super+H: dictation.
    if (e.key.toLowerCase() === 'h' && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) toggleDictation();
      return;
    }

    // Super+key: configurable shortcuts (after Super+A/H above).
    if (e.metaKey) {
      const cmd = wmCommandFor({ code: e.code, shift: e.shiftKey, ctrl: e.ctrlKey, alt: e.altKey }, ctx.appContext.get().config.wmBindings);
      if (cmd) {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat || cmd.type === 'resize') runWm(cmd);
        return;
      }
    }

    // Ctrl+Alt+Tab: the next monitor (Shift: the one before).
    if (e.key === 'Tab' && e.ctrlKey && e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) actions.focusMonitor(e.shiftKey ? -1 : 1);
      return;
    }

    const focusKey = focusAreaFor(e);
    if (focusKey) {
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) runFocusKey(focusKey);
      return;
    }
    // Esc on the menu bar, the Dock and the like: back to the window. A
    // menu open from one has the keyboard in it, so Esc closes that first.
    if (
      e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
      !isDictating() && currentArea() && e.target instanceof Element && e.target.closest('[data-focus-area]')
    ) {
      e.preventDefault();
      e.stopPropagation();
      leaveArea();
      return;
    }

    // Esc: stop dictating, throwing it away.
    if (e.key === 'Escape' && isDictating() && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      cancelDictation();
      return;
    }

    // Ctrl+Shift+Escape: the System Monitor (single-instance, so an open
    // one just comes forward).
    if (e.key === 'Escape' && e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      actions.open(SYSTEM_MONITOR_APP_ID);
      return;
    }

    // Ctrl+Shift+= / Ctrl+Shift+- / Ctrl+Shift+0: zoom the window's app,
    // while the keyboard is in it (or nowhere in particular), not in App
    // Search, the menu bar or a dialog of the desktop's.
    const top = topWindow();
    const zoomStep = zoomStepFor(e);
    if (top && e.shiftKey && zoomStep !== null && isZoomableWindow(top.id) && keyboardIn(top.id)) {
      e.preventDefault();
      e.stopPropagation();
      stepAppZoom(top.appId, zoomStep);
      return;
    }

    // Everything below acts on the focused window's browser tabs, so it
    // only applies when a Web Browser window is on top.
    if (!top || top.appId !== WEB_BROWSER_APP_ID) return;
    const publish = (hotkey: Omit<BrowserHotkey, 'windowId'>) => {
      e.preventDefault();
      e.stopPropagation();
      publishBrowserHotkey({ windowId: top.id, ...hotkey });
    };

    if (!guests) {
      // Plain-browser dev loop: only tab management is intercepted (the
      // host browser keeps find / reload / tab & history navigation).
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
        const key = e.key.toLowerCase();
        if (key === 't') publish({ action: 'new-tab' });
        else if (key === 'w') publish({ action: 'close-tab' });
        else if (key === 'l') publish({ action: 'focus-address' });
      }
      return;
    }

    // F5 / Shift+F5 (no Ctrl): reload.
    if (e.key === 'F5' && !e.ctrlKey && !e.altKey && !e.metaKey) {
      publish({ action: e.shiftKey ? 'force-reload' : 'reload' });
      return;
    }
    // Alt+Left/Right: history navigation.
    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
    ) {
      publish({ action: e.key === 'ArrowLeft' ? 'back' : 'forward' });
      return;
    }
    // Alt+D / F6: the address bar.
    if (e.key === 'F6' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      publish({ action: 'focus-address' });
      return;
    }
    // F11: the page in full screen, and back.
    if (e.key === 'F11' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      if (e.repeat) e.preventDefault();
      else publish({ action: 'fullscreen' });
      return;
    }
    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === 'd'
    ) {
      publish({ action: 'focus-address' });
      return;
    }
    // Ctrl+Tab / Ctrl+Shift+Tab: cycle tabs.
    if (e.ctrlKey && !e.altKey && !e.metaKey && e.key === 'Tab') {
      publish({ action: 'cycle-tab', backward: e.shiftKey });
      return;
    }
    // Ctrl+PageDown / Ctrl+PageUp: the same.
    if (
      e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      (e.key === 'PageDown' || e.key === 'PageUp')
    ) {
      publish({ action: 'cycle-tab', backward: e.key === 'PageUp' });
      return;
    }
    // Page zoom: Ctrl+= or Ctrl++, Ctrl+- and Ctrl+0, with Shift too.
    if (zoomStep !== null) {
      publish({ action: zoomStep === 1 ? 'zoom-in' : zoomStep === -1 ? 'zoom-out' : 'zoom-reset' });
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
      const key = e.key.toLowerCase();
      // Ctrl+Shift+R: cache-bypassing reload.
      if (key === 'r') publish({ action: 'force-reload' });
      else if (key === 't') publish({ action: 'reopen-tab' });
      else if (key === 'n') publish({ action: 'new-private-window' });
      else if (key === 'w') publish({ action: 'close-window' });
      else if (e.key === 'Delete') publish({ action: 'clear-data' });
      else if (key === 'b') publish({ action: 'bookmarks-bar' });
      else if (key === 'o') publish({ action: 'bookmarks' });
      return;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
      const key = e.key.toLowerCase();
      if (key === 't') publish({ action: 'new-tab' });
      else if (key === 'w') publish({ action: 'close-tab' });
      else if (key === 'l') publish({ action: 'focus-address' });
      else if (key === 'f') publish({ action: 'find' });
      else if (key === 'u') publish({ action: 'view-source' });
      else if (key === 'p') publish({ action: 'print' });
      else if (key === 'd') publish({ action: 'bookmark-page' });
      else if (key === 'r') publish({ action: 'reload' });
      else if (key === 'n') publish({ action: 'new-window' });
      else if (/^[1-9]$/.test(e.key)) {
        publish({ action: 'goto-tab', digit: Number(e.key) });
      }
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    if (!isAssistantKeyPressed()) return;
    if (e.key.toLowerCase() === 'a' || e.key === 'Meta') assistantKeyUp();
  };

  // Ctrl+A outside a text field would select the whole desktop document:
  // every label, the menu bar and each window's frame, left highlighted
  // with no way out but a click on something selectable. Nothing on the
  // desktop has a use for that, so it does nothing there. A field keeps
  // its own Select All, and a list that selects its rows on Ctrl+A
  // (preventing the default itself) still gets the key: this runs after
  // it, in the bubble phase.
  const onSelectAll = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.key.toLowerCase() !== 'a') return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
    const target = e.target;
    if (target instanceof HTMLElement && (target.isContentEditable || target.matches('input, textarea, select'))) return;
    e.preventDefault();
  };

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('keydown', onSelectAll);

  const offShortcut = getShellShortcuts()?.onShortcut((shortcut) => {
    // Alt+Tab from a guest is handled by the WindowSwitcher's own bridge
    // subscription.
    if (shortcut.action === 'assistant') {
      assistantKeyDown(shortcut.send === true);
    } else if (shortcut.action === 'assistant-released') {
      assistantKeyUp();
    } else if (shortcut.action === 'super-key' && !shortcut.down) {
      if (isAssistantKeyPressed()) assistantKeyUp();
    } else if (shortcut.action === 'wm') {
      if (isWindowSwitcherActive() || isSecurityOptionsActive()) return;
      const cmd = wmCommandFor(shortcut, ctx.appContext.get().config.wmBindings);
      if (cmd && (!shortcut.repeat || cmd.type === 'resize')) runWm(cmd);
    } else if (shortcut.action === 'focus-monitor') {
      actions.focusMonitor(shortcut.backward ? -1 : 1);
    } else if (shortcut.action === 'dictation') {
      toggleDictation();
    } else if (shortcut.action === 'focus-area') {
      runFocusKey(shortcut.area);
    } else if (shortcut.action === 'security-options') {
      showSecurityOptions();
    } else if (shortcut.action === 'system-monitor') {
      actions.open(SYSTEM_MONITOR_APP_ID);
    } else if (shortcut.action === 'app-zoom') {
      // The window the page is in. The Web Browser's isn't zoomable: it
      // zooms the tab itself.
      const id = findGuest(shortcut.wcId)?.closest('[data-window-id]')?.getAttribute('data-window-id');
      const win = id ? ctx.windows.get().windows.find((w) => w.id === id) : undefined;
      if (win && isZoomableWindow(win.id)) stepAppZoom(win.appId, shortcut.step);
    } else if (shortcut.action === 'screenshot' || shortcut.action === 'screenshot-area') {
      if (!isScreenshotSessionActive()) {
        requestScreenshot(shortcut.action === 'screenshot-area' ? 'area' : 'screen');
      }
    }
  });

  return () => {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('keydown', onSelectAll);
    offShortcut?.();
    stopBindings();
    stopTiling();
  };
}

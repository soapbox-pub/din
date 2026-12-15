/**
 * Typed access to the shell-shortcut bridge exposed by the Electron preload
 * (`window.dinos.shellShortcuts`, see electron/preload.cjs + electron/main.cjs).
 *
 * Keyboard focus often lives inside Electron <webview> guests (browser
 * tabs, devtools panes), where the shell can't observe keydown events. The
 * main process intercepts shell-level shortcuts there via
 * `before-input-event` and forwards them to the shell:
 *
 *   - Alt+Tab / Alt+Shift+Tab -> { action: 'cycle-windows', backward }
 *   - Super+A                 -> { action: 'assistant' }, and when the A
 *                                comes up -> { action: 'assistant-released' }
 *   - the Copilot key (Shift+Super+F23, from din-shell)
 *                             -> { action: 'assistant', send: true }, and
 *                                when it comes up -> { action: 'assistant-released' }
 *   - Super+H                 -> { action: 'dictation' }
 *   - Ctrl+Shift+Escape       -> { action: 'system-monitor' }
 *   - Ctrl+Alt+Delete         -> { action: 'security-options' }
 *   - Ctrl+F2 / F3 / F8, Ctrl+F6 (+Shift)
 *                             -> { action: 'focus-area', area }
 *   - Super down / up         -> { action: 'super-key', down }
 *   - Active Super shortcuts -> { action: 'wm', code, shift, ctrl, alt, repeat }
 *   - Alt up                  -> { action: 'alt-released' }
 *   - Print Screen            -> { action: 'screenshot' }
 *   - Shift+Print Screen, or the laptop box-select key
 *                             -> { action: 'screenshot-area' }
 *   - a mouse's Back/Forward, or a Magic Mouse's swipe (from din-shell)
 *                             -> { action: 'history', back }
 *                                or { action: 'workspace-step', step }
 *   - a touchpad's three-finger swipe (from din-shell)
 *                              → { action: 'workspace-swipe', phase, dx }
 *   - Ctrl+T in a browser tab -> { action: 'new-tab', wcId }
 *   - Ctrl+W in a browser tab -> { action: 'close-tab', wcId }
 *   - Ctrl+L / Alt+D / F6     -> { action: 'focus-address', wcId }
 *   - Ctrl+F in a browser tab -> { action: 'find', wcId }
 *   - Ctrl+U in a browser tab -> { action: 'view-source', wcId }
 *   - Ctrl+R / F5 (+Shift)    -> { action: 'reload', force, wcId }
 *   - Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+PageDown / Ctrl+PageUp
 *                             -> { action: 'cycle-tab', backward, wcId }
 *   - Ctrl+1..9 in a browser tab -> { action: 'goto-tab', digit, wcId }
 *   - Alt+Left / Alt+Right    -> { action: 'back' | 'forward', wcId }
 *   - Ctrl+Shift+T            -> { action: 'reopen-tab', wcId }
 *   - Ctrl+N / Ctrl+Shift+N   -> { action: 'new-window' | 'new-private-window', wcId }
 *   - Ctrl+Shift+W            -> { action: 'close-window', wcId }
 *   - Ctrl+Shift+Delete       -> { action: 'clear-data', wcId }
 *   - Ctrl+D                  -> { action: 'bookmark-page', wcId }
 *   - Ctrl+Shift+B / Ctrl+Shift+O
 *                             -> { action: 'bookmarks-bar' | 'bookmarks', wcId }
 *   - Ctrl+= / Ctrl+- / Ctrl+0, or Ctrl+wheel in a browser tab
 *                             -> { action: 'zoom-in' | 'zoom-out' | 'zoom-reset', wcId }
 *   - Ctrl+Shift+= / Ctrl+Shift+- / Ctrl+Shift+0 in a page (an app's, a
 *     browser tab's, a pop-up's) -> { action: 'app-zoom', step, wcId }
 *   - F11 in a browser tab    -> { action: 'fullscreen', wcId }
 *
 * Tab-scoped shortcuts carry the guest's WebContents id so only the browser
 * window owning that tab acts (mirrors the devtools command routing).
 *
 * In a plain browser (`npm run dev:browser`) the bridge is absent; the tab
 * management shortcuts are handled by DOM keydown listeners instead (see
 * session/services/desktopHotkeys.ts and the Web Browser app), which see all keys because there
 * are no guests. Shortcuts that would clash with the host browser itself
 * (Ctrl+F, reload, tab/history navigation) are NOT intercepted there - the
 * host keeps them.
 */
import type { FocusKey } from '@/lib/desktopFocus';

/** A shell shortcut forwarded from the main process. */
export type ShellShortcut =
  | {
      /** Alt+Tab pressed inside a guest: cycle window focus. */
      action: 'cycle-windows';
      backward: boolean;
    }
  | {
      /**
       * Super+A pressed inside a guest: a tap toggles the assistant's prompt,
       * and holding it dictates into the prompt. Or the Copilot key
       * (Shift+Super+F23), with `send`: a hold sends what was said.
       */
      action: 'assistant';
      send?: boolean;
    }
  | {
      /** The A of a Super+A pressed inside a guest came up, or the Copilot key. */
      action: 'assistant-released';
    }
  | {
      /** Super+H pressed inside a guest: start or stop dictating into it. */
      action: 'dictation';
    }
  | {
      /** Ctrl+Shift+Escape pressed inside a guest: open the System Monitor. */
      action: 'system-monitor';
    }
  | {
      /** Ctrl+Alt+Delete pressed inside a guest: open the security options screen. */
      action: 'security-options';
    }
  | {
      /**
       * Ctrl+F2 (the menu bar), Ctrl+F3 (the Dock), Ctrl+F8 (the status
       * icons) or Ctrl+F6 (Shift: backwards round them) pressed inside a
       * guest: the keyboard goes there (src/lib/desktopFocus.ts).
       */
      action: 'focus-area';
      area: FocusKey;
    }
  | {
      /** Super pressed or released inside a guest (Super+drag moves windows). */
      action: 'super-key';
      down: boolean;
    }
  | {
      /**
       * A window-management key pressed inside a guest (Super plus a key
       * src/lib/wmBindings.ts may bind), with the physical key and the
       * modifiers besides Super.
       */
      action: 'wm';
      code: string;
      shift: boolean;
      ctrl: boolean;
      alt: boolean;
      repeat: boolean;
    }
  | {
      /** Ctrl+Alt+Tab pressed inside a guest: focus the next monitor, or the one before. */
      action: 'focus-monitor';
      backward: boolean;
    }
  | {
      /** Alt released inside a guest: ends an Alt+Tab started there. */
      action: 'alt-released';
    }
  | {
      /** Print Screen pressed inside a guest: full-screen capture. */
      action: 'screenshot';
    }
  | {
      /**
       * Area-select capture: Shift+Print Screen inside a guest, or the
       * dedicated box-select key on newer laptops (which din-shell tells the
       * main process about, since Chromium can't identify its keysym).
       */
      action: 'screenshot-area';
    }
  | {
      /**
       * A mouse's Back or Forward button, or a Magic Mouse's two-finger
       * swipe, from din-shell (electron/mouse.mts): for the focused window.
       */
      action: 'history';
      back: boolean;
    }
  | {
      /** A Magic Mouse's two-finger swipe, from din-shell: the workspace beside. */
      action: 'workspace-step';
      step: 1 | -1;
    }
  | {
      /**
       * A touchpad's three-finger swipe sideways, from din-shell, as it
       * goes: it begins, its travel so far (`dx`, in libinput's pointer
       * units, fingers going right counting up) each time it moves, and it
       * ends, or is cancelled (src/lib/session/services/workspaceSwipe.ts).
       */
      action: 'workspace-swipe';
      phase: 'begin' | 'update' | 'end' | 'cancel';
      dx: number;
    }
  | {
      /** Ctrl+T pressed inside a browser tab: open a new tab. */
      action: 'new-tab';
      wcId: number;
    }
  | {
      /** Ctrl+W pressed inside a browser tab: close that tab. */
      action: 'close-tab';
      wcId: number;
    }
  | {
      /** Ctrl+L pressed inside a browser tab: focus its address bar. */
      action: 'focus-address';
      wcId: number;
    }
  | {
      /** Ctrl+F pressed inside a browser tab: open the find bar. */
      action: 'find';
      wcId: number;
    }
  | {
      /** Ctrl+U pressed inside a browser tab: view its page source. */
      action: 'view-source';
      wcId: number;
    }
  | {
      /** Ctrl+R / F5 (with Shift for a cache-bypassing reload). */
      action: 'reload';
      force: boolean;
      wcId: number;
    }
  | {
      /** Ctrl+Tab / Ctrl+Shift+Tab: activate the next/previous tab. */
      action: 'cycle-tab';
      backward: boolean;
      wcId: number;
    }
  | {
      /** Ctrl+1..9: activate a tab by position (9 = last tab). */
      action: 'goto-tab';
      digit: number;
      wcId: number;
    }
  | {
      /** Alt+Left / Alt+Right: history navigation in that tab. */
      action: 'back' | 'forward';
      wcId: number;
    }
  | {
      /**
       * Window and page keys pressed inside a browser tab: Ctrl+Shift+T
       * (reopen a closed tab), Ctrl+N / Ctrl+Shift+N (new normal / private
       * window), Ctrl+Shift+W (close the window), Ctrl+Shift+Delete (clear
       * browsing data), Ctrl+D (bookmark the page), Ctrl+Shift+B (the
       * bookmarks bar), Ctrl+Shift+O (the bookmarks), Ctrl+= / Ctrl+- /
       * Ctrl+0 (page zoom), and F11 (the page in full screen).
       */
      action:
        | 'reopen-tab'
        | 'new-window'
        | 'new-private-window'
        | 'close-window'
        | 'clear-data'
        | 'bookmark-page'
        | 'bookmarks-bar'
        | 'bookmarks'
        | 'zoom-in'
        | 'zoom-out'
        | 'zoom-reset'
        | 'fullscreen';
      wcId: number;
    }
  | {
      /**
       * Ctrl+Shift+= (1), Ctrl+Shift+- (-1) or Ctrl+Shift+0 (0, back to
       * 100%) pressed in a page: zoom the window it's in
       * (src/lib/appZoom.ts), or in the Web Browser the tab.
       */
      action: 'app-zoom';
      step: 1 | -1 | 0;
      wcId: number;
    };

export interface ShellShortcutsBridge {
  /** Tell the host which Super shortcuts to claim from guests. */
  setWmShortcuts(chords: string[]): void;
  /** Subscribe to forwarded shortcuts. Returns an unsubscribe fn. */
  onShortcut(callback: (shortcut: ShellShortcut) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    shellShortcuts?: ShellShortcutsBridge;
  }
}

/** The shell-shortcut bridge, or undefined outside the Electron shell. */
export function getShellShortcuts(): ShellShortcutsBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.shellShortcuts;
}

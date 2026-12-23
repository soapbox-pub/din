/**
 * The Web Browser's windows and their tabs, as each window has them, for
 * `din browser`'s tab commands (src/lib/commands/browserTabs.ts): which
 * tabs there are, in which window, which is in front, and opening, choosing
 * and closing them as the window's own tab strip does. Each WebBrowser
 * registers itself here while it's open; what's in a tab's page, and
 * acting in it, go through electron/agent-browser.mts by the tab's
 * WebContents id.
 */

import { findGuest } from '@/platform/guest';

export interface BrowserTabRow {
  /** The window's own id for the tab. */
  tabId: string;
  /** Its page's WebContents id: null until its page is made (a tab restored and not looked at yet). */
  wcId: number | null;
  url: string;
  title: string | null;
  /** In front in its window. */
  active: boolean;
  pinned: boolean;
}

export interface BrowserWindowHandle {
  windowId: string;
  /** A private window: its tabs keep nothing. */
  private: boolean;
  tabs(): BrowserTabRow[];
  /** Open a tab, in front or behind; its tab id. */
  openTab(url: string, activate: boolean): string;
  /** Bring a tab to the front of its window. */
  selectTab(tabId: string): void;
  closeTab(tabId: string): void;
}

const windows = new Map<string, BrowserWindowHandle>();
const listeners = new Set<() => void>();

/** A browser window, while it's open. */
export function registerBrowserWindow(handle: BrowserWindowHandle): () => void {
  windows.set(handle.windowId, handle);
  browserTabsChanged();
  return () => {
    if (windows.get(handle.windowId) === handle) windows.delete(handle.windowId);
    browserTabsChanged();
  };
}

/** A window's tabs changed: those waiting on one hear it. */
export function browserTabsChanged(): void {
  for (const listener of [...listeners]) listener();
}

export function browserWindows(): BrowserWindowHandle[] {
  return [...windows.values()];
}

export function browserWindow(windowId: string): BrowserWindowHandle | undefined {
  return windows.get(windowId);
}

/** The window a tab's page is in, and the tab, by the page's WebContents id. */
export function findBrowserTab(wcId: number): { window: BrowserWindowHandle; tab: BrowserTabRow } | null {
  for (const window of windows.values()) {
    const tab = window.tabs().find((t) => t.wcId === wcId);
    if (tab) return { window, tab };
  }
  return null;
}

/**
 * Act in a tab's page (the Assistant's click, typing or keys) keeping the
 * keyboard where the user has it. Chromium gives a page the keyboard when
 * it's clicked, and gives it back to the desktop when Tab goes past its
 * last field; a page is the desktop's <webview>, so what the user typed
 * next would go into the page the Assistant is working in (and its window
 * come to the front), or nowhere. Unless the user is in that page already,
 * the focus goes straight back where it was, before they can type. A press
 * of their own meanwhile, anywhere (a page's arrives as the guestInput
 * service's pointerdown, which the Assistant's own presses don't make),
 * leaves it where they put it.
 */
export async function keepingFocus<T>(wcId: number, act: () => Promise<T>): Promise<T> {
  const page = findGuest(wcId);
  const before = document.activeElement;
  if (!page || before === page) return act();
  let theirs = false;
  const pressed = () => {
    theirs = true;
  };
  const restore = () => {
    if (theirs || document.activeElement === before) return;
    if (before instanceof HTMLElement && before !== document.body && before.isConnected) before.focus({ preventScroll: true });
    else if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  };
  const onFocus = (event: FocusEvent) => {
    if (theirs) return;
    // The page's: its window isn't raised for it, nor does it remember it.
    if (event.target === page) event.stopImmediatePropagation();
    setTimeout(restore, 0);
  };
  const onBlur = (event: FocusEvent) => {
    if (!theirs && event.target === before) setTimeout(restore, 0);
  };
  document.addEventListener('focusin', onFocus, true);
  document.addEventListener('focusout', onBlur, true);
  document.addEventListener('pointerdown', pressed, true);
  try {
    return await act();
  } finally {
    document.removeEventListener('focusin', onFocus, true);
    document.removeEventListener('focusout', onBlur, true);
    document.removeEventListener('pointerdown', pressed, true);
    restore();
  }
}

/**
 * What `probe` finds once it finds it, looking again each time a browser
 * window or its tabs change; null after `timeoutMs`.
 */
export function whenBrowser<T>(probe: () => T | null | undefined, timeoutMs: number): Promise<T | null> {
  const now = probe();
  if (now !== null && now !== undefined) return Promise.resolve(now);
  return new Promise((resolve) => {
    const check = () => {
      const found = probe();
      if (found === null || found === undefined) return;
      done(found);
    };
    const done = (value: T | null) => {
      clearTimeout(timer);
      listeners.delete(check);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    listeners.add(check);
  });
}

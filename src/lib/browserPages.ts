/**
 * Whether the Web Browser draws the user's own tabs itself (<din-page>,
 * src/platform/offscreenPage.ts): their pages then never hold the keyboard,
 * so nothing the Assistant does can take it from them, and a tab moves to
 * another window as it is. Off, the user's tabs are embedded <webview>s, as
 * they were before; the Assistant's tabs are drawn by Din either way. A tab
 * keeps the way it was opened with. One setting for every window, kept on
 * this device in localStorage, off until it's turned on: a <din-page> still
 * lacks things a <webview> has from Chromium, and may give way to a
 * <webview> in a patched Electron that doesn't take the keyboard.
 */

const KEY = 'din:browser:draw-pages';
const listeners = new Set<() => void>();
let current: boolean | null = null;

export function getDrawPages(): boolean {
  if (current === null) {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(KEY);
    } catch {
      // No storage: the default.
    }
    current = saved === 'on';
  }
  return current;
}

export function setDrawPages(on: boolean): void {
  current = on;
  try {
    localStorage.setItem(KEY, on ? 'on' : 'off');
  } catch (error) {
    console.warn('Failed to save whether the browser draws pages:', error);
  }
  for (const listener of listeners) listener();
}

export function subscribeDrawPages(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

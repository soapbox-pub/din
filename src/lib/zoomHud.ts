import { useSyncExternalStore } from 'react';

/**
 * The zoom a window was just set to, shown over it for a moment
 * (ZoomHud in Window.tsx): its app's zoom (src/lib/appZoom.ts) or, in the
 * Web Browser, its tab's.
 */

/** How long the level stays up after the last change. */
const SHOWN_MS = 1500;

const shown = new Map<string, number>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Show a window's new zoom (1 is 100%) for a moment. */
export function announceZoom(windowId: string, zoom: number): void {
  clearTimeout(timers.get(windowId));
  shown.set(windowId, zoom);
  timers.set(windowId, setTimeout(() => {
    timers.delete(windowId);
    shown.delete(windowId);
    notify();
  }, SHOWN_MS));
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The zoom to show over a window now, or null. */
export function useAnnouncedZoom(windowId: string): number | null {
  return useSyncExternalStore(subscribe, () => shown.get(windowId) ?? null);
}

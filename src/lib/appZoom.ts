import { useEffect, useSyncExternalStore } from 'react';
import type { AppDefinition } from '@/lib/apps';
import { announceZoom } from '@/lib/zoomHud';
import { dinManifest } from '@/lib/dinApps';

/**
 * Each app's own zoom, on top of the interface zoom: Ctrl+Shift+= and
 * Ctrl+Shift+- step it in the app's window and Ctrl+Shift+0 resets it
 * (DesktopHotkeys, and main for keys pressed in a page), `din apps zoom`
 * and Settings → Display set it. Window zooms its content by it, whatever
 * draws it: a built-in app's or an installed website's page, Settings,
 * System Monitor and the desktop's other windows. It's the app's, not one
 * window's, as a browser keeps a site's. Kept across restarts.
 */

const KEY = 'din:app-zoom';

/** The zoom levels stepped through, as a browser's. */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5] as const;
export const MIN_ZOOM = ZOOM_STEPS[0];
export const MAX_ZOOM = ZOOM_STEPS[ZOOM_STEPS.length - 1];

/** The step after `zoom` going in (1) or out (-1); `zoom` itself at either end. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  if (direction > 0) return ZOOM_STEPS.find((z) => z > zoom) ?? zoom;
  return ZOOM_STEPS.findLast((z) => z < zoom) ?? zoom;
}

let zooms: Record<string, number> | null = null;
const listeners = new Set<() => void>();
/** The windows zoomed by their app's zoom now: window id to app id. */
const zoomable = new Map<string, string>();

function all(): Record<string, number> {
  if (zooms) return zooms;
  zooms = {};
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (saved && typeof saved === 'object') {
      for (const [appId, zoom] of Object.entries(saved)) {
        if (typeof zoom === 'number' && zoom >= MIN_ZOOM && zoom <= MAX_ZOOM) zooms[appId] = zoom;
      }
    }
  } catch {
    // Unreadable: every app at 100%.
  }
  return zooms;
}

/** An app's zoom; 1 is 100%. */
export function appZoom(appId: string): number {
  return all()[appId] ?? 1;
}

/**
 * Set an app's zoom, kept within MIN_ZOOM and MAX_ZOOM, and show it over the
 * app's windows for a moment (at a limit, too: the level it stays at).
 * Returns what it's set to.
 */
export function setAppZoom(appId: string, zoom: number): number {
  const clamped = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
  for (const [windowId, app] of zoomable) if (app === appId) announceZoom(windowId, clamped);
  if (clamped === appZoom(appId)) return clamped;
  const next = { ...all() };
  if (clamped === 1) delete next[appId];
  else next[appId] = clamped;
  zooms = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Storage full or unavailable: it holds until Din restarts.
  }
  for (const listener of listeners) listener();
  return clamped;
}

/** Step an app's zoom in (1) or out (-1), or put it back to 100% (0). Returns its new zoom. */
export function stepAppZoom(appId: string, direction: 1 | -1 | 0): number {
  return setAppZoom(appId, direction === 0 ? 1 : stepZoom(appZoom(appId), direction));
}

/** Whether a window is zoomed by its app's zoom (see useWindowZoom). */
export function isZoomableWindow(windowId: string): boolean {
  return zoomable.has(windowId);
}

/**
 * Whether an app's windows zoom: every app's but the Web Browser's (each
 * tab has its own zoom, Ctrl+= and Ctrl+Shift+= alike) and Linux apps',
 * which draw themselves.
 */
export function isZoomableApp(app: AppDefinition): boolean {
  return !app.native && app.id !== 'web-browser';
}

/**
 * Whether Ctrl+Shift+=, Ctrl+Shift+- and Ctrl+Shift+0 zoom an app's windows:
 * not where its manifest keeps them for itself (`din.ownsZoomKeys`: the
 * office apps' Superscript, Terminal's font size).
 */
export function zoomKeysZoom(appId: string): boolean {
  return !dinManifest(appId)?.din.ownsZoomKeys;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every app's zoom that isn't 100%, by app id (Settings → Display lists them). */
export function useAppZooms(): Readonly<Record<string, number>> {
  return useSyncExternalStore(subscribe, all);
}

/**
 * The zoom a window's content is drawn at: its app's, if its app zooms
 * (isZoomableApp). Marks the window as one Ctrl+Shift+=, Ctrl+Shift+- and
 * Ctrl+Shift+0 zoom while mounted.
 */
export function useWindowZoom(windowId: string, app: AppDefinition | undefined): number {
  const zooms = app !== undefined && isZoomableApp(app);
  const appId = app?.id ?? '';
  useEffect(() => {
    if (!zooms) return;
    zoomable.set(windowId, appId);
    return () => {
      zoomable.delete(windowId);
    };
  }, [zooms, windowId, appId]);
  const zoom = useSyncExternalStore(subscribe, () => appZoom(appId));
  return zooms ? zoom : 1;
}

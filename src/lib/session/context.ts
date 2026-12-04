import type { QueryClient } from '@tanstack/react-query';
import type { NPool } from '@nostrify/nostrify';
import type { AppContextType } from '@/contexts/AppContext';
import type { InstalledAppsManager } from '@/contexts/InstalledAppsContext';
import type { WindowActions } from '@/hooks/useWindows';
import { notifyListeners, type WindowStore } from '@/lib/windowStore';

/** A value that changes, read when needed and followed with subscribe. */
export interface Live<T> {
  get(): T;
  /** Called after every change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** A Live value its owner sets. */
export function liveValue<T>(initial: T): Live<T> & { set(next: T): void } {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      notifyListeners(listeners);
    },
  };
}

/**
 * Runs `run` with what `select` picks from `source` now, and again each time
 * that changes (by `isEqual`, identity unless given), as an effect keyed on
 * it would. Returns the stop.
 *
 * It subscribes before its first read, so no change falls between the two,
 * and a query (liveQuery) has started its fetch by then: its first result
 * reads as loading, not idle, as a mounted useQuery's does.
 */
export function watch<T, K>(
  source: Live<T>,
  select: (value: T) => K,
  run: (picked: K) => void,
  isEqual: (a: K, b: K) => boolean = Object.is,
): () => void {
  let started = false;
  let picked!: K;
  const stop = source.subscribe(() => {
    if (!started) return;
    const next = select(source.get());
    if (isEqual(picked, next)) return;
    picked = next;
    run(next);
  });
  try {
    picked = select(source.get());
    started = true;
    run(picked);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/**
 * What the desktop session's services (./services/) get from the desktop:
 * its window manager, and the parts of React's contexts they use, kept
 * current by SessionServices (src/components/desktop/SessionServices.tsx).
 */
export interface SessionContext {
  /** The window manager's state. */
  windows: WindowStore;
  /** The window manager's actions (stable). */
  actions: WindowActions;
  /** AppConfig and updateConfig. */
  appContext: Live<AppContextType>;
  /** Built-in and installed apps. */
  apps: Live<InstalledAppsManager>;
  /** The Nostr relay pool. */
  nostr: Live<NPool>;
  /** Opens a link the way the desktop's links open (useOpenUrl). */
  openUrl(url: string): void;
  queryClient: QueryClient;
}

/**
 * A desktop session service: a bridge between the system (window.dinos)
 * and the desktop that draws nothing, started once Din's first frame has
 * painted, in a chunk of its own, and stopped (by what it returns) when the
 * session ends. Each module in ./services/ exports one as its default.
 */
export type SessionService = (ctx: SessionContext) => () => void;

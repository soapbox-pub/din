import type { WindowSession, WindowState } from '@/hooks/useWindows';

/**
 * The window manager's state, held outside React (useWindows writes it).
 * Changes apply at once, so an action reads the state the one before it
 * left; components subscribe to just the part they draw with the selector
 * hooks in src/contexts/WindowManagerContext.ts, and plain TypeScript (the
 * session's services, src/lib/session/) reads and follows it directly.
 */
export interface WindowStore {
  get(): WindowSession;
  /** Called after every change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

export interface WritableWindowStore extends WindowStore {
  set(next: WindowSession): void;
}

export function createWindowStore(initial: WindowSession): WritableWindowStore {
  let state = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next) {
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
  };
}

const indexes = new WeakMap<readonly WindowState[], Map<string, WindowState>>();

/** A window by id: the list is indexed once, so each lookup after is O(1). */
export function windowById(windows: readonly WindowState[], id: string): WindowState | undefined {
  let index = indexes.get(windows);
  if (!index) {
    index = new Map(windows.map((w) => [w.id, w]));
    indexes.set(windows, index);
  }
  return index.get(id);
}

/** Whether two lists hold the same items in the same order. */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

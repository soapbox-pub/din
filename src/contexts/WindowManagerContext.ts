import { createContext, useContext, useRef, useSyncExternalStore } from 'react';
import { dockWindows, focusedWindow, type WindowActions, type WindowSession, type WindowState } from '@/hooks/useWindows';
import { sameItems, windowById, type WindowStore } from '@/lib/windowStore';

/**
 * The window manager's state (src/lib/windowStore.ts). The store itself
 * never changes, so providing it re-renders nothing: a component follows
 * the part it draws with useWindowSelector or the hooks below, and
 * re-renders only when that part changes. An event handler or effect that
 * only reads the state calls `useWindowStore().get()` and subscribes to
 * nothing.
 */
export const WindowStoreContext = createContext<WindowStore | undefined>(undefined);

/**
 * Provides just the window-manager actions (open/close/focus/move/...).
 * The value is referentially stable across window mutations, so consumers
 * never re-render when window state changes.
 */
export const WindowActionsContext = createContext<WindowActions | undefined>(
  undefined,
);

/** The window manager's state, to read or subscribe to. Must be used within the Desktop. */
export function useWindowStore(): WindowStore {
  const store = useContext(WindowStoreContext);
  if (!store) {
    throw new Error('useWindowStore must be used within a Desktop');
  }
  return store;
}

/** Access the window-manager actions without subscribing to window state. */
export function useWindowActions(): WindowActions {
  const ctx = useContext(WindowActionsContext);
  if (!ctx) {
    throw new Error('useWindowActions must be used within a Desktop');
  }
  return ctx;
}

/**
 * A part of the window manager's state: re-renders only when what
 * `selector` picks changes, by `isEqual` (identity unless given). A
 * selector that builds a new array or object each time needs an `isEqual`
 * that compares what's in it (sameItems for lists).
 */
export function useWindowSelector<T>(
  selector: (state: WindowSession) => T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useWindowStore();
  // What was picked last and from which state, so an equal pick keeps the
  // value it had: React compares snapshots by identity.
  const last = useRef<{ state: WindowSession; selector: typeof selector; value: T } | null>(null);
  const snapshot = () => {
    const state = store.get();
    const prev = last.current;
    if (prev && prev.state === state && prev.selector === selector) return prev.value;
    const next = selector(state);
    const value = prev && isEqual(prev.value, next) ? prev.value : next;
    last.current = { state, selector, value };
    return value;
  };
  return useSyncExternalStore(store.subscribe, snapshot, snapshot);
}

const focused = (s: WindowSession) => focusedWindow(s.windows);
const focusedId = (s: WindowSession) => focusedWindow(s.windows)?.id ?? null;
const activeWorkspaces = (s: WindowSession) => s.active;
const scratchpadArea = (s: WindowSession) => s.scratchpad;

/** One window, by id: re-renders only when that window changes. */
export function useWindow(id: string | null | undefined): WindowState | undefined {
  return useWindowSelector((s) => (id ? windowById(s.windows, id) : undefined));
}

/** The focused window: re-renders when focus moves, or that window changes. */
export function useFocusedWindow(): WindowState | null {
  return useWindowSelector(focused);
}

/** The focused window's id: re-renders only when focus moves. */
export function useFocusedWindowId(): string | null {
  return useWindowSelector(focusedId);
}

/**
 * The windows with a place in the Dock or taskbar (dockWindows): re-renders
 * when one of them changes, or one comes or goes.
 */
export function useDockWindows(allWorkspaces: boolean): WindowState[] {
  return useWindowSelector((s) => dockWindows(s.windows, allWorkspaces), sameItems);
}

/** The workspace each monitor shows (activeWorkspace reads it). */
export function useActiveWorkspaces(): Record<string, number> {
  return useWindowSelector(activeWorkspaces);
}

/** The monitor showing the scratchpad, or null. */
export function useScratchpadArea(): string | null {
  return useWindowSelector(scratchpadArea);
}

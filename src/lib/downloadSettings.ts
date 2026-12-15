import { useSyncExternalStore } from 'react';
import { getBrowserBridge } from '@/lib/browser';

/**
 * Browser Settings → Ask where to save each download: on, a download opens
 * Din's save picker; off, it goes straight to ~/Downloads. One setting for
 * every window, kept by main in Din's data (main.mts, downloads.json), which
 * is what acts on it; this mirrors it for the settings page and the
 * `din browser ask-where-to-save` command.
 */

let current: boolean | null = null;
let loading: Promise<boolean> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** Whether a download asks where to save it (on unless the user turned it off). */
export async function getAskWhereToSave(): Promise<boolean> {
  if (current !== null) return current;
  const bridge = getBrowserBridge();
  if (!bridge) return true;
  loading ??= bridge.getAskWhereToSave().then(
    (ask) => {
      current = ask;
      notify();
      return ask;
    },
    () => true,
  );
  return loading;
}

export async function setAskWhereToSave(ask: boolean): Promise<void> {
  const bridge = getBrowserBridge();
  if (!bridge) throw new Error('Downloads need Din’s Electron host');
  await bridge.setAskWhereToSave(ask);
  current = ask;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  void getAskWhereToSave();
  return () => listeners.delete(listener);
}

/** The setting, for a switch: null until main has said. */
export function useAskWhereToSave(): boolean | null {
  return useSyncExternalStore(subscribe, () => current);
}

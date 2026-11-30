import { useCallback } from 'react';
import { useWindowId } from '@/contexts/WindowAppContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import type { WindowParams } from '@/hooks/useWindows';

/**
 * Open one of the desktop's own windows as a child window of the one this
 * is in (Settings' Add a Printer, its fingerprint setup): centered over it,
 * above it, closed with it. Outside a window, it opens as any other.
 */
export function useOpenChildWindow(): (appId: string, params?: WindowParams) => string | undefined {
  const { open } = useWindowActions();
  const parent = useWindowId();
  return useCallback(
    (appId: string, params?: WindowParams) => open(appId, params, parent ? { parent } : undefined),
    [open, parent],
  );
}

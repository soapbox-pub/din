import { createContext, useContext } from 'react';
import type { Monitor, Rect, WorkArea } from '@/lib/monitors';

/** The monitors Din's window spans (see src/lib/monitors.ts). */
export interface MonitorsLayout {
  /** Every monitor, in viewport CSS pixels. */
  monitors: Monitor[];
  /** The one carrying the menu bar, Dock, and system UI. */
  primary: Monitor;
  /**
   * The whole viewport: Din's window, which may run on past the screen into
   * the Assistant's area. Only what has to reach there (the window stack)
   * goes by this; anything about the user's screen goes by `screen`.
   */
  width: number;
  height: number;
  /** The user's screen: the box around every monitor (screenRect in src/lib/monitors.ts). */
  screen: Rect;
  /** Whether the host's monitors are known yet (until then, the viewport stands in). */
  ready: boolean;
  /**
   * Where the Assistant's windows are drawn, beside the monitors and on
   * none of them (assistantAreaRect), or null where the window has no such
   * place: then they're drawn over everything, too faint to see (Window).
   */
  assistantArea: Rect | null;
}

export const MonitorsContext = createContext<MonitorsLayout | undefined>(undefined);

/** Access the monitor layout. Must be used within a MonitorsProvider. */
export function useMonitors(): MonitorsLayout {
  const ctx = useContext(MonitorsContext);
  if (!ctx) {
    throw new Error('useMonitors must be used within a MonitorsProvider');
  }
  return ctx;
}

/**
 * The desktop's monitors in workspace coordinates, for the window manager:
 * one work area per monitor (the primary's leaves out the menu bar).
 */
export const WorkAreasContext = createContext<WorkArea[] | undefined>(undefined);

/** Access the desktop's work areas. Must be used within the Desktop. */
export function useWorkAreas(): WorkArea[] {
  const ctx = useContext(WorkAreasContext);
  if (!ctx) {
    throw new Error('useWorkAreas must be used within a Desktop');
  }
  return ctx;
}

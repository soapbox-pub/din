import { useEffect, useState } from 'react';
import { useParentLine } from '@/shared/childWindows';
import type { Mode } from './state';

/**
 * The advanced calculator's panels, each a window of its own and a child of
 * the calculator's, on its line (`useChildLine`): Mode, the Catalog,
 * Variables and New Matrix, by their `window` launch param. The calculator
 * tells them its mode and variables (`state`, whenever they change, and
 * when one says it's `ready`); they tell it what to type, try, delete or
 * set, which it does as the dialogs' buttons did.
 */
export type ToolWindow = 'mode' | 'catalog' | 'vars' | 'matrix';

export const TOOL_WINDOWS: Record<ToolWindow, { title: string; size: { width: number; height: number } }> = {
  mode: { title: 'Mode', size: { width: 460, height: 460 } },
  catalog: { title: 'Catalog', size: { width: 640, height: 680 } },
  vars: { title: 'Variables', size: { width: 480, height: 560 } },
  matrix: { title: 'New Matrix', size: { width: 520, height: 520 } },
};

export type ToTool = { type: 'state'; mode: Mode; vars: Record<string, string> };

export type FromTool =
  | { type: 'ready' }
  /** Type this where the calculator types; `home` leaves the table for the home screen first. */
  | { type: 'insert'; text: string; home?: boolean }
  /** Run an example on the home screen. */
  | { type: 'try'; example: string }
  | { type: 'delete'; names: string[] }
  | { type: 'mode'; mode: Mode };

export function toolWindowOf(params: Record<string, unknown>): ToolWindow | null {
  const w = params.window;
  return w === 'mode' || w === 'catalog' || w === 'vars' || w === 'matrix' ? w : null;
}

/** In a panel: the calculator's line, and its mode and variables once it's said them. */
export function useCalculator(params: Record<string, unknown>) {
  const [state, setState] = useState<ToTool | null>(null);
  const line = useParentLine<FromTool, ToTool>(params, (message) => {
    if (message.type === 'state') setState(message);
  });
  useEffect(() => line.post({ type: 'ready' }), [line]);
  return { line, state };
}

import { useEffect, useRef, useState } from 'react';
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

export type ToTool =
  | { type: 'state'; mode: Mode; vars: Record<string, string> }
  /** The advanced calculator is going away: close. */
  | { type: 'close' };

/** How long a panel waits for its calculator to answer `ready` before closing. */
const ANSWER_WITHIN_MS = 1000;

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

/**
 * In a panel: the calculator's line, and its mode and variables once it's
 * said them. A panel is never left open on nothing: it closes when the
 * calculator says so, when it wasn't opened on a line, and when no
 * calculator answers its `ready` within a second.
 */
export function useCalculator(params: Record<string, unknown>) {
  const [state, setState] = useState<Extract<ToTool, { type: 'state' }> | null>(null);
  const answered = useRef(false);
  const line = useParentLine<FromTool, ToTool>(params, (message) => {
    if (message.type === 'close') return window.close();
    answered.current = true;
    setState(message);
  });
  useEffect(() => {
    if (!line.connected) {
      window.close();
      return;
    }
    line.post({ type: 'ready' });
    const timer = setTimeout(() => {
      if (!answered.current) window.close();
    }, ANSWER_WITHIN_MS);
    return () => clearTimeout(timer);
  }, [line]);
  return { line, state };
}

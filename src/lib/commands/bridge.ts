import type { Answer } from './index';
import type { CommandProgress } from './types';

/** What the desktop's preload exposes for `din` commands (electron/preload.cjs). */
export interface CommandBridge {
  /** CommandRequest in electron/din-launch.mts, unchecked. */
  onRun(callback: (request: unknown) => void): () => void;
  /**
   * Commands sent before anything listened (before the desktop's first
   * frame, or while it reloaded) and not yet taken, which main still holds.
   */
  pending(): Promise<unknown[]>;
  taken(id: string): Promise<void>;
  /** How a command still running is getting on. */
  progress(id: string, update: CommandProgress): Promise<void>;
  answer(id: string, answer: Answer): Promise<void>;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    commands?: CommandBridge;
  }
}

export function getCommandBridge(): CommandBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.commands;
}

/**
 * `caller` is who ran it, as main found it from the kernel ('Assistant',
 * 'Terminal', a program's name), and `session` the Assistant conversation,
 * there only when the Assistant's server ran it.
 */
export type CommandRequest =
  | { id: string; argv: string[]; cwd: string; caller: string; session?: string }
  | { id: string; path: string[]; input: Record<string, unknown>; cwd: string; caller: string; session?: string };

/** A request from main, checked. */
export function parseCommandRequest(raw: unknown): CommandRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  const cwd = typeof r.cwd === 'string' ? r.cwd : '';
  const caller = typeof r.caller === 'string' && r.caller ? r.caller.slice(0, 64) : 'A program';
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');
  const session = typeof r.session === 'string' ? { session: r.session } : {};
  if (strings(r.argv)) return { id: r.id, argv: r.argv, cwd, caller, ...session };
  if (strings(r.path) && typeof r.input === 'object' && r.input !== null && !Array.isArray(r.input)) {
    return { id: r.id, path: r.path, input: r.input as Record<string, unknown>, cwd, caller, ...session };
  }
  return null;
}

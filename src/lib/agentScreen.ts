/**
 * Typed access to the Assistant's own screen (`window.dinos.agentScreen`,
 * electron/preload.cjs + electron/agent-screen.mts): a display out of the
 * user's sight and hearing where the programs the Assistant tests run, so
 * they don't pop up over what the user is doing; `din screen` sees and
 * drives it. `din screen run` puts a program there, or on the user's screen.
 *
 * Absent outside the Electron shell; callers feature-detect with
 * `getAgentScreenBridge()`.
 */

export type ScreenChoice = 'hidden' | 'visible';

export interface ScreenWindow {
  id: number;
  /** Its Wayland app id, or X11 class. */
  app: string;
  title: string;
  pid: number | null;
  /** On the screen, in its pixels, with its title bar. */
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  shell: 'wayland' | 'x11';
}

export interface ScreenStatus {
  running: boolean;
  width: number;
  height: number;
  windows: ScreenWindow[];
  wayland: string | null;
  display: string | null;
  /** Its sound's sink, by name. */
  sink: string;
}

/** What `din screen run` runs a program with (electron/din-cli.mts). */
export interface ScreenEnvironment {
  where: ScreenChoice;
  env: Record<string, string>;
  unset: string[];
  /** Run in din-agent-visible.slice when it's one of the Assistant's. */
  visible: boolean;
}

export interface ScreenShot {
  path: string;
  /** Where on the screen it was taken, in its pixels. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenPointerAction {
  kind: 'move' | 'click' | 'drag' | 'scroll';
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle';
  count?: number;
  toX?: number;
  toY?: number;
  amount?: number;
}

export interface AgentScreenBridge {
  status(): Promise<ScreenStatus>;
  environment(where: ScreenChoice): Promise<ScreenEnvironment>;
  windows(): Promise<ScreenWindow[]>;
  screenshot(file?: string, window?: string): Promise<ScreenShot>;
  pressKeys(keys: string[]): Promise<void>;
  typeText(text: string): Promise<void>;
  pointer(action: ScreenPointerAction): Promise<void>;
  focus(window: string): Promise<ScreenWindow>;
  close(window: string): Promise<ScreenWindow>;
  resize(width: number, height: number): Promise<{ width: number; height: number }>;
  recordAudio(file: string | undefined, seconds: number): Promise<{ path: string; seconds: number }>;
  /** Whether it was running. */
  stop(): Promise<boolean>;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    agentScreen?: AgentScreenBridge;
  }
}

export function getAgentScreenBridge(): AgentScreenBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.agentScreen;
}

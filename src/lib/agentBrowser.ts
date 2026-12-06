/**
 * Typed access to the Assistant's own browser (`window.dinos.agentBrowser`,
 * electron/preload.cjs + electron/agent-browser.mts): web pages the
 * Assistant opens out of sight and works in with `din web`, each in a
 * profile (the user's session, a private one, Tor, or a profile of its own).
 * The menu bar lists them, and AssistantBrowserWindow shows one live.
 *
 * Absent outside the Electron shell; callers feature-detect with
 * `getAgentBrowserBridge()`.
 */

export const ASSISTANT_BROWSER_APP_ID = 'assistant-browser';

export interface AgentPage {
  id: string;
  /** `you`, `private`, `tor`, or one of the Assistant's own profiles' names. */
  profile: string;
  /** The Assistant conversation that opened it. */
  conversation: string | null;
  url: string;
  title: string;
  loading: boolean;
  createdAt: number;
  usedAt: number;
  /** The page that opened it (window.open). */
  opener: string | null;
  /** Whether a window shows it now. */
  viewed: boolean;
  /** Set while it's handed to the user: why. */
  handoff: { reason: string; at: number } | null;
  width: number;
  height: number;
  /** Set while the page waits for files (`din web upload`): whether its field takes several. */
  fileChooser: { multiple: boolean } | null;
}

export interface AgentProfile {
  name: string;
  kind: 'you' | 'private' | 'tor' | 'named';
  createdAt?: number;
  pages: number;
}

/** An action that wasn't done because it's the user's to do; the page is handed to them. */
export interface HandedOff {
  handedOff: string;
}

export interface AgentSnapshot {
  page: AgentPage;
  text: string;
  truncated: boolean;
}

export interface AgentFrame {
  id: string;
  width: number;
  height: number;
  jpeg: Uint8Array;
}

/** The user's pointer or keys, from the window showing a page. */
export type AgentInput =
  | {
      type: 'mouse';
      kind: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
      x: number;
      y: number;
      button: 'none' | 'left' | 'middle' | 'right';
      buttons: number;
      clickCount: number;
      modifiers: number;
      deltaX?: number;
      deltaY?: number;
    }
  | {
      type: 'key';
      kind: 'keyDown' | 'keyUp';
      key: string;
      code: string;
      keyCode: number;
      text?: string;
      modifiers: number;
      repeat: boolean;
    }
  | { type: 'text'; text: string };

export interface AgentBrowserBridge {
  list(): Promise<AgentPage[]>;
  open(options: { url: string; profile?: string; conversation?: string }): Promise<AgentPage>;
  navigate(id: string, how: 'goto' | 'back' | 'forward' | 'reload', url?: string): Promise<AgentPage>;
  snapshot(id: string, options?: { interactive?: boolean; maxChars?: number }): Promise<AgentSnapshot>;
  text(id: string, options?: { from?: number; maxChars?: number }): Promise<{ page: AgentPage; text: string; total: number }>;
  screenshot(id: string, file?: string): Promise<{ path: string; width: number; height: number }>;
  /** By ref, or by `text` (the `nth` when several say it), or at the point `x`,`y`: exactly one. */
  click(
    id: string,
    ref: string | undefined,
    options?: { button?: string; double?: boolean; text?: string; nth?: number; x?: number; y?: number },
  ): Promise<AgentPage | HandedOff>;
  type(id: string, ref: string, text: string, options?: { append?: boolean; submit?: boolean }): Promise<AgentPage | HandedOff>;
  select(id: string, ref: string, options: string[]): Promise<{ page: AgentPage; selected: string[] }>;
  /** Into the file field `ref` is, or the one a click on it asks for; with no ref, the one the page asked for last. Whole paths. */
  upload(id: string, ref: string | undefined, files: string[]): Promise<{ page: AgentPage; files: string[] } | HandedOff>;
  press(id: string, key: string): Promise<AgentPage | HandedOff>;
  scroll(id: string, options: { ref?: string; screens?: number }): Promise<AgentPage>;
  wait(id: string, options: { text?: string; gone?: string; seconds?: number }): Promise<{ page: AgentPage; found: boolean }>;
  downloads(id: string): Promise<{ file: string; url: string; state: string }[]>;
  close(id: string | 'all'): Promise<void>;
  handOff(id: string, reason: string, wait: boolean): Promise<{ outcome: 'shown' | 'handed-back' | 'closed' | 'timed-out'; page: AgentPage | null }>;
  handBack(id: string): Promise<void>;
  profiles(): Promise<AgentProfile[]>;
  removeProfile(name: string): Promise<void>;
  view(id: string, on: boolean): Promise<void>;
  resize(id: string, width: number, height: number): Promise<void>;
  input(id: string, event: AgentInput): Promise<void>;
  onChanged(callback: (pages: AgentPage[]) => void): () => void;
  onClosed(callback: (id: string) => void): () => void;
  onHandoff(callback: (handoff: { id: string; reason: string }) => void): () => void;
  onFrame(callback: (frame: AgentFrame) => void): () => void;
  onCursor(callback: (cursor: { id: string; cursor: string }) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    agentBrowser?: AgentBrowserBridge;
  }
}

export function getAgentBrowserBridge(): AgentBrowserBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.agentBrowser;
}

export function isHandedOff(value: unknown): value is HandedOff {
  return typeof value === 'object' && value !== null && typeof (value as HandedOff).handedOff === 'string';
}

/** A profile as the user reads it. */
export function profileLabel(profile: string): string {
  switch (profile) {
    case 'you':
      return 'Your session';
    case 'private':
      return 'Private';
    case 'tor':
      return 'Private, through Tor';
    default:
      return `Profile “${profile}”`;
  }
}

/** A page's host, or its address. */
export function pageHost(url: string): string {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/** Electron's cursor types, as CSS cursors. */
export function cssCursor(type: string): string {
  switch (type) {
    case 'pointer':
      return 'default';
    case 'hand':
      return 'pointer';
    case 'text':
    case 'ibeam':
      return 'text';
    case 'vertical-text':
    case 'crosshair':
    case 'wait':
    case 'help':
    case 'progress':
    case 'move':
    case 'grab':
    case 'grabbing':
    case 'not-allowed':
    case 'no-drop':
    case 'copy':
    case 'alias':
    case 'cell':
    case 'context-menu':
    case 'zoom-in':
    case 'zoom-out':
    case 'col-resize':
    case 'row-resize':
    case 'all-scroll':
    case 'e-resize':
    case 'n-resize':
    case 'ne-resize':
    case 'nw-resize':
    case 's-resize':
    case 'se-resize':
    case 'sw-resize':
    case 'w-resize':
    case 'ew-resize':
    case 'ns-resize':
    case 'nesw-resize':
    case 'nwse-resize':
      return type;
    case 'none':
      return 'none';
    default:
      return 'default';
  }
}

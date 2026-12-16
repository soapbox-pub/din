/**
 * Typed access to the Assistant at work in the Web Browser
 * (`window.dinos.agentBrowser`, electron/preload.cjs +
 * electron/agent-browser.mts): reading and acting in browser tabs, the
 * user's own or those in the Assistant's windows, by their WebContents id.
 * The tab commands of `din browser` (src/lib/commands/browserTabs.ts) drive
 * it, and the Web Browser shows over a tab that the Assistant is working in
 * it, or needs the user there (AssistantTabNotice).
 *
 * Absent outside the Electron shell; callers feature-detect with
 * `getAgentBrowserBridge()`.
 */

import { useSyncExternalStore } from 'react';

export interface AgentTab {
  /** The tab's WebContents id. */
  id: number;
  /** Whose session it's in: the user's, a private window's, or Tor's. */
  profile: 'you' | 'private' | 'tor';
  url: string;
  title: string;
  loading: boolean;
  /** The Assistant is working in it now, or was a moment ago. */
  working: boolean;
  /** The user pressed Stop on it a little while ago, which keeps the Assistant out. */
  stopped: boolean;
  /** Set while something in it is left to the user: why. */
  handoff: { reason: string; at: number } | null;
  /** Set while the page waits for files (`din browser upload`): whether its field takes several. */
  fileChooser: { multiple: boolean } | null;
}

/** An action that wasn't done because it's the user's to do. */
export interface HandedOff {
  handedOff: string;
}

export interface AgentSnapshot {
  tab: AgentTab;
  text: string;
  truncated: boolean;
}

export interface AgentBrowserBridge {
  /** Every browser tab that has a page. */
  list(): Promise<AgentTab[]>;
  /** Wait (a while) for a tab's page to finish loading. */
  load(id: number): Promise<AgentTab>;
  navigate(id: number, how: 'goto' | 'back' | 'forward' | 'reload', url?: string): Promise<AgentTab>;
  snapshot(id: number, options?: { interactive?: boolean; maxChars?: number }): Promise<AgentSnapshot>;
  text(id: number, options?: { from?: number; maxChars?: number }): Promise<{ tab: AgentTab; text: string; total: number }>;
  screenshot(id: number, file?: string): Promise<{ path: string; width: number; height: number }>;
  /** By ref, or by `text` (the `nth` when several say it), or at the point `x`,`y`: exactly one. */
  click(
    id: number,
    ref: string | undefined,
    options?: { button?: string; double?: boolean; text?: string; nth?: number; x?: number; y?: number },
  ): Promise<AgentTab | HandedOff>;
  /** Into the element with this ref, or with a null ref and `focused`, into whatever has the keyboard, in any of the page's frames. */
  type(id: number, ref: string | null, text: string, options?: { append?: boolean; submit?: boolean; focused?: boolean }): Promise<AgentTab | HandedOff>;
  select(id: number, ref: string, options: string[]): Promise<{ tab: AgentTab; selected: string[] }>;
  /** Into the file field `ref` is, or the one a click on it asks for; with no ref, the one the page asked for last. Whole paths. */
  upload(id: number, ref: string | undefined, files: string[]): Promise<{ tab: AgentTab; files: string[] } | HandedOff>;
  press(id: number, key: string): Promise<AgentTab | HandedOff>;
  scroll(id: number, options: { ref?: string; screens?: number }): Promise<AgentTab>;
  wait(id: number, options: { text?: string; gone?: string; seconds?: number }): Promise<{ tab: AgentTab; found: boolean }>;
  downloads(id: number): Promise<{ file: string; url: string; state: string }[]>;
  /** Leave something in a tab to the user; with `wait`, until they press Done. */
  handOff(id: number, reason: string, wait: boolean): Promise<{ outcome: 'shown' | 'handed-back' | 'closed' | 'timed-out'; tab: AgentTab | null }>;
  /** The user's Done, on a tab left to them. */
  done(id: number): Promise<void>;
  /** The user's Stop, on a tab the Assistant is working in: it stays out for a while. */
  stop(id: number): Promise<void>;
  /**
   * Which tabs are in the Assistant's own windows, out of the user's sight
   * (`hidden`), or no longer are: their downloads go straight to ~/Downloads
   * without asking the user where.
   */
  setOutOfSight(ids: number[], hidden: boolean): Promise<void>;
  /** The tabs being worked in, stopped or left to the user, each time that changes. */
  onChanged(callback: (tabs: AgentTab[]) => void): () => void;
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

// What the Assistant is doing in tabs, by tab, for the Web Browser to show.
let notices = new Map<number, AgentTab>();
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!unsubscribe) {
    unsubscribe =
      getAgentBrowserBridge()?.onChanged((tabs) => {
        notices = new Map(tabs.map((t) => [t.id, t]));
        for (const l of listeners) l();
      }) ?? null;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
      notices = new Map();
    }
  };
}

/**
 * What the Assistant is doing in a tab, by its WebContents id: working in
 * it, kept out of it, or waiting on the user there. Undefined when nothing.
 */
export function useAssistantInTab(wcId: number | null): AgentTab | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (wcId === null ? undefined : notices.get(wcId)),
    () => undefined,
  );
}

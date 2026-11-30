import { useEffect, useMemo, useRef, useState } from 'react';
import type { Din } from '@/sdk/din';
import { appLink } from './launch';

/**
 * An app's child windows: what's more than a quick question (its settings,
 * a form, a file's properties, an import) opens in a window of the app's
 * own, named by its `window` launch param, with a tile under the app's in
 * the Dock. Opened as a popup, it's a child window of the one that opened
 * it: centered over it, above it, minimized and closed with it
 * (docs/din/lifecycle.md). The windows talk over a BroadcastChannel
 * (`childChannel`), and each lays itself out with `PanelWindow`.
 */

/** What a child window is, by its launch params: `window` names it, and anything else it needs to start. */
export type ChildWindowParams = { window: string } & Record<string, unknown>;

/** Its size when it opens. */
export interface ChildWindowSize {
  width: number;
  height: number;
}

function childLink(params: ChildWindowParams, size: ChildWindowSize): string {
  return appLink(null, { ...params, floating: true, width: size.width, height: size.height });
}

/** Open a child window of this one. */
export function openChildWindow(params: ChildWindowParams, size: ChildWindowSize): void {
  void window.open(childLink(params, size), '_blank', 'popup');
}

/** Open a child window of this one, handing it files for its `launchQueue`. */
export function launchChildWindow(din: Din, params: ChildWindowParams, size: ChildWindowSize, files: FileSystemHandle[]): Promise<void> {
  return din.app.launch(childLink(params, size), files, { popup: true });
}

/**
 * A channel between an app's windows: its main window and the child windows
 * it opens, each its own page. `post` tells the others; `useMessages` hears
 * them (never its own).
 */
export function childChannel<T>(name: string) {
  const channelName = `din-child-windows:${name}`;
  return {
    post(message: T): void {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage(message);
      channel.close();
    },
    useMessages(onMessage: (message: T) => void): void {
      const latest = useRef(onMessage);
      useEffect(() => {
        latest.current = onMessage;
      });
      useEffect(() => {
        const channel = new BroadcastChannel(channelName);
        channel.onmessage = (e: MessageEvent<T>) => latest.current(e.data);
        return () => channel.close();
      }, []);
    },
  };
}

// ---- a private line between a window and its child windows ----

/** The launch param a child window finds its line to the window that opened it by. */
const LINE_PARAM = 'line';

const lineName = (line: string) => `din-child-line:${line}`;

/**
 * A window's line to the child windows it opens (a document's Format Cells,
 * its Find and Replace): `open` opens one on it, `post` tells them all, and
 * `onMessage` hears what they say. Private to this window and its children:
 * another window of the app, on another document, hears none of it.
 * `ToChild` is what this window says, `ToParent` what its children do.
 */
export function useChildLine<ToChild, ToParent>(onMessage: (message: ToParent) => void) {
  const [line] = useState(() => crypto.randomUUID());
  const latest = useRef(onMessage);
  useEffect(() => {
    latest.current = onMessage;
  });
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    const c = new BroadcastChannel(lineName(line));
    c.onmessage = (e: MessageEvent<{ from: 'child'; message: ToParent }>) => {
      if (e.data?.from === 'child') latest.current(e.data.message);
    };
    channel.current = c;
    return () => {
      c.close();
      channel.current = null;
    };
  }, [line]);
  return useMemo(
    () => ({
      /** Open a child window of this one on this line. */
      open(params: ChildWindowParams, size: ChildWindowSize): void {
        openChildWindow({ ...params, [LINE_PARAM]: line }, size);
      },
      /** Tell this window's children. */
      post(message: ToChild): void {
        channel.current?.postMessage({ from: 'parent', message });
      },
    }),
    [line],
  );
}

/**
 * A child window's line to the window that opened it (`useChildLine`'s
 * `open`): `post` tells it, `onMessage` hears what it says. `connected` is
 * false in a window that wasn't opened on a line (restored on its own, or
 * opened some other way), which should then say so and offer to close.
 * `ToParent` is what this window says, `ToChild` what its parent does.
 */
export function useParentLine<ToParent, ToChild>(params: Record<string, unknown> | undefined, onMessage?: (message: ToChild) => void) {
  const line = typeof params?.[LINE_PARAM] === 'string' ? (params[LINE_PARAM] as string) : null;
  const latest = useRef(onMessage);
  useEffect(() => {
    latest.current = onMessage;
  });
  const channel = useRef<BroadcastChannel | null>(null);
  useEffect(() => {
    if (!line) return;
    const c = new BroadcastChannel(lineName(line));
    c.onmessage = (e: MessageEvent<{ from: 'parent'; message: ToChild }>) => {
      if (e.data?.from === 'parent') latest.current?.(e.data.message);
    };
    channel.current = c;
    return () => {
      c.close();
      channel.current = null;
    };
  }, [line]);
  return useMemo(
    () => ({
      connected: line !== null,
      /** Tell the window that opened this one. */
      post(message: ToParent): void {
        channel.current?.postMessage({ from: 'child', message });
      },
    }),
    [line],
  );
}

import { useEffect, useRef } from 'react';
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

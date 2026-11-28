import { useEffect } from 'react';
import { appLink } from '@/shared/launch';

/**
 * The windows Servers opens beside its own, by their `window` launch param:
 * a new server, a server's compose file, and a server's settings (`server`,
 * its id). They tell the main window what came of them over a
 * BroadcastChannel.
 */
export type ServerWindow = { window: 'new' } | { window: 'compose'; server: string } | { window: 'settings'; server: string };

const SIZES: Record<ServerWindow['window'], { width: number; height: number }> = {
  new: { width: 640, height: 720 },
  compose: { width: 760, height: 720 },
  settings: { width: 560, height: 600 },
};

export function openServerWindow(kind: ServerWindow): void {
  void window.open(appLink(null, { ...kind, floating: true, ...SIZES[kind.window] }));
}

/** What a window tells the main one: a server made, to choose. */
export type ServerWindowMessage = { type: 'created'; id: string };

const CHANNEL = 'servers';

export function announce(message: ServerWindowMessage): void {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage(message);
  channel.close();
}

export function useServerWindowMessages(onMessage: (message: ServerWindowMessage) => void): void {
  useEffect(() => {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e: MessageEvent<ServerWindowMessage>) => onMessage(e.data);
    return () => channel.close();
  }, [onMessage]);
}

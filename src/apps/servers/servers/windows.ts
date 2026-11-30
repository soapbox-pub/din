import { childChannel, openChildWindow } from '@/shared/childWindows';

/**
 * The windows Servers opens beside its own, by their `window` launch param:
 * a new server, and a server's compose file (`server`, its name). Each is a
 * child window of the one that opened it, and tells the main window what
 * came of it.
 */
export type ServerWindow = { window: 'new' } | { window: 'compose'; server: string };

const SIZES: Record<ServerWindow['window'], { width: number; height: number }> = {
  new: { width: 600, height: 720 },
  compose: { width: 760, height: 720 },
};

export function openServerWindow(kind: ServerWindow): void {
  openChildWindow(kind, SIZES[kind.window]);
}

/** What a window tells the main one: a server made, to choose. */
export type ServerWindowMessage = { type: 'created'; id: string };

const channel = childChannel<ServerWindowMessage>('servers');

export const announce = channel.post;
export const useServerWindowMessages = channel.useMessages;

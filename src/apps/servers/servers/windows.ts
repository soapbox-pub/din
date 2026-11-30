import { childChannel, openChildWindow } from '@/shared/childWindows';

/**
 * The windows Servers opens beside its own, by their `window` launch param:
 * the app stores it installs from. Each is a child window of the one that
 * opened it.
 */
export type ServerWindow = { window: 'stores' };

const SIZES: Record<ServerWindow['window'], { width: number; height: number }> = {
  stores: { width: 620, height: 640 },
};

export function openServerWindow(kind: ServerWindow): void {
  openChildWindow(kind, SIZES[kind.window]);
}

/** What a window tells the main one: the stores changed. */
export type ServerWindowMessage = { type: 'stores' };

const channel = childChannel<ServerWindowMessage>('servers');

export const announce = channel.post;
export const useServerWindowMessages = channel.useMessages;

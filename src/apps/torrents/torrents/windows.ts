import { childChannel, openChildWindow } from '@/shared/childWindows';

/**
 * The windows Torrents opens beside its own, by their `window` launch
 * param: adding a torrent (`magnet`, or a .torrent file handed to it) and
 * the settings. Each is a child window of the one that opened it, and tells
 * the main window what came of it.
 */
export type TorrentsWindow = { window: 'add'; magnet?: string } | { window: 'settings' };

export const ADD_WINDOW_SIZE = { width: 560, height: 600 };
const SETTINGS_SIZE = { width: 560, height: 680 };

export function openTorrentsWindow(kind: TorrentsWindow): void {
  openChildWindow(kind, kind.window === 'add' ? ADD_WINDOW_SIZE : SETTINGS_SIZE);
}

/** What a window tells the main one: a transfer it added, to show. */
export type TorrentsWindowMessage = { type: 'added'; id: number };

const channel = childChannel<TorrentsWindowMessage>('torrents');

export const announce = channel.post;
export const useTorrentsWindowMessages = channel.useMessages;

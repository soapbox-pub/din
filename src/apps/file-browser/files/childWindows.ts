import { openChildWindow } from '@/shared/childWindows';
import { windowLaunch } from '@/shared/launch';

/**
 * The windows a Files window opens beside its own, by their `window` launch
 * param, each a child window of the one that opened it: an item's (or
 * several's) Properties, one window per set of items as Finder's Get Info;
 * Keyboard Shortcuts; and Compress, a new archive's name and format, on
 * the opener's line (`useChildLine`) so the tab it was asked from refreshes
 * and selects what it made. (Upload to Blossom is files/upload.ts's.)
 */
export type FilesChildWindow =
  /** `names` in `dir`; none for the folder itself. */
  | { window: 'properties'; dir: string; names: string[] }
  | { window: 'shortcuts' }
  | { window: 'compress'; dir: string; names: string[] };

export const FILES_WINDOW_SIZES: Record<FilesChildWindow['window'], { width: number; height: number }> = {
  properties: { width: 480, height: 640 },
  shortcuts: { width: 480, height: 640 },
  compress: { width: 480, height: 540 },
};

export function openFilesWindow(kind: Exclude<FilesChildWindow, { window: 'compress' }>): void {
  openChildWindow(kind, FILES_WINDOW_SIZES[kind.window]);
}

/** What Compress tells the window that opened it: the archive it made. */
export type CompressMessage = { type: 'compressed'; path: string };

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

/** Which of these windows this one is, by its launch params; null for a Files window. */
export function filesChildWindow(): FilesChildWindow | null {
  const p = windowLaunch().params;
  if (p.window === 'shortcuts') return { window: 'shortcuts' };
  if ((p.window === 'properties' || p.window === 'compress') && typeof p.dir === 'string') {
    return { window: p.window, dir: p.dir, names: isStrings(p.names) ? p.names : [] };
  }
  return null;
}

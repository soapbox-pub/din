/**
 * Typed access to the screen-sharing bridge exposed by the Electron preload
 * (`window.dinos.screenShare`, see electron/preload.cjs + electron/screen-share.mts).
 *
 * A web page's getDisplayMedia() arrives as a pick: the page's origin and
 * what it may share (the entire screen, or one of the open web windows), to
 * which `nativeSources` adds native apps' windows, which the desktop draws.
 * `ScreenSharePicker` answers with a source, or null to refuse. A pick left
 * unanswered times out in main and arrives here as a cancel. The shares
 * running are listed for the menu bar, which can stop them.
 *
 * In a plain browser (`npm run dev:browser`) the bridge is absent, so callers
 * feature-detect via `getScreenShareBridge()`.
 */

import { nativeWindows } from '@/lib/nativeDisplay';

export interface ScreenShareSource {
  id: string;
  kind: 'screen' | 'window';
  title: string;
  /** The page's host, for a web window. */
  subtitle: string;
  /** A JPEG data URL, or null when the window isn't drawn (a background tab). */
  thumbnail: string | null;
  /** A native window's process, whose sound can go with it. */
  pid?: number;
}

export interface ScreenShareRequest {
  requestId: number;
  /** The requesting page's origin (e.g. `https://meet.example`). */
  origin: string;
  /** Whether the page asked for audio too. */
  audioRequested: boolean;
  sources: ScreenShareSource[];
}

export interface ActiveScreenShare {
  id: string;
  origin: string;
  kind: 'screen' | 'window';
  /** 'Entire screen', or the shared window's title. */
  title: string;
  audio: boolean;
}

export interface ScreenShareBridge {
  onPick(callback: (request: ScreenShareRequest) => void): () => void;
  onCancel(callback: (requestId: number) => void): () => void;
  choose(response: { requestId: number; sourceId: string | null; audio: boolean; title?: string; pid?: number }): void;
  list(): Promise<ActiveScreenShare[]>;
  onActive(callback: (shares: ActiveScreenShare[]) => void): () => void;
  stop(id: string): Promise<void>;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    screenShare?: ScreenShareBridge;
  }
}

/** The screen-sharing bridge, or undefined when running outside the shell. */
export function getScreenShareBridge(): ScreenShareBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.screenShare;
}

const THUMB_WIDTH = 320;

/** A canvas as a small JPEG data URL, or null if it can't be read. */
function thumbnailOf(canvas: HTMLCanvasElement): string | null {
  try {
    const scale = Math.min(1, THUMB_WIDTH / canvas.width);
    const small = document.createElement('canvas');
    small.width = Math.max(1, Math.round(canvas.width * scale));
    small.height = Math.max(1, Math.round(canvas.height * scale));
    const context = small.getContext('2d', { alpha: false });
    if (!context) return null;
    context.drawImage(canvas, 0, 0, small.width, small.height);
    return small.toDataURL('image/jpeg', 0.7);
  } catch {
    return null;
  }
}

/** Native apps' windows (Linux and Windows ones) a page may be shown. */
export function nativeSources(): ScreenShareSource[] {
  return nativeWindows().map((surface) => ({
    id: `native:${surface.id}`,
    kind: 'window',
    title: surface.title || surface.wmClass[1] || surface.wmClass[0] || 'Untitled',
    subtitle: 'App',
    thumbnail: thumbnailOf(surface.canvas),
    ...(surface.pid !== null && { pid: surface.pid }),
  }));
}

/** Whether a source can bring its sound: a native window whose app isn't known can't. */
export function canShareSound(source: ScreenShareSource | null): boolean {
  return source !== null && (!source.id.startsWith('native:') || source.pid !== undefined);
}

/** An origin as a readable host (`meet.example`), falling back to the raw string. */
export function displayHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

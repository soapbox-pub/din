/**
 * The shell's end of Din's embedded display.
 *
 * Native Linux apps run on a private X server that Din composites
 * (electron/native-display.mts + native-display-worker.mts). This module is
 * the renderer half: it holds the MessagePort to the compositor process,
 * keeps one <canvas> per X window and paints damaged regions into it as they
 * arrive, and turns DOM input into X input.
 *
 * Canvases live here, outside React, so pixels have somewhere to land before
 * a window mounts, and so a window keeps its last frame across re-renders,
 * minimize and the genie. React components (NativeWindowView, NativeDisplay
 * Host) only adopt a canvas into the DOM and listen for lifecycle events.
 *
 * Coordinates: the X screen is the shell's viewport, in CSS pixels. A popup
 * at root (x, y) is drawn at viewport (x, y); a toplevel's root position is
 * its canvas's viewport position, reported with `setGeometry`. Pixels are
 * the exception: a Wayland app draws at the shell's devicePixelRatio, which
 * the compositor is told with the monitors, so its canvas holds `scale`
 * pixels per CSS pixel (X apps stay at 1, scaled up here).
 */

import { keepAccelerated } from '@/lib/cpuCanvas';
import { getFileClipboard, setFileClipboard } from '@/lib/fileClipboard';
import { getMonitorsBridge, type Monitor, type Rect } from '@/lib/monitors';
import { noteNativeFrame, noteNativeInput } from '@/lib/nativeLatency';
import { setDropAnswer, type DropAnswer } from '@/lib/dinDrag';

/** One X window as the shell knows it. */
export interface NativeSurface {
  /** X window id. */
  id: number;
  /** Override-redirect (menu, tooltip, dropdown) rather than a toplevel. */
  popup: boolean;
  title: string;
  /** EWMH window type suffix: NORMAL, DIALOG, MENU, TOOLTIP, ... */
  kind: string;
  /** Root position and size. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Owner pid and WM_CLASS, for matching the window to an installed app. */
  pid: number | null;
  wmClass: string[];
  transientFor: number | null;
  /**
   * The app draws its own title bar (or none: a Windows program's
   * popup-style window, a splash screen, a desktop widget), so Din's is
   * left off, and the window positions itself.
   */
  csd: boolean;
  /**
   * The app wants full screen and its Din window hasn't taken it up yet: a
   * game mapping in full screen, or asking before its window was up.
   */
  wantsFullscreen: boolean;
  /** The canvas's pixels per CSS pixel: what the app draws at. */
  scale: number;
  canvas: HTMLCanvasElement;
}

/** A window edge or corner, as Din's resize handles name them. */
export type NativeResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** Lifecycle events for the React side. */
export type NativeDisplayEvent =
  | { type: 'open'; surface: NativeSurface }
  | { type: 'popup'; surface: NativeSurface }
  | { type: 'close'; surface: NativeSurface }
  | { type: 'title'; surface: NativeSurface }
  | { type: 'configure'; surface: NativeSurface }
  | { type: 'activate'; surface: NativeSurface }
  /** The app started or stopped drawing its own title bar. */
  | { type: 'decoration'; surface: NativeSurface }
  /**
   * The app's own title bar or edges, under a held button, ask Din to move
   * or resize the window (an interactive gesture, like Din's own chrome).
   */
  | { type: 'move'; surface: NativeSurface }
  | { type: 'resize'; surface: NativeSurface; edge: NativeResizeEdge }
  /** The app's own maximize/minimize buttons. */
  | { type: 'maximize'; surface: NativeSurface; maximized: boolean }
  | { type: 'minimize'; surface: NativeSurface }
  /** The app asked to go full screen (a video's or game's), or to leave it. */
  | { type: 'fullscreen'; surface: NativeSurface; fullscreen: boolean }
  /** Asked to close twice, and still open: offer to force quit. */
  | { type: 'close-ignored'; surface: NativeSurface }
  /** The app locked the pointer (mouse-look) or let it go. */
  | { type: 'pointer-lock'; surface: NativeSurface; locked: boolean };

interface WindowInfo {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
  wmClass: string[];
  pid: number | null;
  kind: string;
  transientFor: number | null;
  /** Absent from servers that predate it. */
  csd?: boolean;
  /** Nothing shows through the window: its canvas can be opaque. */
  opaque?: boolean;
  /** It maps in full screen, or asked for it before it was announced. */
  fullscreen?: boolean;
  /** Pixels per CSS pixel; absent (1) from the X server and older compositors. */
  scale?: number;
}

interface FrameUpdate {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8Array<ArrayBuffer>;
}

/** Messages from the compositor. */
type WorkerMessage =
  | ({ type: 'open' | 'popup' } & WindowInfo)
  | { type: 'close'; id: number }
  | { type: 'title'; id: number; title: string }
  /** `scale` only when it changed. */
  | { type: 'configure'; id: number; x: number; y: number; width: number; height: number; scale?: number }
  | { type: 'activate'; id: number }
  | { type: 'decoration'; id: number; csd: boolean }
  | { type: 'move'; id: number }
  | { type: 'resize'; id: number; edge: string }
  | { type: 'maximize'; id: number; maximized: boolean }
  | { type: 'minimize'; id: number }
  | { type: 'fullscreen'; id: number; fullscreen: boolean }
  | { type: 'pointer-lock'; id: number; locked: boolean }
  /** `source` names the server (X or Wayland) that wants the ack. */
  | { type: 'frames'; source?: string; updates: FrameUpdate[] }
  | { type: 'cursor'; width: number; height: number; xhot: number; yhot: number; data: Uint8Array<ArrayBuffer> }
  /** A named cursor (Wayland cursor-shape: CSS cursor names). */
  | { type: 'cursor'; name: string }
  /** An app copied (files as paths, images as PNG). */
  | { type: 'clipboard'; text?: string; files?: string[]; cut?: boolean; image?: Uint8Array<ArrayBuffer> }
  /** Where the Wayland compositor streams its pixels (see connectFrameStream). */
  | { type: 'frame-stream'; url: string }
  /** What the app a drag was dropped on did with it. */
  | { type: 'drag-result'; action?: string };

interface NativeDisplayBridge {
  connect(): void;
  /** Draw a GPU-rendered window into this canvas (electron/native-gpu.mts). */
  attachCanvas(id: number, canvas: HTMLCanvasElement): void;
  detachCanvas(id: number): void;
  /** Draw a GPU present that arrived on the frame stream. */
  present?(windows: unknown): void;
  /** Whether a window can be shared on its own (electron/window-mirror.mts). */
  canMirror?(id: number): boolean;
  /** Called as a window starts or stops being shared on its own. */
  onMirror?(callback: (id: number, on: boolean) => void): void;
  /** Called once per GPU present batch relayed by the main process, after drawing. */
  onPresented(callback: () => void): void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    nativeDisplay?: NativeDisplayBridge;
  }
}

/**
 * What a Din window adds around its content: the 1px border on each side,
 * and the 48px title bar (src/components/desktop/Window.tsx, min-h-12) -
 * nothing, if the app draws its own. A native window of W x H content needs
 * a Din window this much larger. It must match the frame exactly: an app
 * that sizes itself to what it's given (keeping its aspect ratio, as the
 * Android emulator does) is otherwise handed a smaller box each time its
 * window follows it, and shrinks until it hits the minimum size.
 */
export function windowChrome(surface: { csd: boolean }): { width: number; height: number } {
  return surface.csd ? { width: 0, height: 0 } : { width: 2, height: 50 };
}

const RESIZE_EDGES = new Set<string>(['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']);

/** CSS custom property carrying the app's current cursor. */
export const NATIVE_CURSOR_VAR = '--din-native-cursor';

const surfaces = new Map<number, NativeSurface>();
const listeners = new Set<(event: NativeDisplayEvent) => void>();
let port: MessagePort | null = null;
let started = false;

/** Whether the embedded display can exist here at all. */
export function nativeDisplaySupported(): boolean {
  return typeof window !== 'undefined' && window.dinos?.nativeDisplay !== undefined;
}

/**
 * Connect to the compositor (idempotent). The port arrives asynchronously
 * via window.postMessage from the preload.
 */
export function startNativeDisplay(): void {
  if (started || !nativeDisplaySupported()) return;
  started = true;
  window.addEventListener('message', (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data !== 'din:native-display-port' ||
      !event.ports[0]
    ) {
      return;
    }
    port?.close();
    port = event.ports[0];
    port.onmessage = (e: MessageEvent<WorkerMessage>) => onMessage(e.data);
    if (monitorRects.length > 0) sendMonitors();
  });
  // GPU frames are drawn by the preload; acking them is what paces the apps.
  window.dinos?.nativeDisplay?.onPresented(() => {
    if (import.meta.env.VITE_PROFILE === '1') noteNativeFrame();
    ackOnNextFrame('wayland');
  });
  // What's captured is drawn here, so a game shown straight on the screen
  // comes back to its canvas while it, or all of Din's window, is.
  window.dinos?.nativeDisplay?.onMirror?.((id, on) => {
    if (on) mirrored.add(id);
    else mirrored.delete(id);
    sendDirect(id);
  });
  const monitors = getMonitorsBridge();
  const onCaptured = (captured: boolean) => {
    if (captured === shellCaptured) return;
    shellCaptured = captured;
    for (const id of directRects.keys()) sendDirect(id);
  };
  monitors?.onCaptured?.(onCaptured);
  monitors?.captured?.().then(onCaptured, () => {});
  window.dinos?.nativeDisplay?.connect();
}

/** Subscribe to window lifecycle events. Returns an unsubscribe fn. */
export function subscribeNativeDisplay(listener: (event: NativeDisplayEvent) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getNativeSurface(id: number): NativeSurface | undefined {
  return surfaces.get(id);
}

/** Every live popup, for the overlay layer's first render. */
export function nativePopups(): NativeSurface[] {
  return [...surfaces.values()].filter((s) => s.popup);
}

/** The apps' windows that can be shared on their own (src/lib/screenShare.ts). */
export function nativeWindows(): NativeSurface[] {
  const bridge = typeof window === 'undefined' ? undefined : window.dinos?.nativeDisplay;
  return [...surfaces.values()].filter((s) => !s.popup && bridge?.canMirror?.(s.id) === true);
}

function emit(event: NativeDisplayEvent): void {
  for (const listener of listeners) listener(event);
}

function send(message: unknown): void {
  port?.postMessage(message);
}

/**
 * Ack a batch once it's actually on screen: at the shell's next animation
 * frame. Acks are what release apps' frame callbacks (their vsync), so acking
 * as soon as a batch was drawn let an app like Firefox render far faster than
 * any display refreshes; tied to rAF, apps run at the real refresh rate.
 */
function ackOnNextFrame(source: string | undefined): void {
  requestAnimationFrame(() => {
    // Straight back to the compositor when its stream is up, rather than
    // through the display worker.
    if (source === 'wayland' && frameStream?.readyState === WebSocket.OPEN) frameStream.send('ack');
    else send({ type: 'ack', source });
  });
}

/** A scale the compositor reported, or 1. */
function scaleOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 4 ? value : 1;
}

/** A CSS length in canvas pixels at SCALE, rounded as the compositor rounds it. */
function pixels(length: number, scale: number): number {
  return Math.max(1, Math.round(Math.max(1, length) * scale));
}

/** Each canvas's pixels per CSS pixel. */
const canvasScales = new WeakMap<HTMLCanvasElement, number>();

function createCanvas(width: number, height: number, scale: number, opaque: boolean): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  // GPU-rendered windows are drawn from shared textures every frame.
  keepAccelerated(canvas);
  // An opaque window's frames may be an app's own buffer with no alpha
  // channel (its padding byte must not count), and Chromium needn't blend it.
  if (opaque) canvas.getContext('2d', { alpha: false });
  canvas.width = pixels(width, scale);
  canvas.height = pixels(height, scale);
  canvasScales.set(canvas, scale);
  canvas.style.display = 'block';
  canvas.style.width = `${Math.max(1, width)}px`;
  canvas.style.height = `${Math.max(1, height)}px`;
  canvas.style.cursor = `var(${NATIVE_CURSOR_VAR}, default)`;
  return canvas;
}

/**
 * Resize a canvas to WIDTH x HEIGHT CSS pixels at SCALE, keeping its pixels
 * (scaled, if the scale changed) until the next full frame lands.
 */
function resizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, scale: number): void {
  width = Math.max(1, width);
  height = Math.max(1, height);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const backingWidth = pixels(width, scale);
  const backingHeight = pixels(height, scale);
  const ratio = scale / (canvasScales.get(canvas) ?? 1);
  canvasScales.set(canvas, scale);
  if (canvas.width === backingWidth && canvas.height === backingHeight) return;
  const copy = document.createElement('canvas');
  keepAccelerated(copy);
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext('2d')?.drawImage(canvas, 0, 0);
  canvas.width = backingWidth;
  canvas.height = backingHeight;
  canvas.getContext('2d')?.drawImage(copy, 0, 0, copy.width * ratio, copy.height * ratio);
}

function onMessage(message: WorkerMessage): void {
  switch (message.type) {
    case 'frames': {
      for (const update of message.updates) {
        drawUpdate(
          update.id,
          update.x,
          update.y,
          update.width,
          update.height,
          new Uint8ClampedArray(update.data.buffer, update.data.byteOffset, update.data.byteLength),
        );
      }
      if (import.meta.env.VITE_PROFILE === '1') noteNativeFrame();
      ackOnNextFrame(message.source);
      return;
    }
    case 'frame-stream':
      return connectFrameStream(message.url);
    case 'open':
    case 'popup': {
      const existing = surfaces.get(message.id);
      const surface: NativeSurface = {
        id: message.id,
        popup: message.type === 'popup',
        title: message.title,
        kind: message.kind,
        x: message.x,
        y: message.y,
        width: message.width,
        height: message.height,
        pid: message.pid,
        wmClass: message.wmClass,
        transientFor: message.transientFor,
        csd: message.csd === true,
        wantsFullscreen: message.fullscreen === true || existing?.wantsFullscreen === true,
        scale: scaleOf(message.scale),
        canvas: existing?.canvas ?? createCanvas(message.width, message.height, scaleOf(message.scale), message.opaque === true),
      };
      resizeCanvas(surface.canvas, surface.width, surface.height, surface.scale);
      surfaces.set(surface.id, surface);
      for (const early of earlyUpdates.get(surface.id) ?? []) {
        drawUpdate(surface.id, early.x, early.y, early.width, early.height, early.pixels);
      }
      earlyUpdates.delete(surface.id);
      window.dinos?.nativeDisplay?.attachCanvas(surface.id, surface.canvas);
      // A re-announce (after a shell reload) of a window that already has a
      // Din window must not open a second one.
      if (!existing) emit({ type: message.type, surface });
      return;
    }
    case 'close': {
      const surface = surfaces.get(message.id);
      if (!surface) return;
      surfaces.delete(message.id);
      closeRequests.delete(message.id);
      window.dinos?.nativeDisplay?.detachCanvas(message.id);
      emit({ type: 'close', surface });
      return;
    }
    case 'title': {
      const surface = surfaces.get(message.id);
      if (!surface) return;
      surface.title = message.title;
      emit({ type: 'title', surface });
      return;
    }
    case 'configure': {
      const surface = surfaces.get(message.id);
      if (!surface) return;
      surface.x = message.x;
      surface.y = message.y;
      surface.width = message.width;
      surface.height = message.height;
      if (message.scale !== undefined) surface.scale = scaleOf(message.scale);
      resizeCanvas(surface.canvas, message.width, message.height, surface.scale);
      emit({ type: 'configure', surface });
      return;
    }
    case 'activate': {
      const surface = surfaces.get(message.id);
      if (surface) emit({ type: 'activate', surface });
      return;
    }
    case 'decoration': {
      const surface = surfaces.get(message.id);
      const csd = message.csd === true;
      if (!surface || surface.popup || surface.csd === csd) return;
      surface.csd = csd;
      emit({ type: 'decoration', surface });
      return;
    }
    case 'move':
    case 'minimize': {
      const surface = surfaces.get(message.id);
      if (surface && !surface.popup) emit({ type: message.type, surface });
      return;
    }
    case 'resize': {
      const surface = surfaces.get(message.id);
      if (!surface || surface.popup || !RESIZE_EDGES.has(message.edge)) return;
      emit({ type: 'resize', surface, edge: message.edge as NativeResizeEdge });
      return;
    }
    case 'maximize': {
      const surface = surfaces.get(message.id);
      if (surface && !surface.popup) emit({ type: 'maximize', surface, maximized: message.maximized === true });
      return;
    }
    case 'fullscreen': {
      const surface = surfaces.get(message.id);
      if (!surface || surface.popup) return;
      // Held for a Din window that isn't up yet; the one that is takes it.
      surface.wantsFullscreen = message.fullscreen === true;
      emit({ type: 'fullscreen', surface, fullscreen: message.fullscreen === true });
      return;
    }
    case 'pointer-lock': {
      const surface = surfaces.get(message.id);
      if (surface) emit({ type: 'pointer-lock', surface, locked: message.locked === true });
      return;
    }
    case 'cursor':
      return setCursor(message);
    case 'clipboard':
      void receiveClipboard(message);
      return;
    case 'drag-result':
      dropAnswered?.(message.action === 'none' ? 'none' : 'copy');
      return;
  }
}

/**
 * Patches for windows not announced yet. Wayland pixels and announcements
 * travel on different channels (see connectFrameStream), so a window's first
 * frame can beat its 'open'.
 */
const earlyUpdates = new Map<
  number,
  { x: number; y: number; width: number; height: number; pixels: Uint8ClampedArray<ArrayBuffer> }[]
>();
/** Cap on windows with early patches held (a stuck id mustn't leak). */
const MAX_EARLY_WINDOWS = 16;

function drawUpdate(
  id: number,
  x: number,
  y: number,
  width: number,
  height: number,
  pixels: Uint8ClampedArray<ArrayBuffer>,
): void {
  const surface = surfaces.get(id);
  if (!surface) {
    const held = earlyUpdates.get(id);
    if (held) held.push({ x, y, width, height, pixels });
    else if (earlyUpdates.size < MAX_EARLY_WINDOWS) earlyUpdates.set(id, [{ x, y, width, height, pixels }]);
    return;
  }
  surface.canvas.getContext('2d')?.putImageData(new ImageData(pixels, width, height), x, y);
}

let frameStream: WebSocket | null = null;

/**
 * Receive Wayland pixels straight from the compositor (native/din-compositor
 * /src/frames.rs) instead of through the display worker: Node and the
 * MessagePort in between cost two full copies of every frame, and capped a
 * full-window repaint at ~130 MB/s; a WebSocket delivers each batch as one
 * ArrayBuffer. The URL is localhost-only and carries a per-session token.
 *
 * Each binary message is a batch: u32 count, then per patch u32 id, i32 x,
 * i32 y, u32 width, u32 height (little-endian) and the RGBA bytes. On the
 * GPU path, where the pixels are shared buffers, the stream carries the
 * presents instead, as JSON text: they'd otherwise wait their turn on Din's
 * main process. Either way each batch is acked back on the stream, which is
 * what paces the apps.
 */
function connectFrameStream(url: string): void {
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f]+$/.test(url)) return;
  frameStream?.close();
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
    if (typeof event.data === 'string') {
      let message: { type?: string; windows?: unknown };
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.type !== 'present') return;
      window.dinos?.nativeDisplay?.present?.(message.windows);
      if (import.meta.env.VITE_PROFILE === '1') noteNativeFrame();
      ackOnNextFrame('wayland');
      return;
    }
    const buffer = event.data;
    const view = new DataView(buffer);
    const count = view.getUint32(0, true);
    let offset = 4;
    for (let i = 0; i < count && offset + 20 <= buffer.byteLength; i += 1) {
      const id = view.getUint32(offset, true);
      const x = view.getInt32(offset + 4, true);
      const y = view.getInt32(offset + 8, true);
      const width = view.getUint32(offset + 12, true);
      const height = view.getUint32(offset + 16, true);
      const length = width * height * 4;
      offset += 20;
      if (offset + length > buffer.byteLength) break;
      drawUpdate(id, x, y, width, height, new Uint8ClampedArray(buffer, offset, length));
      offset += length;
    }
    if (import.meta.env.VITE_PROFILE === '1') noteNativeFrame();
    ackOnNextFrame('wayland');
  };
  frameStream = ws;
}

/**
 * Cursor images already turned into data URLs, by their pixels, oldest
 * first: an animated cursor (one Xwayland animates for an X app) sends its
 * frames over and over, and each is encoded once.
 */
const cursorUrls = new Map<string, string>();
const MAX_CURSOR_URLS = 64;
/** Bumped by every cursor message, so an image still decoding when a newer one comes is dropped. */
let cursorSeq = 0;
/** The image cursor showing now, as a CSS cursor entry, for the next to fall back on. */
let shownCursor: string | null = null;

/** Width, height, hotspot and two 32-bit hashes of the pixels. */
function cursorKey(cursor: { width: number; height: number; xhot: number; yhot: number; data: Uint8Array }): string {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  const { data } = cursor;
  for (let i = 0; i < data.length; i += 1) {
    fnv = Math.imul(fnv ^ data[i], 0x01000193);
    djb = (Math.imul(djb, 33) + data[i]) | 0;
  }
  return `${cursor.width}x${cursor.height}@${cursor.xhot},${cursor.yhot}#${fnv >>> 0}.${djb >>> 0}`;
}

function cursorUrl(cursor: Extract<WorkerMessage, { type: 'cursor'; width: number }>): string | null {
  const key = cursorKey(cursor);
  const cached = cursorUrls.get(key);
  if (cached) {
    cursorUrls.delete(key);
    cursorUrls.set(key, cached);
    return cached;
  }
  const canvas = document.createElement('canvas');
  canvas.width = cursor.width;
  canvas.height = cursor.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const pixels = new Uint8ClampedArray(
    cursor.data.buffer,
    cursor.data.byteOffset,
    cursor.data.byteLength,
  );
  ctx.putImageData(new ImageData(pixels, cursor.width, cursor.height), 0, 0);
  const url = canvas.toDataURL();
  cursorUrls.set(key, url);
  const oldest = cursorUrls.keys().next().value;
  if (cursorUrls.size > MAX_CURSOR_URLS && oldest !== undefined) cursorUrls.delete(oldest);
  return url;
}

/**
 * Mirror the app's cursor onto every native canvas, via a CSS variable.
 *
 * A url() cursor shows its fallback until its image has loaded, so a new
 * image goes up only once decoded, and falls back on the one before it, not
 * on `default`: falling back to the pointer's own (animated) theme between
 * an app's frames made the pointer flicker, its animation starting over.
 */
function setCursor(cursor: Extract<WorkerMessage, { type: 'cursor' }>): void {
  const seq = ++cursorSeq;
  if ('name' in cursor) {
    // Cursor-shape names are CSS cursor names; anything else is untrusted
    // text headed for a style property, so only plain names pass.
    const name = /^[a-z-]+$/.test(cursor.name) ? cursor.name : 'default';
    shownCursor = null;
    document.documentElement.style.setProperty(NATIVE_CURSOR_VAR, name);
    return;
  }
  if (cursor.width === 0 || cursor.height === 0) return;
  const url = cursorUrl(cursor);
  if (!url) return;
  const entry = `url(${url}) ${cursor.xhot} ${cursor.yhot}`;
  if (entry === shownCursor) return;
  const image = new Image();
  image.src = url;
  const show = () => {
    if (seq !== cursorSeq) return;
    const fallback = shownCursor ? `${shownCursor}, ` : '';
    shownCursor = entry;
    document.documentElement.style.setProperty(NATIVE_CURSOR_VAR, `${entry}, ${fallback}default`);
  };
  image.decode().then(show, show);
}

// ---------------------------------------------------------------------------
// Window management
// ---------------------------------------------------------------------------

/** Tell the compositor where a toplevel's canvas is and how big. */
export function setNativeGeometry(
  id: number,
  geometry: { x: number; y: number; width: number; height: number },
): void {
  const surface = surfaces.get(id);
  if (!surface) return;
  const x = Math.round(geometry.x);
  const y = Math.round(geometry.y);
  const width = Math.max(1, Math.round(geometry.width));
  const height = Math.max(1, Math.round(geometry.height));
  if (surface.x === x && surface.y === y && surface.width === width && surface.height === height) {
    return;
  }
  surface.x = x;
  surface.y = y;
  surface.width = width;
  surface.height = height;
  resizeCanvas(surface.canvas, width, height, surface.scale);
  send({ type: 'geometry', id, x, y, width, height });
}

/** Din's monitors as last reported, primary first, for a new connection. */
let monitorRects: Rect[] = [];

/**
 * Tell the compositor where Din's monitors are, so apps see each one (a
 * game in full screen fills its monitor) rather than one screen spanning
 * them all, and how many of the shell's pixels a CSS pixel is (its zoom
 * and the screen's scale), for Wayland apps to draw at.
 */
export function setNativeMonitors(monitors: Monitor[]): void {
  monitorRects = [...monitors]
    .sort((a, b) => Number(b.primary) - Number(a.primary))
    .map(({ x, y, width, height }) => ({ x, y, width, height }));
  sendMonitors();
}

function sendMonitors(): void {
  send({ type: 'monitors', monitors: monitorRects, scale: window.devicePixelRatio || 1 });
  watchPixelRatio();
}

let pixelRatioQuery: MediaQueryList | null = null;

/**
 * Tell the compositor again when the pixel ratio changes without the
 * monitors doing so (a windowed Din moved to a screen of another scale).
 */
function watchPixelRatio(): void {
  pixelRatioQuery?.removeEventListener('change', sendMonitors);
  pixelRatioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
  pixelRatioQuery.addEventListener('change', sendMonitors);
}

/** The toplevel holding Din's keyboard focus (0: none). */
let focusedSurface = 0;

/**
 * Give or take a toplevel's keyboard focus. Taking it only applies if it
 * still holds it, so the order in which two windows' effects run can't
 * leave focus on the wrong one.
 */
export function setNativeFocus(id: number, focused: boolean): void {
  if (focused) {
    if (focusedSurface === id) return;
    focusedSurface = id;
    void syncClipboard();
    send({ type: 'focus', id });
  } else if (focusedSurface === id) {
    focusedSurface = 0;
    send({ type: 'focus', id: 0 });
  }
}

/** Tell the app whether Din has its window maximized (its own title bar shows it). */
export function setNativeMaximized(id: number, maximized: boolean): void {
  send({ type: 'state', id, maximized });
}

/**
 * Tell the compositor Din minimized a window or restored it: a game
 * minimized in full screen sees itself restored with it.
 */
export function setNativeMinimized(id: number, minimized: boolean): void {
  send({ type: 'minimized', id, minimized });
}

/** Tell the app whether its window is in full screen. */
export function setNativeFullscreen(id: number, fullscreen: boolean): void {
  send({ type: 'fullscreen', id, fullscreen });
}

/** Where the windows to be shown straight on the screen are (setNativeDirect). */
const directRects = new Map<number, Rect>();
/** Windows shared on their own now. */
const mirrored = new Set<number>();
/** Din's whole window is captured as the screen now. */
let shellCaptured = false;

/**
 * Hand a window in full screen, on top, to the screen's compositor, which
 * in Din's session shows its frames itself (native/din-compositor/src/
 * session/direct.rs) rather than through its canvas here: RECT is where, in
 * viewport CSS pixels, or null to take it back. Elsewhere it changes nothing.
 * One that's captured stays here meanwhile: its frames would go past the
 * capture, which would show it still.
 */
export function setNativeDirect(id: number, rect: Rect | null): void {
  if (rect) directRects.set(id, rect);
  else directRects.delete(id);
  sendDirect(id);
}

function sendDirect(id: number): void {
  const rect = directRects.get(id);
  if (!rect || shellCaptured || mirrored.has(id)) {
    send({ type: 'direct', id });
    return;
  }
  // The compositor's are Din's window's logical pixels.
  const zoom = getMonitorsBridge()?.zoomFactor() ?? 1;
  send({ type: 'direct', id, x: rect.x * zoom, y: rect.y * zoom, width: rect.width * zoom, height: rect.height * zoom });
}

export function raiseNativeWindow(id: number): void {
  send({ type: 'raise', id });
}

/**
 * How long after asking a window to close another close click means "it
 * didn't listen" rather than "close it again".
 */
const CLOSE_PATIENCE_MS = 60_000;

/** X window id -> when the shell last asked it to close. */
const closeRequests = new Map<number, number>();

/**
 * Ask an app to close a window (it may prompt first, or refuse).
 *
 * Asking again while an earlier request is still unanswered reports the
 * window as `close-ignored`, so the shell can offer to force quit - some
 * programs (desktop toys, hung apps) never close on request.
 */
export function closeNativeWindow(id: number): void {
  const asked = closeRequests.get(id);
  const surface = surfaces.get(id);
  closeRequests.set(id, Date.now());
  send({ type: 'close', id });
  if (surface && asked !== undefined && Date.now() - asked < CLOSE_PATIENCE_MS) {
    emit({ type: 'close-ignored', surface });
  }
}

/** Whether an X window is still alive. */
export function isNativeWindowOpen(id: number): boolean {
  return surfaces.has(id);
}

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * Key events are queued behind clipboard reads, so a Ctrl+V reaches the app
 * only after the text it pastes does.
 */
let keyQueue: Promise<void> = Promise.resolve();

/** Keys the servers have seen go down and not yet come up. */
const heldKeys = new Set<number>();

/** DOM mouse button -> X button. */
const BUTTONS = [1, 2, 3, 8, 9];

/**
 * The pointer moved to (x, y). `movement` is the DOM's own movementX/Y,
 * which apps that read relative motion get as is.
 */
export function sendNativeMotion(
  id: number,
  x: number,
  y: number,
  movement?: { dx: number; dy: number },
): void {
  send({ type: 'motion', id, x, y, ...movement });
}

/** Movement while the window holds a pointer lock: the pointer stays put. */
export function sendNativeRelative(id: number, dx: number, dy: number): void {
  if (dx !== 0 || dy !== 0) send({ type: 'relative', id, dx, dy });
}

/**
 * The window's pointer lock ended (Escape, or focus went elsewhere): the app
 * gets it back only on the user's next click in the window.
 */
export function sendNativePointerUnlock(id: number): void {
  send({ type: 'pointer-unlock', id });
}

export function sendNativeButton(
  id: number,
  x: number,
  y: number,
  domButton: number,
  down: boolean,
): void {
  const button = BUTTONS[domButton];
  if (button) send({ type: 'button', id, x, y, button, down });
}

/** Pixels of wheel travel per X scroll click. */
const WHEEL_STEP = 50;
let wheelX = 0;
let wheelY = 0;

/**
 * Wheel input as X scroll buttons (4/5 vertical, 6/7 horizontal). Touchpad
 * scrolling arrives as many small deltas, so travel accumulates until it
 * adds up to a click.
 */
export function sendNativeWheel(id: number, x: number, y: number, event: WheelEvent): void {
  const scale = event.deltaMode === 1 ? WHEEL_STEP / 3 : event.deltaMode === 2 ? WHEEL_STEP * 10 : 1;
  wheelX += event.deltaX * scale;
  wheelY += event.deltaY * scale;
  const click = (button: number) => {
    send({ type: 'button', id, x, y, button, down: true });
    send({ type: 'button', id, x, y, button, down: false });
  };
  while (wheelY >= WHEEL_STEP) {
    click(5);
    wheelY -= WHEEL_STEP;
  }
  while (wheelY <= -WHEEL_STEP) {
    click(4);
    wheelY += WHEEL_STEP;
  }
  while (wheelX >= WHEEL_STEP) {
    click(7);
    wheelX -= WHEEL_STEP;
  }
  while (wheelX <= -WHEEL_STEP) {
    click(6);
    wheelX += WHEEL_STEP;
  }
}

/** The pointer left every native surface. */
export function sendNativeLeave(): void {
  send({ type: 'leave' });
}

/** Whether a keydown is a paste shortcut, which needs the clipboard first. */
function isPaste(event: KeyboardEvent): boolean {
  const key = event.key.toLowerCase();
  return (
    (event.ctrlKey && !event.altKey && key === 'v') ||
    (event.shiftKey && !event.ctrlKey && event.code === 'Insert')
  );
}

/**
 * Forward a key to the focused app. Returns false for keys with no X
 * equivalent, which the caller should leave alone.
 */
export function sendNativeKey(event: KeyboardEvent, down: boolean): boolean {
  const keycode = KEYCODES[event.code];
  if (!keycode) return false;
  if (down) {
    heldKeys.add(keycode);
  } else if (!heldKeys.delete(keycode)) {
    // Pressed elsewhere (the Tab of an Alt+Tab the shell claimed): the
    // servers never saw it go down.
    return true;
  }
  if (down && isPaste(event)) keyQueue = keyQueue.then(syncClipboard);
  keyQueue = keyQueue.then(() => {
    if (import.meta.env.VITE_PROFILE === '1' && down) noteNativeInput('key', event.timeStamp);
    send({ type: 'key', keycode, down });
  });
  return true;
}

/**
 * Let go of every held key: focus left the native window, and the keyups
 * will land elsewhere. The servers count presses, so an Alt that went down
 * in an app and came up in the window switcher would stay held for every
 * app after it.
 */
export function releaseNativeKeys(): void {
  for (const keycode of heldKeys) {
    keyQueue = keyQueue.then(() => send({ type: 'key', keycode, down: false }));
  }
  heldKeys.clear();
}

/**
 * Type text into the focused app (dictation). The display has no way to
 * send text as such, only keys in the app's layout, so it's pasted: the
 * apps' clipboard holds the text for a Ctrl+V. Din's own clipboard is left
 * alone and offered back to the apps at the next focus or paste.
 */
export function typeNativeText(text: string): void {
  const ctrl = KEYCODES.ControlLeft;
  const v = KEYCODES.KeyV;
  keyQueue = keyQueue.then(() => {
    send({ type: 'clipboard', text });
    lastClipboard = null;
    send({ type: 'key', keycode: ctrl, down: true });
    send({ type: 'key', keycode: v, down: true });
    send({ type: 'key', keycode: v, down: false });
    send({ type: 'key', keycode: ctrl, down: false });
  });
}

// ---------------------------------------------------------------------------
// Clipboard
// ---------------------------------------------------------------------------

/** What's on a clipboard, as it crosses between Din and the apps. */
interface ClipboardContents {
  text: string;
  /** Files cut or copied in Files (or an app): their paths are the text. */
  files: { op: 'copy' | 'cut'; paths: string[] } | null;
  image: Uint8Array<ArrayBuffer> | null;
}

/** Past this, an image stays on Din's side (the compositor's own limit). */
const MAX_CLIPBOARD_IMAGE_BYTES = 32 * 1024 * 1024;

/**
 * What was last exchanged with the apps, in either direction, so the same
 * contents aren't offered back to the app they came from (which would take
 * the clipboard from it).
 */
let lastClipboard: string | null = null;

function clipboardKey({ text, files, image }: ClipboardContents): string {
  let hash = 0x811c9dc5;
  for (const byte of image ?? []) hash = Math.imul(hash ^ byte, 0x01000193);
  return JSON.stringify([text, files, image ? [image.length, hash >>> 0] : null]);
}

/**
 * Din's clipboard. Files cut or copied in Files are on it as their paths,
 * so that text is what says they're still the latest thing copied.
 */
async function readClipboard(): Promise<ClipboardContents | null> {
  let text = '';
  let image: Uint8Array<ArrayBuffer> | null = null;
  try {
    for (const item of await navigator.clipboard.read()) {
      if (!text && item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
      if (!image && item.types.includes('image/png')) {
        const blob = await item.getType('image/png');
        if (blob.size <= MAX_CLIPBOARD_IMAGE_BYTES) image = new Uint8Array(await blob.arrayBuffer());
      }
    }
  } catch {
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return null;
    }
  }
  const board = getFileClipboard();
  const files = board && text && text === board.paths.join('\n') ? board : null;
  return { text, files, image };
}

/** Offer the shell's clipboard to apps (on focus, and before a paste). */
async function syncClipboard(): Promise<void> {
  const contents = await readClipboard();
  if (!contents || (!contents.text && !contents.image)) return;
  const key = clipboardKey(contents);
  if (key === lastClipboard) return;
  lastClipboard = key;
  const { text, files, image } = contents;
  send({
    type: 'clipboard',
    ...(text && { text }),
    ...(files && { files: files.paths, cut: files.op === 'cut' }),
    ...(image && { image }),
  });
}

/**
 * An app copied: files go on the Files clipboard (so they paste in Files),
 * images and text on Din's.
 */
async function receiveClipboard(message: Extract<WorkerMessage, { type: 'clipboard' }>): Promise<void> {
  const paths = message.files?.filter((path) => path.startsWith('/')) ?? [];
  if (paths.length > 0) {
    const files = { op: message.cut ? ('cut' as const) : ('copy' as const), paths };
    setFileClipboard(files);
    lastClipboard = clipboardKey({ text: paths.join('\n'), files, image: null });
    return;
  }
  if (message.image) {
    const items: Record<string, Blob> = { 'image/png': new Blob([message.image], { type: 'image/png' }) };
    if (message.text) items['text/plain'] = new Blob([message.text], { type: 'text/plain' });
    try {
      await navigator.clipboard.write([new ClipboardItem(items)]);
    } catch {
      return;
    }
    // Chromium re-encodes the image, so what reads back is what was sent.
    const contents = await readClipboard();
    if (contents) lastClipboard = clipboardKey(contents);
    return;
  }
  if (message.text) {
    lastClipboard = clipboardKey({ text: message.text, files: null, image: null });
    await navigator.clipboard?.writeText(message.text).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Drag and drop (Files, and web pages' text and links, into apps)
// ---------------------------------------------------------------------------

/** Whether a drag from the shell is in the compositor's hands. */
let dragging = false;

/** What a drag into an app carries: files (from Files), or a web page's text, links and HTML. */
export interface NativeDrag {
  files?: string[];
  text?: string;
  links?: string[];
  html?: string;
}

/**
 * What a drag carries that an app can take, from its DataTransfer, if it
 * can be read while it's dragged: a web page's drag, which Din carries
 * itself (a <din-page>'s: src/platform/offscreenPage.ts). A drag the
 * system carries can't be read till it's dropped.
 */
export function nativeDragOf(data: DataTransfer | null): NativeDrag | null {
  if (!data) return null;
  const links = data
    .getData('text/uri-list')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const text = data.getData('text/plain');
  const html = data.getData('text/html');
  if (links.length === 0 && !text && !html) return null;
  return { ...(links.length > 0 ? { links } : {}), ...(text ? { text } : {}), ...(html ? { html } : {}) };
}

/**
 * Something dragged in Din (files from Files, a web page's text or link)
 * is over window `id` at (x, y): the drag goes on into the app (starting
 * there, the first time).
 */
export function sendNativeDragOver(id: number, x: number, y: number, drag: NativeDrag): void {
  if (!dragging) {
    dragging = true;
    // However the drag ends - dropped on a Din window, or let go nowhere -
    // the app hears it's over. A drop on an app is handled before this
    // runs, and has ended it already.
    const end = () => {
      window.removeEventListener('drop', end, true);
      document.removeEventListener('dragend', end, true);
      setTimeout(() => {
        if (!dragging) return;
        dragging = false;
        send({ type: 'drag-end' });
      });
    };
    window.addEventListener('drop', end, true);
    document.addEventListener('dragend', end, true);
  }
  send({ type: 'drag-enter', id, x, y, ...drag });
}

/** The drag left the app's window (for another, or for Din). */
export function sendNativeDragLeave(): void {
  if (dragging) send({ type: 'leave' });
}

/** How long a drop waits for its app to say what it did with it, before it's taken as copied. */
const DROP_ANSWER_MS = 1500;

/** Settles the drop waiting on its app's answer, if one is. */
let dropAnswered: ((answer: DropAnswer) => void) | null = null;

/**
 * It was dropped on window `id`, at (x, y). With the drag's data, what the
 * app does with it is kept for the page it came from (setDropAnswer): the
 * app's own answer, or a copy if none comes.
 */
export function sendNativeDrop(id: number, x: number, y: number, data?: DataTransfer | null): void {
  if (!dragging) return;
  dragging = false;
  send({ type: 'drag-drop', id, x, y });
  if (!data) return;
  dropAnswered?.('copy');
  setDropAnswer(data, new Promise<DropAnswer>((resolve) => {
    const settle = (answer: DropAnswer) => {
      clearTimeout(timer);
      if (dropAnswered === settle) dropAnswered = null;
      resolve(answer);
    };
    const timer = setTimeout(() => settle('copy'), DROP_ANSWER_MS);
    dropAnswered = settle;
  }));
}

/**
 * DOM KeyboardEvent.code -> X keycode on the embedded server (evdev scancode
 * + 8, the mapping every Xorg keymap since 2008 uses). Physical keys, not
 * characters: the server applies its own layout, so this never depends on
 * the shell's.
 */
const KEYCODES: Record<string, number> = Object.fromEntries(
  Object.entries({
    Escape: 1,
    Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6,
    Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11,
    Minus: 12, Equal: 13, Backspace: 14, Tab: 15,
    KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20,
    KeyY: 21, KeyU: 22, KeyI: 23, KeyO: 24, KeyP: 25,
    BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29,
    KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34,
    KeyH: 35, KeyJ: 36, KeyK: 37, KeyL: 38,
    Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43,
    KeyZ: 44, KeyX: 45, KeyC: 46, KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50,
    Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55,
    AltLeft: 56, Space: 57, CapsLock: 58,
    F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68,
    NumLock: 69, ScrollLock: 70,
    Numpad7: 71, Numpad8: 72, Numpad9: 73, NumpadSubtract: 74,
    Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78,
    Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83,
    IntlBackslash: 86, F11: 87, F12: 88,
    NumpadEnter: 96, ControlRight: 97, NumpadDivide: 98, PrintScreen: 99, AltRight: 100,
    Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106,
    End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
    NumpadEqual: 117, Pause: 119,
    MetaLeft: 125, MetaRight: 126, ContextMenu: 127,
  }).map(([code, scancode]) => [code, scancode + 8]),
);

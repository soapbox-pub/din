// A native app's window (a Linux app's, a Windows game's) as a page of its
// own, for a web page sharing just that window (screen-share.mts).
//
// Chromium captures a frame, and a native window has none: it's a canvas in
// the desktop's page. So while one is shared, a small page out of any window
// shows it, and that page's frame is what's captured. The window's buffers
// are the ones the desktop draws from (native-gpu.mts), sent to this page
// too, so nothing is copied but on the GPU; the desktop says which buffer
// the window is in as it draws each (native-display:mirror-present).
//
// Its sound is played in the page too, for the capture to take with the
// picture (app-sound.mts). The page is muted, so the user goes on hearing
// the app itself and nothing twice. The entire screen's sound, every app's, is
// a page of the same kind with nothing to show.
//
// The page is sandboxed, in a session of its own that reaches nothing. It
// lives while something captures it, and goes with the window it shows,
// which ends the share.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import path from 'node:path';
import { BrowserWindow, ipcMain, session, sharedTexture, type WebContents, type WebFrameMain } from 'electron';
import { tapSound, type SoundOf } from './app-sound.mts';
import { gpuBuffer, onGpuBufferDrop } from './native-gpu.mts';

const PRELOAD = path.join(import.meta.dirname, 'window-mirror-preload.cjs');
const PARTITION = 'din-window-mirror';
const PAGE =
  '<!doctype html><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">' +
  '<title>Shared window</title>';

/** How often to look whether the page is still captured. */
const POLL_MS = 1000;
/** How long a share has to begin before it's taken as never begun. */
const START_GRACE_MS = 30_000;
/** How long the window's first frame may take. */
const FIRST_FRAME_MS = 3000;
/** How long the page gets to let go of its buffers before it goes. */
const RELEASE_MS = 250;
const MAX_SIZE = 16384;

interface Mirror {
  win: BrowserWindow;
  /** The buffers the page has, each settled once it holds it. */
  sent: Map<number, Promise<void>>;
  width: number;
  height: number;
  /** When it was last handed out to be captured. */
  askedAt: number;
  began: boolean;
  timer: NodeJS.Timeout;
  loaded: Promise<void>;
  firstFrame: Promise<void>;
  gotFrame: () => void;
  /** Stops its sound, while it has any. */
  hush: (() => void) | null;
}

/** The page that plays every app's sound; native windows' ids start past it. */
const SCREEN_SOUND = 0;

/** By native window id. */
const mirrors = new Map<number, Mirror>();
let shellContents: () => WebContents | null = () => null;
let prepared: Electron.Session | null = null;

function mirrorSession(): Electron.Session {
  if (prepared) return prepared;
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('data:') }));
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  prepared = ses;
  return ses;
}

/** Have the desktop say which buffer the window is in, or stop. */
function tellShell(id: number, on: boolean): void {
  if (id === SCREEN_SOUND) return;
  const shell = shellContents();
  if (shell && !shell.isDestroyed()) shell.send('native-display:mirror', id, on);
}

function stop(id: number): void {
  const mirror = mirrors.get(id);
  if (!mirror) return;
  mirrors.delete(id);
  clearInterval(mirror.timer);
  mirror.gotFrame();
  mirror.hush?.();
  tellShell(id, false);
  const { win, sent } = mirror;
  if (win.isDestroyed()) return;
  // The page lets go of its buffers first: one it still held as it went
  // would be kept for good.
  for (const [buffer, transfer] of sent) {
    void transfer.then(() => {
      if (!win.isDestroyed()) win.webContents.send('window-mirror:drop', buffer);
    });
  }
  sent.clear();
  setTimeout(() => {
    if (!win.isDestroyed()) win.destroy();
  }, RELEASE_MS);
}

function start(id: number): Mirror {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 720,
    useContentSize: true,
    webPreferences: {
      offscreen: { useSharedTexture: true, deviceScaleFactor: 1 },
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webgl: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
      autoplayPolicy: 'no-user-gesture-required',
      session: mirrorSession(),
      preload: PRELOAD,
    },
  });
  const contents = win.webContents;
  contents.setAudioMuted(true);
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Its frames are for whoever captures it; each goes straight back.
  contents.on('paint', (event) => event.texture?.release());
  // This one's end only: the window may be shared again, by another, by then.
  const stopThis = () => {
    if (mirrors.get(id) === mirror) stop(id);
  };
  contents.once('render-process-gone', stopThis);
  win.once('closed', stopThis);

  let gotFrame = () => {};
  const firstFrame = new Promise<void>((resolve) => {
    gotFrame = resolve;
  });
  const mirror: Mirror = {
    win,
    sent: new Map(),
    width: 0,
    height: 0,
    askedAt: Date.now(),
    began: false,
    timer: setInterval(() => {
      if (contents.isDestroyed()) return stop(id);
      if (contents.isBeingCaptured()) {
        mirror.began = true;
        return;
      }
      if (!mirror.began && Date.now() - mirror.askedAt < START_GRACE_MS) return;
      stop(id);
    }, POLL_MS),
    loaded: contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`),
    firstFrame,
    gotFrame,
    hush: null,
  };
  mirrors.set(id, mirror);
  // Once the page can take a buffer, and not before.
  mirror.loaded.then(
    () => {
      if (mirrors.get(id) === mirror) tellShell(id, true);
    },
    stopThis,
  );
  return mirror;
}

/**
 * The frame showing native window `id`, to be captured, once it shows
 * something; null if it can't be had (the window closed, or isn't drawn on
 * the GPU).
 */
export async function mirrorWindow(id: number): Promise<WebFrameMain | null> {
  const mirror = mirrors.get(id) ?? start(id);
  mirror.askedAt = Date.now();
  mirror.began = false;
  let timer: NodeJS.Timeout | undefined;
  const shown = await Promise.race([
    mirror.firstFrame.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), FIRST_FRAME_MS);
    }),
  ]);
  clearTimeout(timer);
  if (mirrors.get(id) !== mirror || mirror.win.isDestroyed()) return null;
  if (!shown) {
    stop(id);
    return null;
  }
  return mirror.win.webContents.mainFrame;
}

/** Play what `of` plays in the mirror's page, from now until it goes. */
function playSound(mirror: Mirror, of: SoundOf): void {
  mirror.hush ??= tapSound(of, (stream, samples) => {
    if (!mirror.win.isDestroyed()) mirror.win.webContents.send('window-mirror:sound', stream, samples);
  });
}

/** Have native window `id`'s share carry its app's sound: the app's process is `pid`. */
export function mirrorSound(id: number, pid: number): void {
  const mirror = mirrors.get(id);
  if (mirror) playSound(mirror, pid);
}

/** The frame playing every app's sound but Din's own, to go with the entire screen. */
export async function screenSound(): Promise<WebFrameMain | null> {
  const mirror = mirrors.get(SCREEN_SOUND) ?? start(SCREEN_SOUND);
  mirror.askedAt = Date.now();
  mirror.began = false;
  await mirror.loaded.catch(() => {});
  if (mirrors.get(SCREEN_SOUND) !== mirror || mirror.win.isDestroyed()) return null;
  playSound(mirror, 'apps');
  return mirror.win.webContents.mainFrame;
}

/** The window is in `buffer` now, `width` x `height` pixels of it. */
function present(mirror: Mirror, buffer: number, width: number, height: number): void {
  const texture = gpuBuffer(buffer);
  const contents = mirror.win.isDestroyed() ? null : mirror.win.webContents;
  if (!texture || !contents || contents.isDestroyed()) return;
  if (mirror.width !== width || mirror.height !== height) {
    mirror.width = width;
    mirror.height = height;
    mirror.win.setContentSize(width, height);
  }
  let transfer = mirror.sent.get(buffer);
  if (!transfer) {
    transfer = sharedTexture
      .sendSharedTexture({ frame: contents.mainFrame, importedSharedTexture: texture }, buffer)
      .catch(() => {
        // The page went away mid-transfer.
      });
    mirror.sent.set(buffer, transfer);
    void transfer.then(mirror.gotFrame);
  }
  contents.send('window-mirror:present', buffer, width, height);
}

export function registerWindowMirrors(options: {
  isShellSender: (event: Electron.IpcMainEvent) => boolean;
  shell: () => WebContents | null;
}): void {
  shellContents = options.shell;

  ipcMain.on('native-display:mirror-present', (event, id: unknown, buffer: unknown, width: unknown, height: unknown) => {
    if (!options.isShellSender(event)) return;
    const mirror = typeof id === 'number' ? mirrors.get(id) : undefined;
    if (!mirror || typeof buffer !== 'number') return;
    if (!isSize(width) || !isSize(height)) return;
    present(mirror, buffer, width, height);
  });

  // The window closed: its share ends with it.
  ipcMain.on('native-display:mirror-gone', (event, id: unknown) => {
    if (options.isShellSender(event) && typeof id === 'number' && id !== SCREEN_SOUND) stop(id);
  });

  // A buffer is let go only once every page that was being given it has it,
  // and each then lets go of its own.
  onGpuBufferDrop((buffer) => {
    const waits: Promise<void>[] = [];
    for (const { sent, win } of mirrors.values()) {
      const transfer = sent.get(buffer);
      if (!transfer) continue;
      sent.delete(buffer);
      waits.push(transfer.then(() => {
        if (!win.isDestroyed()) win.webContents.send('window-mirror:drop', buffer);
      }));
    }
    return waits;
  });
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_SIZE;
}

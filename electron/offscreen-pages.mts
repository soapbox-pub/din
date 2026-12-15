// Offscreen pages (window.dinos.offscreenPages): web pages rendered out of
// any window, which the desktop draws and sends input to itself.
//
// A <webview> is a page inside the desktop's own window, and a press in it
// gives it the keyboard, in the browser process, before the desktop can say
// anything: Chromium focuses the WebContents a mouse press lands in. So the
// Assistant's click in a page of its own took the keyboard from wherever the
// user was typing, and what they typed meanwhile went into its page (checked
// on Electron 43: the protocol's clicks and sendInputEvent's alike, `inert`
// or not). An offscreen page belongs to no window: it never holds the
// keyboard, the Assistant's clicks in it reach it alone, and the user's keys
// reach it only when the desktop, where the keyboard is, sends them. Its
// frames come as GPU textures (useSharedTexture: dmabufs here), handed to
// the shell's preload, which draws each into the page's canvas without a copy.
//
// The desktop's <din-page> element (src/platform/offscreenPage.ts) is to an
// offscreen page what <webview> is to a guest: made when it's put in the
// document, gone when it's taken out, with the same methods and events.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { BrowserWindow, ipcMain, session, sharedTexture } from 'electron';
import { makingOffscreenGuest } from './guest-kind.mts';

/** What the desktop asks for, as a <webview>'s attributes would. */
interface PageRequest {
  partition: string;
  src: string;
  webpreferences?: string;
  allowPopups?: boolean;
  /** The element's size, in the desktop's CSS pixels, and its devicePixelRatio. */
  width: number;
  height: number;
  pixelRatio: number;
}

/** What hardening a page gets, as will-attach-webview gives a <webview>'s guest. */
export type GuestAttachParams = Record<string, string>;

interface Page {
  win: BrowserWindow;
  contents: Electron.WebContents;
  /** Shown in the desktop (not a background tab, not a minimized window). */
  visible: boolean;
  /** Frames on their way to the shell, which may not have drawn them yet. */
  inFlight: number;
  /** The CSS size and ratio the desktop last gave. */
  size: { width: number; height: number; pixelRatio: number };
}

const pages = new Map<number, Page>();

/** Frames handed to the shell and not yet taken: more and the page waits. */
const MAX_IN_FLIGHT = 2;

/** The events a <webview> fires that the desktop listens to, and what each carries. */
const FORWARDED = [
  'did-start-loading',
  'did-stop-loading',
  'dom-ready',
  'did-fail-load',
  'page-title-updated',
  'page-favicon-updated',
  'did-change-theme-color',
  'did-navigate',
  'did-navigate-in-page',
  'update-target-url',
  'render-process-gone',
] as const;

/** The input events the desktop may send a page. */
const INPUT_TYPES = new Set([
  'mouseDown',
  'mouseUp',
  'mouseMove',
  'mouseEnter',
  'mouseLeave',
  'mouseWheel',
  'keyDown',
  'keyUp',
  'char',
]);

/** A page's navigation state, sent with every event so the element can answer synchronously. */
function stateOf(contents: Electron.WebContents) {
  if (contents.isDestroyed()) return { url: '', canGoBack: false, canGoForward: false };
  const history = contents.navigationHistory;
  return { url: contents.getURL(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward() };
}

/** The shell's zoom factor: a page is laid out in DIPs, which the desktop's CSS pixels are zoomed by. */
function shellZoom(shell: Electron.WebContents | null): number {
  const zoom = shell && !shell.isDestroyed() ? shell.getZoomFactor() : 1;
  return zoom > 0 ? zoom : 1;
}

function finite(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

export function registerOffscreenPages(opts: {
  shell: () => Electron.WebContents | null;
  isShellSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean;
  sendToShell: (channel: string, payload?: unknown) => void;
  /**
   * Harden a page's preferences as will-attach-webview does a guest's, and
   * hand its src on to web-contents-created; false refuses the page.
   */
  harden: (webPreferences: Electron.WebPreferences, params: GuestAttachParams) => boolean;
}): void {
  const send = (id: number, type: string, detail: Record<string, unknown> = {}) => {
    const page = pages.get(id);
    opts.sendToShell('offscreen:event', { id, type, detail, state: page ? stateOf(page.contents) : null });
  };

  /** Lay the page out at the element's size, in DIPs. */
  const fit = (page: Page) => {
    const zoom = shellZoom(opts.shell());
    const width = Math.max(1, Math.round(page.size.width * zoom));
    const height = Math.max(1, Math.round(page.size.height * zoom));
    if (!page.win.isDestroyed()) page.win.setContentSize(width, height);
  };

  const create = (request: PageRequest): number | null => {
    const webPreferences: Electron.WebPreferences = {};
    const params: GuestAttachParams = {
      partition: request.partition,
      src: request.src,
      webpreferences: typeof request.webpreferences === 'string' ? request.webpreferences : '',
      ...(request.allowPopups ? { allowpopups: 'true' } : {}),
    };
    if (!opts.harden(webPreferences, params)) return null;
    const zoom = shellZoom(opts.shell());
    const size = {
      width: finite(request.width, 1, 16384, 800),
      height: finite(request.height, 1, 16384, 600),
      pixelRatio: finite(request.pixelRatio, 0.25, 8, 1),
    };
    const win = makingOffscreenGuest(
      () =>
        new BrowserWindow({
          show: false,
          width: Math.max(1, Math.round(size.width * zoom)),
          height: Math.max(1, Math.round(size.height * zoom)),
          useContentSize: true,
          webPreferences: {
            ...webPreferences,
            session: session.fromPartition(request.partition),
            // Pages paint on, though no window shows them: the desktop does.
            backgroundThrottling: false,
            offscreen: { useSharedTexture: true, deviceScaleFactor: size.pixelRatio / zoom },
          },
        }),
    );
    const contents = win.webContents;
    const id = contents.id;
    const page: Page = { win, contents, visible: true, inFlight: 0, size };
    pages.set(id, page);
    contents.setFrameRate(60);

    contents.on('paint', (event) => {
      const texture = event.texture;
      if (!texture) return;
      const shell = opts.shell();
      if (!page.visible || page.inFlight >= MAX_IN_FLIGHT || !shell || shell.isDestroyed()) {
        texture.release();
        return;
      }
      let imported: Electron.SharedTextureImported;
      try {
        imported = sharedTexture.importSharedTexture({
          textureInfo: texture.textureInfo,
          allReferencesReleased: () => texture.release(),
        });
      } catch {
        texture.release();
        return;
      }
      page.inFlight++;
      sharedTexture
        .sendSharedTexture({ frame: shell.mainFrame, importedSharedTexture: imported }, { page: id })
        .catch(() => {})
        .finally(() => {
          page.inFlight--;
          imported.release();
        });
    });

    for (const type of FORWARDED) {
      contents.on(type as 'dom-ready', (...args: unknown[]) => {
        send(id, type, detailOf(type, args));
      });
    }
    contents.on('cursor-changed', (_event, type) => send(id, 'cursor-changed', { cursorType: type }));
    contents.once('destroyed', () => {
      pages.delete(id);
      send(id, 'destroyed');
    });
    void contents.loadURL(request.src).catch(() => {});
    send(id, 'did-attach');
    return id;
  };

  const pageFor = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, id: unknown): Page | null => {
    if (!opts.isShellSender(event) || typeof id !== 'number') return null;
    const page = pages.get(id);
    return page && !page.contents.isDestroyed() ? page : null;
  };

  ipcMain.handle('offscreen:create', (event, request: PageRequest) => {
    if (!opts.isShellSender(event) || !request || typeof request.partition !== 'string' || typeof request.src !== 'string') return null;
    return create(request);
  });

  ipcMain.on('offscreen:destroy', (event, id) => {
    const page = pageFor(event, id);
    if (page && !page.win.isDestroyed()) page.win.destroy();
  });

  ipcMain.on('offscreen:resize', (event, id, width, height, pixelRatio) => {
    const page = pageFor(event, id);
    if (!page) return;
    page.size = {
      width: finite(width, 1, 16384, page.size.width),
      height: finite(height, 1, 16384, page.size.height),
      pixelRatio: finite(pixelRatio, 0.25, 8, page.size.pixelRatio),
    };
    fit(page);
  });

  ipcMain.on('offscreen:visible', (event, id, visible) => {
    const page = pageFor(event, id);
    if (!page || typeof visible !== 'boolean' || page.visible === visible) return;
    page.visible = visible;
    if (visible) {
      page.contents.startPainting();
      // A frame now, not at the page's next change: the canvas was left blank.
      page.contents.invalidate();
    } else {
      page.contents.stopPainting();
    }
  });

  // Input the desktop sends, the user's: from the element, in its CSS
  // pixels, laid out in the page's DIPs here.
  ipcMain.on('offscreen:input', (event, id, input: { type?: unknown } | null) => {
    const page = pageFor(event, id);
    if (!page || !input || typeof input.type !== 'string' || !INPUT_TYPES.has(input.type)) return;
    const zoom = shellZoom(opts.shell());
    const out: Record<string, unknown> = { ...input };
    if (typeof out.x === 'number') out.x = Math.round(out.x * zoom);
    if (typeof out.y === 'number') out.y = Math.round(out.y * zoom);
    try {
      page.contents.sendInputEvent(out as unknown as Electron.MouseInputEvent);
    } catch {
      // A key name Electron doesn't know: nothing to press.
    }
  });

  ipcMain.handle('offscreen:call', async (event, id, method: unknown, args: unknown[]) => {
    const page = pageFor(event, id);
    if (!page) throw new Error('No such page');
    const contents = page.contents;
    const list = Array.isArray(args) ? args : [];
    switch (method) {
      case 'loadURL': {
        const [url, options] = list;
        if (typeof url !== 'string') return;
        await contents.loadURL(url, (options ?? undefined) as Electron.LoadURLOptions | undefined).catch(() => {});
        return;
      }
      case 'reload':
        contents.reload();
        return;
      case 'reloadIgnoringCache':
        contents.reloadIgnoringCache();
        return;
      case 'goBack':
        contents.navigationHistory.goBack();
        return;
      case 'goForward':
        contents.navigationHistory.goForward();
        return;
      case 'setZoomFactor': {
        const [factor] = list;
        if (typeof factor === 'number' && factor > 0) contents.setZoomFactor(factor);
        return;
      }
      case 'executeJavaScript': {
        const [code, userGesture] = list;
        if (typeof code !== 'string') return;
        return contents.executeJavaScript(code, userGesture === true);
      }
      case 'insertCSS': {
        const [css] = list;
        if (typeof css !== 'string') return;
        return contents.insertCSS(css);
      }
      case 'focus':
        contents.focus();
        return;
      case 'blur':
        // The page loses focus as it would to another window.
        if (!page.win.isDestroyed()) page.win.blur();
        return;
      default:
        throw new Error('Unknown method');
    }
  });

  // Every page goes with the shell that drew it (a reload of the desktop).
  const watchShell = () => {
    const shell = opts.shell();
    if (!shell) return;
    shell.on('did-start-navigation', (details) => {
      if (!details.isMainFrame || details.isSameDocument) return;
      for (const page of pages.values()) if (!page.win.isDestroyed()) page.win.destroy();
    });
    shell.once('destroyed', () => {
      for (const page of pages.values()) if (!page.win.isDestroyed()) page.win.destroy();
    });
  };
  watchShell();
}

/** What a forwarded event carries, by the names a <webview>'s DOM event gives it. */
function detailOf(type: string, args: unknown[]): Record<string, unknown> {
  switch (type) {
    case 'did-fail-load': {
      const [, errorCode, errorDescription, validatedURL, isMainFrame] = args;
      return { errorCode, errorDescription, validatedURL, isMainFrame };
    }
    case 'page-title-updated':
      return { title: args[1] };
    case 'page-favicon-updated':
      return { favicons: args[1] };
    case 'did-change-theme-color':
      return { themeColor: args[1] ?? null };
    case 'did-navigate':
      return { url: args[1] };
    case 'did-navigate-in-page':
      return { url: args[1], isMainFrame: args[2] };
    case 'update-target-url':
      return { url: args[1] };
    default:
      return {};
  }
}

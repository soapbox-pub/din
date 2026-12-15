/**
 * The engines underneath every guest (an app, a web page, an extension
 * popup, DevTools): Electron's <webview>, or a page Din draws itself
 * (<din-page>, offscreenPage.ts), which never takes the keyboard. This file,
 * GuestSurface.tsx and offscreenPage.ts are the only places that know them;
 * everything else talks about guests, by element or by id.
 * docs/guest-surfaces.md.
 */
import { isWebviewAvailable } from '@/lib/isElectron';
import { DinPageElement, defineOffscreenPage, OFFSCREEN_TAG, offscreenPagesAvailable } from '@/platform/offscreenPage';

/** Tells main whether a guest is showing (it can't see the desktop's windows). */
export interface GuestVisibilityBridge {
  set(webContentsId: number, hidden: boolean): void;
}

export interface GuestFileDropBridge {
  send(webContentsId: number, type: 'over' | 'drop' | 'cancel', x: number, y: number, paths: string[]): void;
}

/** Has main start what a session needs before its first page loads (the browser's: its ad blocker). */
export interface GuestSessionBridge {
  prepare(partition: string): Promise<void>;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    guestVisibility?: GuestVisibilityBridge;
    /** Present only inside the Electron shell. */
    guestFileDrop?: GuestFileDropBridge;
    /** Present only inside the Electron shell. */
    guestSession?: GuestSessionBridge;
  }
}

const preparing = new Map<string, Promise<void>>();
const prepared = new Set<string>();

/** Whether a partition's pages can load now, without waiting on prepareGuestSession. */
export function guestSessionReady(partition: string): boolean {
  return prepared.has(partition) || !window.dinos?.guestSession;
}

/**
 * Have main ready a partition for pages, once per partition: the first
 * guest in each waits a round trip, and the browser's first page waits for
 * its ad blocker to be blocking. Never rejects: a failure is main's to report.
 */
export function prepareGuestSession(partition: string): Promise<void> {
  let ready = preparing.get(partition);
  if (!ready) {
    ready = (window.dinos?.guestSession?.prepare(partition) ?? Promise.resolve())
      .catch(() => {})
      .then(() => {
        prepared.add(partition);
      });
    preparing.set(partition, ready);
  }
  return ready;
}

/**
 * A part of a request body a guest is loaded with: bytes, or a file the
 * engine reads from disk itself as the request goes (so it's never held in
 * the desktop's memory). Electron's UploadRawData and UploadFile.
 */
export type GuestUploadPart = { type: 'rawData'; bytes: Uint8Array } | { type: 'file'; filePath: string };

/** A load with a request body: a POST, as a form submits one. */
export interface GuestLoadOptions {
  postData: GuestUploadPart[];
  /** Headers, one per line: the body's `Content-Type`. */
  extraHeaders: string;
}

/** A guest's host element in the desktop's document. Opaque outside src/platform. */
export type GuestElement = HTMLElement & { readonly __guest: true };

/** What the engine's element can do, as far as Din uses it. */
interface WebviewElement extends HTMLElement {
  reload(): void;
  reloadIgnoringCache(): void;
  loadURL(url: string, options?: GuestLoadOptions): Promise<void>;
  goBack(): void;
  goForward(): void;
  setZoomFactor(factor: number): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getURL(): string;
  getWebContentsId(): number;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  insertCSS(css: string): Promise<string>;
}

const TAG = 'webview';

/** Whether this host can embed guests at all (Electron); otherwise only iframes. */
export function guestsAvailable(): boolean {
  return isWebviewAvailable();
}

export interface CreateGuestOptions {
  src: string;
  /** The engine's session partition, e.g. `persist:webbrowser`. */
  partition: string;
  /** Extra `webpreferences` the main process reads at attach (and strips). */
  webpreferences?: string;
  /** Let the page open windows (which main routes into tabs). */
  allowPopups?: boolean;
  className?: string;
  /**
   * A page Din draws itself (<din-page>), where the shell has them: the
   * keyboard stays with the desktop, and a click in the page can't take it.
   */
  offscreen?: boolean;
}

/**
 * A configured guest element, not yet in the document. Every attribute is
 * set before insertion, because the engine reads some (`allowpopups`) only
 * at attach and ignores later changes.
 */
export function createGuest(options: CreateGuestOptions): GuestElement {
  if (options.offscreen && offscreenPagesAvailable()) {
    defineOffscreenPage();
    const page = document.createElement(OFFSCREEN_TAG);
    page.setAttribute('partition', options.partition);
    if (options.webpreferences) page.setAttribute('webpreferences', options.webpreferences);
    if (options.allowPopups) page.setAttribute('allowpopups', 'true');
    page.setAttribute('src', options.src);
    if (options.className) page.className = options.className;
    page.style.display = 'block';
    return page as GuestElement;
  }
  const el = document.createElement(TAG);
  el.setAttribute('partition', options.partition);
  if (options.webpreferences) el.setAttribute('webpreferences', options.webpreferences);
  if (options.allowPopups) el.setAttribute('allowpopups', 'true');
  el.setAttribute('src', options.src);
  if (options.className) el.className = options.className;
  el.style.display = 'flex';
  // Focus moving straight from one guest to another moves the document's
  // focus but not the keyboard's: the page it went to never hears of it, and
  // even clicks into it can't take focus from then on (verified on Electron
  // 43). Leaving the other guest first, by way of the shell, does it right.
  // Nor does the element fire focusin when it takes focus, so say so for it,
  // the way the guestInput service does for clicks: that's how the window
  // it's in knows to give it focus back when raised again.
  const focus = el.focus.bind(el);
  el.focus = (focusOptions?: FocusOptions) => {
    const active = document.activeElement;
    if (active !== el && isGuestElement(active)) active.blur();
    focus(focusOptions);
    if (active !== el && document.activeElement === el) el.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
  };
  return el as GuestElement;
}

function engine(el: GuestElement): WebviewElement {
  return el as unknown as WebviewElement;
}

/** The guest's id (its WebContents id), or null before it attaches. */
export function guestId(el: GuestElement): number | null {
  try {
    return engine(el).getWebContentsId();
  } catch {
    return null;
  }
}

/** Whether an element is a guest's host element. */
export function isGuestElement(el: Element | null | undefined): el is GuestElement {
  return !!el && (el.tagName === TAG.toUpperCase() || el.tagName === OFFSCREEN_TAG.toUpperCase());
}

/** Whether a guest is a page Din draws itself (<din-page>), which never holds the keyboard. */
export function isOffscreenGuest(el: GuestElement): boolean {
  return el instanceof DinPageElement;
}

/** Every guest in the desktop's document. */
export function guestElements(): GuestElement[] {
  return [...document.querySelectorAll<HTMLElement>(TAG + ', ' + OFFSCREEN_TAG)] as GuestElement[];
}

/** The host element of the guest with this id, or null. */
export function findGuest(id: number): GuestElement | null {
  return guestElements().find((el) => guestId(el) === id) ?? null;
}

/** The Din window holding the guest with this id, by window id. */
export function guestWindowId(id: number): string | null {
  return findGuest(id)?.closest('[data-window-id]')?.getAttribute('data-window-id') ?? null;
}

/**
 * The frame the engine renders a guest into, inside its host element. A
 * fullscreen page is this frame, which PageFullscreenHost moves and clips.
 */
export function guestFrame(el: GuestElement): HTMLElement | null {
  if (el instanceof DinPageElement) return null;
  return el.shadowRoot?.querySelector('iframe') ?? null;
}

/**
 * Where on the desktop, in its CSS pixels, a point main reports for a
 * guest's page is (where its right-click menu goes). A <webview>'s points
 * are in the desktop window's DIPs, Electron having placed the page in it;
 * a <din-page>'s are in its own page's, which is wherever the element is.
 * `zoom` is the interface zoom the desktop is drawn at.
 */
export function guestPointOnDesktop(el: GuestElement | null, x: number, y: number, zoom: number): { x: number; y: number } {
  if (el instanceof DinPageElement) {
    const rect = el.getBoundingClientRect();
    return { x: rect.left + x / zoom, y: rect.top + y / zoom };
  }
  return { x: x / zoom, y: y / zoom };
}

/**
 * Tell a guest's page whether it's showing (a background tab, a minimized
 * window's aren't): a <webview>'s through main (guestVisibility), a
 * <din-page>'s by its own element, which stops drawing it.
 */
export function setGuestHidden(el: GuestElement, hidden: boolean): void {
  if (el instanceof DinPageElement) {
    el.setVisible(!hidden);
    return;
  }
  const id = guestId(el);
  if (id !== null) window.dinos?.guestVisibility?.set(id, hidden);
}

/**
 * Whether the guest's page is fullscreen. Several can be at once (on
 * different monitors), and document.fullscreenElement is only the last.
 */
export function isGuestFullscreen(el: GuestElement): boolean {
  if (el instanceof DinPageElement) return el.matches(':fullscreen');
  return guestFrame(el)?.matches(':fullscreen') ?? false;
}

/**
 * Lay a <din-page>'s full-screen page out at one monitor's size (null: its
 * own again). A <webview>'s is fitted in main instead (pageFullscreen.fit).
 */
export function fitOffscreenGuest(el: GuestElement, size: { width: number; height: number } | null): void {
  if (el instanceof DinPageElement) el.fitTo(size);
}

/**
 * A live page on its way from one surface to another (a tab moving to
 * another window), with what it showed there.
 */
export interface GuestHandoff {
  readonly element: GuestElement;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
}

/** How long a handed-off page waits for a surface to take it before it goes. */
const HANDOFF_MS = 60_000;

/**
 * Hand a guest's page on to another surface (adoptGuest), whole: its
 * history, its scroll, what was typed in it. Only a <din-page>'s can go:
 * a <webview>'s guest goes with its element. Null for one that can't.
 */
export function handOffGuest(el: GuestElement): GuestHandoff | null {
  if (!(el instanceof DinPageElement) || guestId(el) === null) return null;
  el.hold(HANDOFF_MS);
  return { element: el, canGoBack: el.canGoBack(), canGoForward: el.canGoForward() };
}

/** Put a handed-off page in `container`, as its surface's own. Null if it's gone or taken. */
export function adoptGuest(handoff: GuestHandoff, container: HTMLElement): GuestElement | null {
  const el = handoff.element;
  if (!(el instanceof DinPageElement) || !el.held || guestId(el) === null) return null;
  container.appendChild(el);
  el.release();
  return el;
}

/** The guest's navigation and page controls. All tolerate a guest that isn't attached yet. */
export const guest = {
  reload: (el: GuestElement) => engine(el).reload(),
  reloadIgnoringCache: (el: GuestElement) => engine(el).reloadIgnoringCache(),
  loadURL: (el: GuestElement, url: string, options?: GuestLoadOptions) =>
    options ? engine(el).loadURL(url, options) : engine(el).loadURL(url),
  goBack: (el: GuestElement) => engine(el).goBack(),
  goForward: (el: GuestElement) => engine(el).goForward(),
  canGoBack: (el: GuestElement) => engine(el).canGoBack(),
  canGoForward: (el: GuestElement) => engine(el).canGoForward(),
  getURL: (el: GuestElement) => engine(el).getURL(),
  setZoom(el: GuestElement, factor: number): boolean {
    try {
      engine(el).setZoomFactor(factor);
      return true;
    } catch {
      return false;
    }
  },
  /** Run script in the page. Only for Din's own probes of web pages (icons, selection, size). */
  executeJavaScript: (el: GuestElement, code: string) => engine(el).executeJavaScript(code),
  /**
   * Put the page in full screen, or take it out (F11). Run as a user gesture,
   * which Blink asks of requestFullscreen: the key arrived in the shell.
   */
  toggleFullscreen: (el: GuestElement) =>
    engine(el)
      .executeJavaScript(
        '(document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {}); void 0',
        true,
      )
      .catch(() => {}),
  /** Add a style sheet to the page's current document. Only Din's own styles, never page-supplied ones. */
  insertCSS: (el: GuestElement, css: string) => engine(el).insertCSS(css),
};

/** The engine's events on the host element, by Din's names for them. */
export const GUEST_EVENTS = {
  attach: 'did-attach',
  domReady: 'dom-ready',
  loadStart: 'did-start-loading',
  loadStop: 'did-stop-loading',
  loadFail: 'did-fail-load',
  title: 'page-title-updated',
  favicon: 'page-favicon-updated',
  themeColor: 'did-change-theme-color',
  navigate: 'did-navigate',
  navigateInPage: 'did-navigate-in-page',
  targetUrl: 'update-target-url',
  gone: 'render-process-gone',
} as const;

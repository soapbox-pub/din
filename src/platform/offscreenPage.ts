/**
 * <din-page>: a web page Din draws itself (electron/offscreen-pages.mts).
 *
 * A <webview>'s page is a part of the desktop's window, and a press in it
 * gives it the keyboard, in the browser process, before the desktop hears of
 * it, so the Assistant's clicks in its own pages took the keyboard from
 * wherever the user was typing. A <din-page>'s page is rendered out of any
 * window: its frames are drawn into a canvas here (by the preload, which
 * receives them), and its input is sent from this element's own DOM events.
 * The keyboard never leaves the desktop's document; a page gets the user's
 * keys only while this element has focus, as any field does.
 *
 * It answers to the same methods and fires the same events as a <webview>
 * (guest.ts uses either through one interface), and like one its page is
 * made when the element goes into the document and goes when it's taken
 * out. Unlike one, moving it within the document keeps the page, and so
 * does taking it out while it's held (hold()), for another surface (a tab
 * in another window) to put it back in.
 */

/** The navigation state main sends with every event. */
interface PageState {
  url: string;
  canGoBack: boolean;
  canGoForward: boolean;
}

interface PageEvent {
  id: number;
  type: string;
  detail: Record<string, unknown>;
  state: PageState | null;
}

/**
 * One of the user's input events, in the element's CSS pixels and the
 * DOM's names (main sends it on over the DevTools protocol).
 */
export interface PageInput {
  type: 'mouseDown' | 'mouseUp' | 'mouseMove' | 'mouseLeave' | 'mouseWheel' | 'keyDown' | 'keyUp';
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right';
  /** Which buttons are down, as MouseEvent.buttons has them. */
  buttons?: number;
  clickCount?: number;
  /** Scrolled by, in CSS pixels, as WheelEvent's deltas (down and right are positive). */
  deltaX?: number;
  deltaY?: number;
  key?: string;
  code?: string;
  keyCode?: number;
  /** What the key types, if anything. */
  text?: string;
  location?: number;
  repeat?: boolean;
  modifiers?: string[];
}

export interface OffscreenPagesBridge {
  create(request: {
    partition: string;
    src: string;
    webpreferences?: string;
    allowPopups?: boolean;
    width: number;
    height: number;
    pixelRatio: number;
  }): Promise<number | null>;
  destroy(id: number): void;
  attachCanvas(id: number, canvas: HTMLCanvasElement, popupCanvas: HTMLCanvasElement): void;
  resize(id: number, width: number, height: number, pixelRatio: number): void;
  setVisible(id: number, visible: boolean): void;
  input(id: number, input: PageInput): void;
  call(id: number, method: string, args: unknown[]): Promise<unknown>;
  onEvent(callback: (event: PageEvent) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    offscreenPages?: OffscreenPagesBridge;
  }
}

export const OFFSCREEN_TAG = 'din-page';

/** Whether pages can be drawn by Din here (Electron, with the bridge). */
export function offscreenPagesAvailable(): boolean {
  return !!window.dinos?.offscreenPages;
}

/** The elements by page id, for routing main's events. */
const byId = new Map<number, DinPageElement>();
let listening = false;

function listen(bridge: OffscreenPagesBridge): void {
  if (listening) return;
  listening = true;
  bridge.onEvent((event) => byId.get(event.id)?.pageEvent(event));
}

/** Chromium's cursor names (cursor-changed) as CSS cursors, where they differ or exist. */
const CURSORS: Record<string, string> = {
  hand: 'pointer',
  ibeam: 'text',
  nodrop: 'no-drop',
  'm-panning': 'all-scroll',
  'e-panning': 'all-scroll',
  'n-panning': 'all-scroll',
  'ne-panning': 'all-scroll',
  'nw-panning': 'all-scroll',
  's-panning': 'all-scroll',
  'se-panning': 'all-scroll',
  'sw-panning': 'all-scroll',
  'w-panning': 'all-scroll',
  custom: 'default',
};
const CSS_CURSORS = new Set([
  'default', 'crosshair', 'pointer', 'text', 'wait', 'help', 'e-resize', 'n-resize', 'ne-resize', 'nw-resize',
  's-resize', 'se-resize', 'sw-resize', 'w-resize', 'ns-resize', 'ew-resize', 'nesw-resize', 'nwse-resize',
  'col-resize', 'row-resize', 'move', 'vertical-text', 'cell', 'context-menu', 'alias', 'progress', 'copy',
  'none', 'not-allowed', 'zoom-in', 'zoom-out', 'grab', 'grabbing', 'all-scroll', 'no-drop',
]);

const BUTTONS = ['left', 'middle', 'right'] as const;

function modifiersOf(e: MouseEvent | KeyboardEvent): string[] {
  const mods: string[] = [];
  if (e.shiftKey) mods.push('shift');
  if (e.ctrlKey) mods.push('control');
  if (e.altKey) mods.push('alt');
  if (e.metaKey) mods.push('meta');
  return mods;
}

/** What a key types, if anything: what the layout made of it, with no shortcut modifier. */
function typedText(e: KeyboardEvent): string | null {
  if (e.ctrlKey || e.metaKey) return null;
  if (e.altKey && !e.getModifierState('AltGraph')) return null;
  if (e.key === 'Enter') return '\r';
  return [...e.key].length === 1 ? e.key : null;
}

export class DinPageElement extends HTMLElement {
  #id: number | null = null;
  #creating = false;
  #state: PageState = { url: '', canGoBack: false, canGoForward: false };
  #canvas: HTMLCanvasElement | null = null;
  /** The page's own pop-up (a <select>'s list, a picker), over the page where Chromium put it. */
  #popup: HTMLCanvasElement | null = null;
  #resize: ResizeObserver | null = null;
  #zoom = 1;
  #visible = true;
  /** The page is in full screen (which puts this element in full screen too). */
  #pageFullscreen = false;
  /** While held, out of the document and waiting for a surface to take it: what lets it go if none does. */
  #hold: ReturnType<typeof setTimeout> | null = null;
  /** The size the page is laid out at while full screen on one of several monitors, or null for the element's own. */
  #fit: { width: number; height: number } | null = null;

  connectedCallback(): void {
    if (!this.#canvas) this.#build();
    if (this.#id === null && !this.#creating) void this.#create();
  }

  disconnectedCallback(): void {
    // Moved within the document (taken out and put back in one task), the
    // page stays; taken out, it goes, as a <webview>'s does.
    queueMicrotask(() => {
      if (!this.isConnected && this.#hold === null) this.#destroy();
    });
  }

  /**
   * Keep the page while the element is out of the document, for up to `ms`,
   * for another surface to take it (release()); after that, if none has,
   * it goes as it would have.
   */
  hold(ms: number): void {
    if (this.#hold !== null) clearTimeout(this.#hold);
    this.#hold = setTimeout(() => {
      this.#hold = null;
      if (!this.isConnected) this.#destroy();
    }, ms);
  }

  /** Whether it's held, waiting for a surface to take it. */
  get held(): boolean {
    return this.#hold !== null;
  }

  /** Stop holding it: put back in the document, it's an element like any other again. */
  release(): void {
    if (this.#hold !== null) clearTimeout(this.#hold);
    this.#hold = null;
    if (!this.isConnected) this.disconnectedCallback();
  }

  #build(): void {
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    this.appendChild(canvas);
    this.#canvas = canvas;
    const popup = document.createElement('canvas');
    popup.style.position = 'absolute';
    popup.style.display = 'none';
    popup.style.pointerEvents = 'none';
    this.appendChild(popup);
    this.#popup = popup;
    if (getComputedStyle(this).position === 'static') this.style.position = 'relative';
    if (!this.hasAttribute('tabindex')) this.tabIndex = -1;
    // The desktop taking the element out of full screen (Escape, its tab
    // going to the background) takes the page out too.
    this.addEventListener('fullscreenchange', () => {
      if (this.matches(':fullscreen')) {
        this.focus({ preventScroll: true });
        return;
      }
      this.fitTo(null);
      if (this.#pageFullscreen) this.#exitPageFullscreen();
    });
    this.style.overflow = 'hidden';
    this.style.outline = 'none';
    this.#listenToInput();
  }

  async #create(): Promise<void> {
    const bridge = window.dinos?.offscreenPages;
    if (!bridge) return;
    listen(bridge);
    this.#creating = true;
    const rect = this.getBoundingClientRect();
    const id = await bridge
      .create({
        partition: this.getAttribute('partition') ?? '',
        src: this.getAttribute('src') ?? 'about:blank',
        webpreferences: this.getAttribute('webpreferences') ?? undefined,
        allowPopups: this.hasAttribute('allowpopups'),
        width: rect.width || 800,
        height: rect.height || 600,
        pixelRatio: window.devicePixelRatio || 1,
      })
      .catch(() => null);
    this.#creating = false;
    if (id === null) return;
    if (!this.isConnected) {
      bridge.destroy(id);
      return;
    }
    this.#id = id;
    byId.set(id, this);
    // How main finds it, to put it in full screen.
    this.dataset.pageId = String(id);
    if (this.#canvas && this.#popup) bridge.attachCanvas(id, this.#canvas, this.#popup);
    if (this.#zoom !== 1) void bridge.call(id, 'setZoomFactor', [this.#zoom]).catch(() => {});
    if (!this.#visible) bridge.setVisible(id, false);
    this.#resize = new ResizeObserver(() => this.#sendSize());
    this.#resize.observe(this);
    this.#sendSize();
    this.dispatchEvent(new Event('did-attach'));
  }

  #destroy(): void {
    this.#resize?.disconnect();
    this.#resize = null;
    if (this.#id === null) return;
    delete this.dataset.pageId;
    byId.delete(this.#id);
    window.dinos?.offscreenPages?.destroy(this.#id);
    this.#id = null;
  }

  #sendSize(): void {
    if (this.#id === null) return;
    const width = this.#fit?.width ?? this.clientWidth;
    const height = this.#fit?.height ?? this.clientHeight;
    if (width <= 0 || height <= 0) return;
    window.dinos?.offscreenPages?.resize(this.#id, width, height, window.devicePixelRatio || 1);
  }

  /** An event of the page's, from main: fired here as a <webview> fires it. */
  pageEvent(event: PageEvent): void {
    if (event.state) this.#state = event.state;
    if (event.type === 'destroyed') {
      byId.delete(event.id);
      if (this.#id === event.id) this.#id = null;
      return;
    }
    if (event.type === 'cursor-changed') {
      const type = String(event.detail.cursorType ?? 'default');
      const css = CURSORS[type] ?? type;
      this.style.cursor = CSS_CURSORS.has(css) ? css : 'default';
      return;
    }
    if (event.type === 'popup-anchor') {
      this.#placePopup(event.detail);
      return;
    }
    if (event.type === 'popup-closed') {
      if (this.#popup) this.#popup.style.display = 'none';
      return;
    }
    if (event.type === 'did-attach') return;
    if (event.type === 'enter-html-full-screen') this.#pageFullscreen = true;
    if (event.type === 'leave-html-full-screen') {
      this.#pageFullscreen = false;
      if (document.fullscreenElement === this) void document.exitFullscreen().catch(() => {});
    }
    const dom = new Event(event.type);
    Object.assign(dom, event.detail);
    this.dispatchEvent(dom);
  }

  /**
   * Put the page's pop-up where Chromium does, which is where it takes
   * clicks: under the element it's for, from its left edge, or over the
   * element where there's no room under it; kept in the page.
   */
  #placePopup(anchor: Record<string, unknown>): void {
    const popup = this.#popup;
    if (!popup) return;
    const ratio = window.devicePixelRatio || 1;
    const width = popup.width / ratio;
    const height = popup.height / ratio;
    const x = Number(anchor.x) || 0;
    const y = Number(anchor.y) || 0;
    const below = y + (Number(anchor.height) || 0);
    const top = below + height > this.clientHeight && y - height >= 0 ? y - height : below;
    const left = Math.max(0, Math.min(x, this.clientWidth - width));
    popup.style.left = left + 'px';
    popup.style.top = top + 'px';
    popup.style.width = width + 'px';
    popup.style.height = height + 'px';
    popup.style.display = width > 0 && height > 0 ? 'block' : 'none';
  }

  /** The desktop wouldn't put the element in full screen: the page leaves it. */
  pageFullscreenRefused(): void {
    if (this.#pageFullscreen) this.#exitPageFullscreen();
  }

  #exitPageFullscreen(): void {
    if (this.#id === null) return;
    void window.dinos?.offscreenPages
      ?.call(this.#id, 'executeJavaScript', ['document.fullscreenElement && document.exitFullscreen().catch(() => {}); void 0', false])
      .catch(() => {});
  }

  /**
   * Lay the page out at a monitor's size while the element is full screen
   * over all of them (PageFullscreenHost.tsx, which moves and clips the
   * element onto its monitor), or at the element's own again (null).
   */
  fitTo(size: { width: number; height: number } | null): void {
    if (size?.width === this.#fit?.width && size?.height === this.#fit?.height) return;
    this.#fit = size;
    if (this.#canvas) {
      this.#canvas.style.width = size ? size.width + 'px' : '100%';
      this.#canvas.style.height = size ? size.height + 'px' : '100%';
    }
    this.toggleAttribute('data-fitted', size !== null);
    this.#sendSize();
  }

  // --- The user's input: the element's DOM events, sent on. ---

  #send(input: PageInput): void {
    if (this.#id !== null) window.dinos?.offscreenPages?.input(this.#id, input);
  }

  /** A pointer event's place on the page, in the element's CSS pixels, through any transform on it. */
  #at(e: MouseEvent): { x: number; y: number } {
    const rect = this.getBoundingClientRect();
    const scaleX = rect.width > 0 ? this.clientWidth / rect.width : 1;
    const scaleY = rect.height > 0 ? this.clientHeight / rect.height : 1;
    return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
  }

  #listenToInput(): void {
    // A press holds the pointer until it's let go, so a selection or a
    // scrollbar dragged past the page's edge goes on, and ends, in the page.
    this.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') this.setPointerCapture(e.pointerId);
    });
    this.addEventListener('mousedown', (e) => {
      // A press gives the page the keyboard, as it would a field: the
      // desktop's focus, which is the only focus there is.
      if (document.activeElement !== this) this.focus({ preventScroll: true });
      this.#send({ type: 'mouseDown', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
      e.preventDefault();
    });
    this.addEventListener('mouseup', (e) => {
      this.#send({ type: 'mouseUp', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
    });
    this.addEventListener('mousemove', (e) => this.#send({ type: 'mouseMove', ...this.#at(e), buttons: e.buttons, modifiers: modifiersOf(e) }));
    this.addEventListener('mouseleave', () => this.#send({ type: 'mouseLeave' }));
    // The page's own right-click menu comes from its right press (main draws it).
    this.addEventListener('contextmenu', (e) => e.preventDefault());
    this.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.clientHeight : 1;
      this.#send({ type: 'mouseWheel', ...this.#at(e), deltaX: e.deltaX * unit, deltaY: e.deltaY * unit, modifiers: modifiersOf(e) });
    }, { passive: false });
    const key = (type: 'keyDown' | 'keyUp', e: KeyboardEvent) => {
      if (e.isComposing || e.key === 'Dead' || e.key === 'Process') return;
      // The page's, not the desktop's: Tab moves focus in the page, keys
      // don't scroll the window it's in.
      e.preventDefault();
      const text = type === 'keyDown' ? typedText(e) : null;
      this.#send({
        type,
        key: e.key,
        code: e.code,
        keyCode: e.keyCode,
        ...(text !== null ? { text } : {}),
        location: e.location,
        repeat: e.repeat,
        modifiers: modifiersOf(e),
      });
    };
    this.addEventListener('keydown', (e) => key('keyDown', e));
    this.addEventListener('keyup', (e) => key('keyUp', e));
    this.addEventListener('focus', () => {
      if (this.#id !== null) void window.dinos?.offscreenPages?.call(this.#id, 'focus', []).catch(() => {});
    });
    this.addEventListener('blur', () => {
      if (this.#id !== null) void window.dinos?.offscreenPages?.call(this.#id, 'blur', []).catch(() => {});
    });
  }

  // --- A <webview>'s methods, as guest.ts uses them. ---

  #call(method: string, args: unknown[] = []): Promise<unknown> {
    const bridge = window.dinos?.offscreenPages;
    if (this.#id === null || !bridge) return Promise.reject(new Error('The page is not attached'));
    return bridge.call(this.#id, method, args);
  }

  getWebContentsId(): number {
    if (this.#id === null) throw new Error('The page is not attached');
    return this.#id;
  }

  loadURL(url: string, options?: unknown): Promise<void> {
    if (this.#id === null) {
      // Before it's made, it starts there.
      this.setAttribute('src', url);
      return Promise.resolve();
    }
    return this.#call('loadURL', options ? [url, options] : [url]).then(() => {});
  }

  reload(): void {
    void this.#call('reload').catch(() => {});
  }

  reloadIgnoringCache(): void {
    void this.#call('reloadIgnoringCache').catch(() => {});
  }

  goBack(): void {
    void this.#call('goBack').catch(() => {});
  }

  goForward(): void {
    void this.#call('goForward').catch(() => {});
  }

  canGoBack(): boolean {
    return this.#state.canGoBack;
  }

  canGoForward(): boolean {
    return this.#state.canGoForward;
  }

  getURL(): string {
    return this.#state.url;
  }

  setZoomFactor(factor: number): void {
    this.#zoom = factor;
    if (this.#id !== null) void this.#call('setZoomFactor', [factor]).catch(() => {});
  }

  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown> {
    return this.#call('executeJavaScript', [code, userGesture === true]);
  }

  insertCSS(css: string): Promise<string> {
    return this.#call('insertCSS', [css]).then((key) => (typeof key === 'string' ? key : ''));
  }

  /** Whether the page is showing (not a background tab, not in a minimized window). */
  setVisible(visible: boolean): void {
    this.#visible = visible;
    if (this.#id !== null) window.dinos?.offscreenPages?.setVisible(this.#id, visible);
  }
}

/** Define <din-page>, once. */
export function defineOffscreenPage(): void {
  if (customElements.get(OFFSCREEN_TAG)) return;
  customElements.define(OFFSCREEN_TAG, DinPageElement);
  // Fitted onto one of several monitors, the rest of them show the desktop.
  const style = document.createElement('style');
  style.textContent = `${OFFSCREEN_TAG}[data-fitted]::backdrop { background: transparent; }`;
  document.head.append(style);
}

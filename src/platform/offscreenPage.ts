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
 * out. Unlike one, moving it within the document keeps the page.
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

/** One of the user's input events, as Electron's sendInputEvent takes it, in the element's CSS pixels. */
export interface PageInput {
  type: 'mouseDown' | 'mouseUp' | 'mouseMove' | 'mouseEnter' | 'mouseLeave' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'char';
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  canScroll?: boolean;
  keyCode?: string;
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
  attachCanvas(id: number, canvas: HTMLCanvasElement): void;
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

/** Electron's names for the keys whose DOM names it doesn't take. */
const KEY_NAMES: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Meta: 'Super',
  OS: 'Super',
};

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
  if (e instanceof KeyboardEvent && e.repeat) mods.push('isautorepeat');
  if (e instanceof MouseEvent) {
    if (e.buttons & 1) mods.push('leftbuttondown');
    if (e.buttons & 2) mods.push('rightbuttondown');
    if (e.buttons & 4) mods.push('middlebuttondown');
  }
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
  #resize: ResizeObserver | null = null;
  #zoom = 1;
  #visible = true;

  connectedCallback(): void {
    if (!this.#canvas) this.#build();
    if (this.#id === null && !this.#creating) void this.#create();
  }

  disconnectedCallback(): void {
    // Moved within the document (taken out and put back in one task), the
    // page stays; taken out, it goes, as a <webview>'s does.
    queueMicrotask(() => {
      if (!this.isConnected) this.#destroy();
    });
  }

  #build(): void {
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    this.appendChild(canvas);
    this.#canvas = canvas;
    if (!this.hasAttribute('tabindex')) this.tabIndex = -1;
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
    if (this.#canvas) bridge.attachCanvas(id, this.#canvas);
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
    byId.delete(this.#id);
    window.dinos?.offscreenPages?.destroy(this.#id);
    this.#id = null;
  }

  #sendSize(): void {
    if (this.#id === null) return;
    const width = this.clientWidth;
    const height = this.clientHeight;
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
    if (event.type === 'did-attach') return;
    const dom = new Event(event.type);
    Object.assign(dom, event.detail);
    this.dispatchEvent(dom);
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
      this.#send({ type: 'mouseDown', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', clickCount: e.detail || 1, modifiers: modifiersOf(e) });
      e.preventDefault();
    });
    this.addEventListener('mouseup', (e) => {
      this.#send({ type: 'mouseUp', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', clickCount: e.detail || 1, modifiers: modifiersOf(e) });
    });
    this.addEventListener('mousemove', (e) => this.#send({ type: 'mouseMove', ...this.#at(e), modifiers: modifiersOf(e) }));
    this.addEventListener('mouseenter', (e) => this.#send({ type: 'mouseEnter', ...this.#at(e), modifiers: modifiersOf(e) }));
    this.addEventListener('mouseleave', (e) => this.#send({ type: 'mouseLeave', ...this.#at(e), modifiers: modifiersOf(e) }));
    // The page's own right-click menu comes from its right press (main draws it).
    this.addEventListener('contextmenu', (e) => e.preventDefault());
    this.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.clientHeight : 1;
      this.#send({
        type: 'mouseWheel',
        ...this.#at(e),
        deltaX: -e.deltaX * unit,
        deltaY: -e.deltaY * unit,
        canScroll: true,
        modifiers: modifiersOf(e),
      });
    }, { passive: false });
    this.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      const keyCode = KEY_NAMES[e.key] ?? e.key;
      if (!keyCode || keyCode === 'Unidentified' || keyCode === 'Dead') return;
      // The page's, not the desktop's: Tab moves focus in the page, keys
      // don't scroll the window it's in.
      e.preventDefault();
      const modifiers = modifiersOf(e);
      this.#send({ type: 'keyDown', keyCode, modifiers });
      const text = typedText(e);
      if (text !== null) this.#send({ type: 'char', keyCode: text, modifiers });
    });
    this.addEventListener('keyup', (e) => {
      const keyCode = KEY_NAMES[e.key] ?? e.key;
      if (!keyCode || keyCode === 'Unidentified' || keyCode === 'Dead') return;
      e.preventDefault();
      this.#send({ type: 'keyUp', keyCode, modifiers: modifiersOf(e) });
    });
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
  if (!customElements.get(OFFSCREEN_TAG)) customElements.define(OFFSCREEN_TAG, DinPageElement);
}

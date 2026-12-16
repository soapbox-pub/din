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
import { dropAnswerOf, setDragPoint, setTabDragLabel } from '@/lib/dinDrag';
import { type AxTree, PageMirror } from './pageMirror';
import { hidePageTooltip, setPageTooltip } from './pageTooltip';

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
/** A finger on the page, in the element's CSS pixels. */
export interface PageTouchPoint {
  id: number;
  x: number;
  y: number;
  radiusX?: number;
  radiusY?: number;
  force?: number;
}

export interface PageInput {
  type: 'mouseDown' | 'mouseUp' | 'mouseMove' | 'mouseLeave' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'imeComposition' | 'insertText'
    | 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel';
  /** The fingers still down (touchStart, touchMove); none for touchEnd and touchCancel. */
  points?: PageTouchPoint[];
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right' | 'back' | 'forward';
  /** Which buttons are down, as MouseEvent.buttons has them. */
  buttons?: number;
  clickCount?: number;
  /** While the pointer's locked (mouseMove): how far it moved, in CSS pixels. */
  locked?: boolean;
  movementX?: number;
  movementY?: number;
  /** Scrolled by, in CSS pixels, as WheelEvent's deltas (down and right are positive). */
  deltaX?: number;
  deltaY?: number;
  /**
   * The wheel's notches (a mouse's are whole, up and left positive, as
   * Chromium's ticks), or fractions of one for a touchpad's fine deltas.
   */
  wheelTicksX?: number;
  wheelTicksY?: number;
  /** A touchpad's (or another fine device's) deltas, which follow the fingers rather than step. */
  precise?: boolean;
  key?: string;
  code?: string;
  keyCode?: number;
  /** What the key types, if anything. */
  text?: string;
  location?: number;
  repeat?: boolean;
  modifiers?: string[];
  /** In an input method's composition (imeComposition), the selection. */
  selectionStart?: number;
  selectionEnd?: number;
}

/** Where the page is typing (electron/ime-preload.cjs): its caret in fractions of the page. */
interface TypingState {
  editable: boolean;
  password: boolean;
  caret: { x: number; y: number; height: number } | null;
}

/** Where a page's drag is, when it's over a page or an app: the point in its element's CSS pixels. */
export interface DragTarget {
  kind: 'page' | 'guest';
  /** The page's or the app's WebContents id. */
  id: number;
  x: number;
  y: number;
}

/** A drag a page started, which this element carries (see #dragTo). */
interface PageDrag {
  /** The page's data, for the desktop's own surfaces' drag events. */
  data: DataTransfer;
  /** The desktop's element it's over, which has had dragenter. */
  over: Element | null;
  /** Called off (Escape) while the button is still down: the mouse does nothing till it's let go. */
  ended: boolean;
  /** The picture of what's dragged that follows the pointer, and where the pointer holds it. */
  ghost: { el: HTMLCanvasElement; dx: number; dy: number } | null;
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
  /** A touch selection's handle dragged: that end of the selection goes to the text at a point. */
  selectionHandle(id: number, which: 'start' | 'end', x: number, y: number): void;
  /** Whether the element holds the pointer lock the page asked for, or has let it go. */
  pointerLock(id: number, locked: boolean): void;
  /** A drag from somewhere else over the page: moving over it (its types), leaving it, or dropped there (its data). */
  dropInto(
    id: number,
    type: 'over' | 'leave' | 'drop',
    x: number,
    y: number,
    items: { type: string; data: string }[],
    operations: number,
    modifiers: string[],
  ): void;
  /** A screen reader acting on the page's mirror: click a node, or focus it, in the page. */
  ax(id: number, dom: number, action: 'click' | 'focus'): void;
  /** Carry on a drag the page started: over a page or an app (target), or the desktop's own surfaces (null). */
  drag(id: number, type: 'over' | 'drop' | 'cancel', target: DragTarget | null, modifiers: string[], effect?: string): void;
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

/**
 * Electron's cursor names (cursor-changed) as CSS cursors, where they
 * differ: its `pointer` is the arrow (Chromium's name), its `hand` CSS's
 * `pointer`.
 */
const CURSORS: Record<string, string> = {
  pointer: 'default',
  hand: 'pointer',
  null: 'default',
  ibeam: 'text',
  nodrop: 'no-drop',
  'drag-drop-none': 'no-drop',
  'drag-drop-move': 'move',
  'drag-drop-copy': 'copy',
  'drag-drop-link': 'alias',
  'ns-no-resize': 'ns-resize',
  'ew-no-resize': 'ew-resize',
  'nesw-no-resize': 'nesw-resize',
  'nwse-no-resize': 'nwse-resize',
  'm-panning-vertical': 'ns-resize',
  'm-panning-horizontal': 'ew-resize',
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

/** A page's own cursor image, as main sends it: a PNG, and nothing else. */
const CURSOR_IMAGE = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

/** The CSS cursor for a page's (cursor-changed): its own image where it has one. */
function cursorOf(detail: Record<string, unknown>): string {
  const type = String(detail.cursorType ?? 'default');
  const image = detail.image;
  if (type === 'custom' && typeof image === 'string' && CURSOR_IMAGE.test(image)) {
    const scale = typeof detail.scale === 'number' && detail.scale > 0 ? detail.scale : 1;
    const x = Math.max(0, Math.round(Number(detail.hotspotX) / scale) || 0);
    const y = Math.max(0, Math.round(Number(detail.hotspotY) / scale) || 0);
    return `image-set(url("${image}") ${scale}x) ${x} ${y}, default`;
  }
  const css = CURSORS[type] ?? type;
  return CSS_CURSORS.has(css) ? css : 'default';
}

/** DOM's button numbers as the protocol's buttons: a mouse's side buttons are back and forward. */
const BUTTONS = ['left', 'middle', 'right', 'back', 'forward'] as const;

function modifiersOf(e: MouseEvent | KeyboardEvent | TouchEvent): string[] {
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

/** A pointer event's place in an element, in its CSS pixels, through any transform on it. */
function pointIn(el: HTMLElement, e: { clientX: number; clientY: number }): { x: number; y: number } {
  const rect = el.getBoundingClientRect();
  const scaleX = rect.width > 0 ? el.clientWidth / rect.width : 1;
  const scaleY = rect.height > 0 ? el.clientHeight / rect.height : 1;
  return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
}

/** What a drag allows (DataTransfer.effectAllowed), as the protocol's mask: copy 1, link 2, move 16. */
function operationsOf(data: DataTransfer | null): number {
  const allowed = data?.effectAllowed ?? 'all';
  if (allowed === 'none') return 0;
  if (allowed === 'all' || allowed === 'uninitialized') return 1 | 2 | 16;
  return (allowed.includes('opy') ? 1 : 0) | (allowed.includes('ink') ? 2 : 0) | (allowed.includes('ove') ? 16 : 0);
}

/** What a page's drag carries (its drag-started event): each type's data, and a link's title. */
interface DragItem {
  type: string;
  data: string;
  title?: string;
}

function dragItems(raw: unknown): DragItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: Partial<Record<keyof DragItem, unknown>>) =>
    typeof item?.type === 'string' && typeof item.data === 'string'
      ? [{ type: item.type, data: item.data, ...(typeof item.title === 'string' ? { title: item.title } : {}) }]
      : []);
}

/** What the label following a page's drag says: a link's title or address, or the text. */
function dragLabel(items: DragItem[]): string {
  const link = items.find((i) => i.type === 'text/uri-list');
  const url = link?.data.split(/\r?\n/).find((line) => line && !line.startsWith('#'))?.trim();
  const text = (link?.title || url || items.find((i) => i.type === 'text/plain')?.data || '').trim().replace(/\s+/g, ' ');
  if (!text) return 'Dragged item';
  return text.length > 60 ? text.slice(0, 59) + '…' : text;
}

/**
 * Whether a Ctrl key is down, as the desktop has heard it: a touchpad's
 * pinch comes as a wheel with ctrlKey set and no key down.
 */
let controlDown = false;
if (typeof window !== 'undefined') {
  const track = (e: KeyboardEvent) => {
    controlDown = e.getModifierState('Control') || (e.type === 'keydown' && e.key === 'Control');
  };
  window.addEventListener('keydown', track, { capture: true, passive: true });
  window.addEventListener('keyup', track, { capture: true, passive: true });
  window.addEventListener('blur', () => {
    controlDown = false;
  });
}

/** The picture of what's dragged is at most this big, in CSS pixels. */
const GHOST_MAX = 300;

/** A touch selection handle's size, in CSS pixels: a fingertip's. */
const HANDLE_SIZE = 22;

/** The elements that hear the desktop's pointerlockchange: each once. */
const lockWatched = new WeakSet<Element>();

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
  /**
   * Where an input method types (a Japanese one, a dead key's accent):
   * while the page's focus is on somewhere to type, the keyboard is here,
   * at the page's caret, so the input method can compose in it, and what it
   * composes goes to the page.
   */
  #ime: HTMLInputElement | null = null;
  #typing: TypingState = { editable: false, password: false, caret: null };
  /** The size the page is laid out at while full screen on one of several monitors, or null for the element's own. */
  #fit: { width: number; height: number } | null = null;
  /** The mouse buttons down, as of the last mouse event here. */
  #buttons = 0;
  /** The handles of a selection a finger made, at its ends. */
  #handles: { start: HTMLElement; end: HTMLElement } | null = null;
  /** The page holds the pointer lock (the element has it for the page). */
  #locked = false;
  /** Where the pointer last was over the page, in the viewport, for its tooltip. */
  #pointer = { x: 0, y: 0 };
  /** A drag out of the page, under way. */
  #drag: PageDrag | null = null;
  /** A finger's on the page (a drag it starts is carried like the mouse's). */
  #fingerDown = false;
  /** The page's accessibility tree, for a screen reader (pageMirror.ts). */
  #mirror: PageMirror | null = null;

  connectedCallback(): void {
    if (!this.#canvas) this.#build();
    if (this.#id === null && !this.#creating) void this.#create();
  }

  disconnectedCallback(): void {
    hidePageTooltip(this);
    this.#unlockPointer();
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
    // Its parts are its own: focus on the input method's field shows as this
    // element's (document.activeElement), as a <webview>'s guest's does.
    const root = this.attachShadow({ mode: 'open' });
    const canvas = document.createElement('canvas');
    canvas.style.display = 'block';
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.pointerEvents = 'none';
    root.appendChild(canvas);
    this.#canvas = canvas;
    const popup = document.createElement('canvas');
    popup.style.position = 'absolute';
    popup.style.display = 'none';
    popup.style.pointerEvents = 'none';
    root.appendChild(popup);
    this.#popup = popup;
    const ime = document.createElement('input');
    ime.type = 'text';
    ime.tabIndex = -1;
    ime.setAttribute('aria-hidden', 'true');
    ime.autocomplete = 'off';
    ime.spellcheck = false;
    Object.assign(ime.style, {
      position: 'absolute',
      left: '0px',
      top: '0px',
      width: '1px',
      height: '16px',
      padding: '0',
      border: '0',
      margin: '0',
      opacity: '0',
      color: 'transparent',
      caretColor: 'transparent',
      background: 'transparent',
      outline: 'none',
      pointerEvents: 'none',
      fontSize: '16px',
    });
    root.appendChild(ime);
    this.#ime = ime;
    this.#mirror = new PageMirror(this, root, {
      act: (dom, action) => {
        if (this.#id !== null) window.dinos?.offscreenPages?.ax(this.#id, dom, action);
      },
      // While the page's typing, the input method's field has the keyboard.
      mayFocus: () => !this.#typing.editable,
    });
    this.#listenToIme(ime);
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
      this.style.cursor = cursorOf(event.detail);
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
    if (event.type === 'ax-tree') {
      this.#mirror?.update(event.detail as unknown as AxTree);
      this.#syncIme();
      return;
    }
    if (event.type === 'pointer-lock') {
      if (event.detail.lock === true) void this.#lockPointer(event.detail.unadjusted === true);
      else this.#unlockPointer();
      return;
    }
    if (event.type === 'touch-selection') {
      this.#showHandles(event.detail);
      return;
    }
    if (event.type === 'tooltip') {
      setPageTooltip(this, String(event.detail.text ?? ''), this.#pointer);
      return;
    }
    if (event.type === 'drag-started') {
      this.#dragStarted(event.detail);
      return;
    }
    if (event.type === 'editable') {
      const d = event.detail as Partial<TypingState>;
      this.#typing = { editable: d.editable === true, password: d.password === true, caret: d.caret ?? null };
      this.#syncIme();
      return;
    }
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

  /** Put the keyboard where the page is typing: the input method's field while it's somewhere to type, else here. */
  #syncIme(): void {
    const ime = this.#ime;
    if (!ime) return;
    const ours = document.activeElement === this;
    const inField = ours && this.shadowRoot?.activeElement === ime;
    if (!this.#typing.editable) {
      if (inField) this.focus({ preventScroll: true });
      return;
    }
    const type = this.#typing.password ? 'password' : 'text';
    if (ime.type !== type) ime.type = type;
    // For a screen reader, it's the page's field it stands for.
    const field = this.#mirror?.active ? this.#mirror.focused : null;
    if (field) {
      ime.removeAttribute('aria-hidden');
      ime.setAttribute('aria-label', field.name);
      // What's in the page's field, which this one (empty, for the input
      // method's composing) can't show.
      if (field.value && !this.#typing.password) ime.setAttribute('aria-description', field.value);
      else ime.removeAttribute('aria-description');
    } else {
      ime.setAttribute('aria-hidden', 'true');
      ime.removeAttribute('aria-label');
      ime.removeAttribute('aria-description');
    }
    // At the caret, for the input method's window to open by it.
    const caret = this.#typing.caret;
    const left = caret ? caret.x * this.clientWidth : 0;
    const top = caret ? caret.y * this.clientHeight : 0;
    const height = caret ? Math.max(16, caret.height * this.clientHeight) : 16;
    ime.style.left = Math.max(0, Math.min(this.clientWidth - 1, left)) + 'px';
    ime.style.top = Math.max(0, Math.min(this.clientHeight - height, top)) + 'px';
    ime.style.height = height + 'px';
    if (ours && !inField) ime.focus({ preventScroll: true });
  }

  #listenToIme(ime: HTMLInputElement): void {
    const text = (data: string) => this.#send({ type: 'insertText', text: data });
    ime.addEventListener('compositionupdate', (e) => {
      const data = e.data ?? '';
      this.#send({ type: 'imeComposition', text: data, selectionStart: data.length, selectionEnd: data.length });
    });
    ime.addEventListener('compositionend', (e) => {
      const data = e.data ?? '';
      // Nothing composed (Escape): the composition goes away.
      if (data) text(data);
      else this.#send({ type: 'imeComposition', text: '', selectionStart: 0, selectionEnd: 0 });
      ime.value = '';
    });
    // Text an input method puts in without composing it first.
    ime.addEventListener('beforeinput', (e) => {
      if (e.isComposing || e.inputType === 'insertCompositionText') return;
      e.preventDefault();
      if ((e.inputType === 'insertText' || e.inputType === 'insertReplacementText') && e.data) text(e.data);
    });
  }

  // --- The user's input: the element's DOM events, sent on. ---

  #send(input: PageInput): void {
    if (this.#id !== null) window.dinos?.offscreenPages?.input(this.#id, input);
  }

  /** A pointer event's place on the page, in the element's CSS pixels, through any transform on it. */
  #at(e: { clientX: number; clientY: number }): { x: number; y: number } {
    return pointIn(this, e);
  }

  #listenToInput(): void {
    // A press holds the pointer until it's let go, so a selection or a
    // scrollbar dragged past the page's edge goes on, and ends, in the page.
    this.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') this.setPointerCapture(e.pointerId);
    });
    this.addEventListener('mousedown', (e) => {
      this.#buttons = e.buttons;
      // A press gives the page the keyboard, as it would a field: the
      // desktop's focus, which is the only focus there is.
      if (!this.contains(document.activeElement)) this.focus({ preventScroll: true });
      e.preventDefault();
      if (this.#drag) return;
      this.#send({ type: 'mouseDown', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
    });
    this.addEventListener('mouseup', (e) => {
      this.#buttons = e.buttons;
      // A drag out of the page ends where the button is let go (main lets
      // the page's button go).
      if (this.#drag) {
        if (!(e.buttons & 1)) this.#endDrag(this.#drag.ended ? null : e);
        return;
      }
      this.#send({ type: 'mouseUp', ...this.#at(e), button: BUTTONS[e.button] ?? 'left', buttons: e.buttons, clickCount: e.detail || 1, modifiers: modifiersOf(e) });
      // A mouse's side buttons go back and forward, as in Chrome, once the
      // page has had them.
      if (e.button === 3) this.goBack();
      else if (e.button === 4) this.goForward();
    });
    this.addEventListener('mousemove', (e) => {
      this.#buttons = e.buttons;
      // Locked, the pointer stays put and only its movement goes on.
      if (this.#locked) {
        this.#send({ type: 'mouseMove', locked: true, movementX: e.movementX, movementY: e.movementY, buttons: e.buttons, modifiers: modifiersOf(e) });
        return;
      }
      this.#pointer = { x: e.clientX, y: e.clientY };
      if (this.#drag) {
        if (!this.#drag.ended) this.#dragTo(e, 'over');
        return;
      }
      this.#send({ type: 'mouseMove', ...this.#at(e), buttons: e.buttons, modifiers: modifiersOf(e) });
    });
    this.#listenToDropsIn();
    // The pointer taken away mid-drag (the window went, another grab): the drag's off.
    // A finger's capture goes as it's lifted, before its touchend drops the drag there.
    this.addEventListener('lostpointercapture', (e) => {
      if (e.pointerType !== 'touch' && this.#drag) this.#endDrag(null);
    });
    // Fingers go to the page (main makes them its touches, scrolling, taps
    // and long presses: electron/offscreen-pages.mts). Taken from the
    // desktop: no scrolling of
    // what's around the page, and no mouse events made up from a tap, which
    // would click a second time.
    this.style.touchAction = 'none';
    const touch = (e: TouchEvent) => {
      e.preventDefault();
      // A drag a finger started (main hands it here, as a mouse's): carried
      // with the finger anywhere on the screen, dropped where it's lifted.
      if (this.#drag) {
        const finger = e.touches[0] ?? e.changedTouches[0];
        if (finger) this.#pointer = { x: finger.clientX, y: finger.clientY };
        const at = new MouseEvent('mousemove', { clientX: this.#pointer.x, clientY: this.#pointer.y });
        if (e.type === 'touchmove') {
          if (!this.#drag.ended) this.#dragTo(at, 'over');
        } else if ((e.type === 'touchend' || e.type === 'touchcancel') && e.touches.length === 0) {
          this.#fingerDown = false;
          this.#endDrag(e.type === 'touchend' && !this.#drag.ended ? at : null);
          this.#send({ type: e.type === 'touchend' ? 'touchEnd' : 'touchCancel', points: [], modifiers: modifiersOf(e) });
        }
        return;
      }
      this.#fingerDown = e.touches.length > 0;
      const finger = e.touches[0];
      if (finger) this.#pointer = { x: finger.clientX, y: finger.clientY };
      if (e.type === 'touchstart' && !this.contains(document.activeElement)) this.focus({ preventScroll: true });
      const points = [...e.touches].map((t): PageTouchPoint => ({
        id: t.identifier,
        ...this.#at(t),
        radiusX: t.radiusX,
        radiusY: t.radiusY,
        force: t.force,
      }));
      // A finger lifted with others still down is a move of those left.
      const type = e.type === 'touchcancel' ? 'touchCancel'
        : points.length === 0 ? 'touchEnd'
        : e.type === 'touchstart' ? 'touchStart' : 'touchMove';
      this.#send({ type, points, modifiers: modifiersOf(e) });
    };
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
      this.addEventListener(type, touch as EventListener, { passive: false });
    }
    this.addEventListener('mouseleave', () => {
      hidePageTooltip(this);
      this.#send({ type: 'mouseLeave' });
    });
    // A press, a key or the wheel puts a tooltip away, as in Chrome.
    for (const type of ['mousedown', 'keydown', 'wheel', 'touchstart']) {
      this.addEventListener(type, () => hidePageTooltip(this), { capture: true, passive: true });
    }
    // The page's own right-click menu comes from its right press (main draws it).
    this.addEventListener('contextmenu', (e) => e.preventDefault());
    this.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 40 : e.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.clientHeight : 1;
      // Chromium's own: a mouse's notch is 120 of these, a touchpad's
      // movement whatever fraction of that it comes to.
      const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
      // How many, from it; which way, from the deltas, as its sign isn't
      // the same for every event (a made-up one's is the deltas').
      const ticksX = -Math.sign(e.deltaX) * Math.abs(legacy.wheelDeltaX ?? 0) / 120;
      const ticksY = -Math.sign(e.deltaY) * Math.abs(legacy.wheelDeltaY ?? 0) / 120;
      const whole = Number.isInteger(ticksX) && Number.isInteger(ticksY) && (ticksX !== 0 || ticksY !== 0);
      // A touchpad's pinch comes as a Ctrl+wheel with no Ctrl key down
      // (a mouse's wheel, even a fine one, has the key): the page's, or a
      // smooth zoom (main).
      const pinch = e.ctrlKey && !controlDown && e.deltaMode === WheelEvent.DOM_DELTA_PIXEL;
      // Ctrl+wheel zooms the tab a step, which Chromium does only for a notch.
      const notched = !pinch && (e.ctrlKey || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || whole);
      this.#send({
        type: 'mouseWheel',
        ...this.#at(e),
        deltaX: e.deltaX * unit,
        deltaY: e.deltaY * unit,
        wheelTicksX: ticksX,
        wheelTicksY: ticksY,
        precise: !notched,
        ...(pinch ? { pinch: true } : {}),
        modifiers: modifiersOf(e),
      });
    }, { passive: false });
    const key = (type: 'keyDown' | 'keyUp', e: KeyboardEvent) => {
      // The input method's (in the field above): what it makes of them comes as text.
      if (e.isComposing || e.key === 'Dead' || e.key === 'Process' || e.keyCode === 229) return;
      // The page's, not the desktop's: Tab moves focus in the page, keys
      // don't scroll the window it's in.
      e.preventDefault();
      // Escape calls a drag off, as it does anywhere; keys don't reach the
      // page mid-drag, as they don't in Chromium.
      if (this.#drag) {
        if (type === 'keyDown' && e.key === 'Escape') this.#callOffDrag(e);
        return;
      }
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
    // The page has the keyboard while this or its input method's field
    // has it, and loses it only when it goes elsewhere.
    this.addEventListener('focusin', (e) => {
      if (this.contains(e.relatedTarget as Node | null)) return;
      if (this.#id !== null) void window.dinos?.offscreenPages?.call(this.#id, 'focus', []).catch(() => {});
      this.#syncIme();
    });
    this.addEventListener('focusout', (e) => {
      if (this.contains(e.relatedTarget as Node | null)) return;
      if (this.#id !== null) void window.dinos?.offscreenPages?.call(this.#id, 'blur', []).catch(() => {});
    });
  }

  // --- Touch selection handles. ---
  //
  // A word a long press selects (Chromium's own) has a handle at each end,
  // as Chrome on a touchscreen draws them; dragging one moves that end to
  // the text under it (main does: offscreen:selection-handle), and they
  // follow the selection till it's gone. Drawn here, over the page, as
  // Chromium draws them only in a window of the page's own.

  #showHandles(detail: Record<string, unknown>): void {
    type End = { x: number; y: number; height: number };
    const isEnd = (v: unknown): v is End =>
      !!v && typeof v === 'object' && ['x', 'y', 'height'].every((k) => Number.isFinite((v as Record<string, unknown>)[k]));
    if (detail.shown !== true || !isEnd(detail.start) || !isEnd(detail.end)) {
      this.#handles?.start.remove();
      this.#handles?.end.remove();
      this.#handles = null;
      return;
    }
    const handles = (this.#handles ??= { start: this.#makeHandle('start'), end: this.#makeHandle('end') });
    // A teardrop under the line, its point at the selection's end: the
    // start's leaning left, the end's right.
    const place = (el: HTMLElement, at: End) => {
      el.style.transform = `translate(${at.x - (el === handles.start ? HANDLE_SIZE : 0)}px, ${at.y}px)`;
    };
    place(handles.start, detail.start);
    place(handles.end, detail.end);
  }

  #makeHandle(which: 'start' | 'end'): HTMLElement {
    const el = document.createElement('div');
    el.setAttribute('aria-hidden', 'true');
    Object.assign(el.style, {
      position: 'absolute',
      left: '0px',
      top: '0px',
      width: `${HANDLE_SIZE}px`,
      height: `${HANDLE_SIZE}px`,
      background: 'var(--primary, #1a73e8)',
      borderRadius: which === 'start' ? '50% 0 50% 50%' : '0 50% 50% 50%',
      boxShadow: '0 1px 3px rgb(0 0 0 / 0.3)',
      touchAction: 'none',
      zIndex: '1',
    });
    // The finger's on the handle, not the page: its moves go to the handle,
    // and the selection's end follows the tip, just above the finger.
    const move = (e: PointerEvent) => {
      if (this.#id === null) return;
      const at = this.#at(e);
      const tipX = at.x + (which === 'start' ? HANDLE_SIZE / 2 : -HANDLE_SIZE / 2);
      window.dinos?.offscreenPages?.selectionHandle(this.#id, which, tipX, at.y - HANDLE_SIZE / 2 - 4);
    };
    el.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (el.hasPointerCapture(e.pointerId)) move(e);
    });
    for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'mousedown', 'mouseup']) {
      el.addEventListener(type, (e) => {
        e.stopPropagation();
        if (e.cancelable) e.preventDefault();
      }, { passive: false });
    }
    this.shadowRoot?.appendChild(el);
    return el;
  }

  // --- Pointer lock. ---
  //
  // The page asked for it (main's stand-in for the API, which offscreen
  // pages refuse): the element locks the real pointer, in the moment of the
  // user's click that asked, and says whether it could. The system taking it
  // away (Escape, another window) lets the page's go too.

  async #lockPointer(unadjusted: boolean): Promise<void> {
    const bridge = window.dinos?.offscreenPages;
    if (!bridge || this.#id === null) return;
    const id = this.#id;
    const lock = (options?: { unadjustedMovement: boolean }) =>
      Promise.resolve(this.requestPointerLock(options)).then(() => true, () => false);
    let ok = document.pointerLockElement === this || (unadjusted && (await lock({ unadjustedMovement: true }))) || (await lock());
    if (ok && document.pointerLockElement !== this) ok = false;
    this.#locked = ok;
    if (ok) {
      hidePageTooltip(this);
      if (!lockWatched.has(this)) {
        lockWatched.add(this);
        document.addEventListener('pointerlockchange', () => this.#lockChanged());
      }
    }
    bridge.pointerLock(id, ok);
  }

  #lockChanged(): void {
    if (!this.#locked || document.pointerLockElement === this) return;
    this.#locked = false;
    if (this.#id !== null) window.dinos?.offscreenPages?.pointerLock(this.#id, false);
  }

  #unlockPointer(): void {
    if (document.pointerLockElement === this) document.exitPointerLock();
    if (!this.#locked) return;
    this.#locked = false;
    if (this.#id !== null) window.dinos?.offscreenPages?.pointerLock(this.#id, false);
  }

  // --- A drag from somewhere else into the page. ---
  //
  // A drag the system carries (an app's text or link, the desktop's) comes
  // to this element, not the page, which is in no window: its events go on
  // to the page (main plays them in), with its types while it moves and its
  // data when it's dropped, which is when a drag's data can be read. Din's
  // own drags of files have a cover of their own over the page
  // (GuestSurface), and its private types aren't passed on.

  #listenToDropsIn(): void {
    const typesOf = (data: DataTransfer | null) =>
      [...(data?.types ?? [])].filter((type) => type !== 'Files' && !type.startsWith('application/x-din'));
    const send = (type: 'over' | 'leave' | 'drop', e: DragEvent, items: { type: string; data: string }[]) => {
      if (this.#id === null) return;
      const at = this.#at(e);
      window.dinos?.offscreenPages?.dropInto(this.#id, type, at.x, at.y, items, operationsOf(e.dataTransfer), modifiersOf(e));
    };
    const over = (e: DragEvent) => {
      if (!e.isTrusted || this.#drag) return;
      const types = typesOf(e.dataTransfer);
      if (types.length === 0) return;
      e.preventDefault();
      send('over', e, types.map((type) => ({ type, data: '' })));
    };
    this.addEventListener('dragenter', over);
    this.addEventListener('dragover', over);
    this.addEventListener('dragleave', (e) => {
      if (!e.isTrusted || this.#drag || this.contains(e.relatedTarget as Node | null)) return;
      send('leave', e, []);
    });
    this.addEventListener('drop', (e) => {
      if (!e.isTrusted || this.#drag) return;
      const types = typesOf(e.dataTransfer);
      if (types.length === 0) return;
      e.preventDefault();
      send('drop', e, types.map((type) => ({ type, data: e.dataTransfer?.getData(type) ?? '' })));
    });
  }

  // --- A drag out of the page. ---
  //
  // Chromium hands a drag the page starts to main (Input.setInterceptDrags)
  // rather than running it itself, as it would only inside the page; main
  // tells this element, which has the pointer (it was pressed here) and so
  // follows it anywhere on the screen. Over a page (this one, another tab)
  // or an app, main plays the drag into it; over the desktop's own surfaces
  // (the bookmarks bar), this plays it, as drag events carrying the page's
  // data. A label follows the pointer, as for a drag out of an app.

  #dragStarted(detail: Record<string, unknown>): void {
    const bridge = window.dinos?.offscreenPages;
    if (!bridge || this.#id === null) return;
    // Let go already (or a second one): off. A finger's counts as the button.
    if ((!(this.#buttons & 1) && !this.#fingerDown) || this.#drag) {
      if (!this.#drag) bridge.drag(this.#id, 'cancel', null, []);
      return;
    }
    const items = dragItems(detail.items);
    const data = new DataTransfer();
    for (const item of items) {
      try {
        data.setData(item.type, item.data);
      } catch {
        // A type a DataTransfer won't hold.
      }
    }
    const operations = Number(detail.operations) || 0;
    const copy = (operations & 1) !== 0;
    const link = (operations & 2) !== 0;
    const move = (operations & 16) !== 0;
    data.effectAllowed = copy && link && move ? 'all'
      : copy && move ? 'copyMove' : copy && link ? 'copyLink' : link && move ? 'linkMove'
      : copy ? 'copy' : link ? 'link' : move ? 'move' : 'none';
    const ghost = detail.link === true ? null : this.#ghostOf(detail.picture);
    this.#drag = { data, over: null, ended: false, ghost };
    // A picture of what's dragged follows the pointer, as in Chrome; a link
    // (or what has no picture) is a label.
    if (!ghost) setTabDragLabel(dragLabel(items));
  }

  /**
   * The page's picture of what's dragged, from its frame in the canvas, faded,
   * held where the pointer grabbed it: in the top layer, over everything.
   */
  #ghostOf(raw: unknown): { el: HTMLCanvasElement; dx: number; dy: number } | null {
    const rect = raw as { x?: number; y?: number; width?: number; height?: number } | null;
    const canvas = this.#canvas;
    if (!canvas || !rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || !rect.width || !rect.height) return null;
    const { x, y, width, height } = rect as { x: number; y: number; width: number; height: number };
    const ratio = canvas.width / ((this.#fit?.width ?? this.clientWidth) || 1);
    // At most a palm's size, as Chrome keeps it.
    const scale = Math.min(1, GHOST_MAX / width, GHOST_MAX / height);
    const el = document.createElement('canvas');
    el.width = Math.max(1, Math.round(width * scale * devicePixelRatio));
    el.height = Math.max(1, Math.round(height * scale * devicePixelRatio));
    const context = el.getContext('2d');
    if (!context) return null;
    context.drawImage(canvas, x * ratio, y * ratio, width * ratio, height * ratio, 0, 0, el.width, el.height);
    el.setAttribute('popover', 'manual');
    el.setAttribute('aria-hidden', 'true');
    Object.assign(el.style, {
      position: 'fixed',
      inset: 'auto',
      left: '0px',
      top: '0px',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      width: `${width * scale}px`,
      height: `${height * scale}px`,
      opacity: '0.6',
      pointerEvents: 'none',
    });
    document.body.append(el);
    el.showPopover();
    const at = this.#at({ clientX: this.#pointer.x, clientY: this.#pointer.y });
    const ghost = { el, dx: (at.x - x) * scale, dy: (at.y - y) * scale };
    this.#moveGhost(ghost, this.#pointer.x, this.#pointer.y);
    return ghost;
  }

  #moveGhost(ghost: { el: HTMLElement; dx: number; dy: number }, x: number, y: number): void {
    ghost.el.style.transform = `translate(${x - ghost.dx}px, ${y - ghost.dy}px)`;
  }

  /** The drag's at the pointer: carried on there, or dropped. */
  #dragTo(e: MouseEvent, type: 'over' | 'drop'): void {
    const bridge = window.dinos?.offscreenPages;
    if (!bridge || this.#id === null || !this.#drag) return;
    // What's under the pointer, not what has it (this element does).
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    let target: DragTarget | null = null;
    if (hit instanceof DinPageElement && hit.#id !== null) {
      target = { kind: 'page', id: hit.#id, ...hit.#at(e) };
    } else if (hit?.tagName === 'WEBVIEW' && hit instanceof HTMLElement) {
      try {
        const id = (hit as HTMLElement & { getWebContentsId(): number }).getWebContentsId();
        target = { kind: 'guest', id, ...pointIn(hit, e) };
      } catch {
        // Not attached yet: nothing there to take it.
      }
    }
    const effect = this.#dragOverDesktop(target ? null : hit, type, e);
    // Dropped on a native app: the page hears how it went once the app says.
    const answer = type === 'drop' && !target && this.#drag ? dropAnswerOf(this.#drag.data) : undefined;
    if (answer) {
      const id = this.#id;
      const modifiers = modifiersOf(e);
      void answer.then((action) => bridge.drag(id, 'drop', null, modifiers, action));
      setDragPoint(null);
      return;
    }
    bridge.drag(this.#id, type, target, modifiersOf(e), effect ?? undefined);
    setDragPoint(type === 'over' ? { x: e.clientX, y: e.clientY } : null);
    if (this.#drag?.ghost) this.#moveGhost(this.#drag.ghost, e.clientX, e.clientY);
  }

  /**
   * Play the drag over the desktop's element under the pointer (null: none
   * of the desktop's, so it leaves any it was over), as Chromium would: it
   * enters and leaves elements, and is dropped where a dragover said it
   * would be taken. A drop taken says how (copy, move, link).
   */
  #dragOverDesktop(el: Element | null, type: 'over' | 'drop' | 'cancel', e: MouseEvent | KeyboardEvent): string | null {
    const drag = this.#drag;
    if (!drag) return null;
    const mouse = e instanceof MouseEvent ? e : null;
    const fire = (target: Element, kind: string, related: Element | null = null): boolean => {
      const event = new DragEvent(kind, {
        bubbles: true,
        cancelable: kind !== 'dragleave',
        composed: true,
        dataTransfer: drag.data,
        relatedTarget: related,
        clientX: mouse?.clientX ?? 0,
        clientY: mouse?.clientY ?? 0,
        screenX: mouse?.screenX ?? 0,
        screenY: mouse?.screenY ?? 0,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        metaKey: e.metaKey,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    if (drag.over !== el) {
      const was = drag.over;
      drag.over = el;
      if (was) fire(was, 'dragleave', el);
      if (el) fire(el, 'dragenter', was);
    }
    if (!el) return null;
    if (type === 'over') {
      fire(el, 'dragover');
      return null;
    }
    let effect: string | null = null;
    if (type === 'drop' && fire(el, 'dragover')) {
      if (fire(el, 'drop')) effect = drag.data.dropEffect === 'none' ? 'copy' : drag.data.dropEffect;
    } else {
      fire(el, 'dragleave');
    }
    drag.over = null;
    return effect;
  }

  /** Call the drag off where it is; the mouse does nothing more till its button's let go. */
  #callOffDrag(e: MouseEvent | KeyboardEvent): void {
    const drag = this.#drag;
    if (!drag || drag.ended) return;
    this.#dragOverDesktop(null, 'cancel', e);
    if (this.#id !== null) window.dinos?.offscreenPages?.drag(this.#id, 'cancel', null, []);
    drag.ended = true;
    this.#dragEnded(drag);
  }

  /**
   * The drag's over: the desktop hears it as a drag's source would say so
   * (dragend), so what it handed on (a native app's drag) ends too.
   */
  #dragEnded(drag: PageDrag): void {
    setTabDragLabel(null);
    setDragPoint(null);
    drag.ghost?.el.remove();
    drag.ghost = null;
    this.dispatchEvent(new DragEvent('dragend', { bubbles: true, composed: true, dataTransfer: drag.data }));
  }

  /** The button's let go (e, where it's dropped), or the drag's off (null). */
  #endDrag(e: MouseEvent | null): void {
    const drag = this.#drag;
    if (!drag) return;
    if (!drag.ended) {
      if (e) {
        this.#dragTo(e, 'drop');
        this.#dragEnded(drag);
      } else {
        this.#callOffDrag(new MouseEvent('mouseup'));
      }
    }
    this.#drag = null;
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
    if (!visible) {
      hidePageTooltip(this);
      this.#unlockPointer();
    }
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

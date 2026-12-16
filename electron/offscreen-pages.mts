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

import { app, BrowserWindow, ipcMain, session, sharedTexture } from 'electron';
import { makingOffscreenGuest } from './guest-kind.mts';
import { holdDebugger, releaseDebugger } from './guest-debugger.mts';
import { PageFrames } from './page-frames.mts';
import { dismissMenuOf } from './menus.mts';

/** Our hold on a page's DevTools connection (guest-debugger.mts), for the user's input. */
const INPUT_HOLDER = 'offscreen-input';
/** Our hold on an app's DevTools connection while a page's drag is played into it. */
const DRAG_HOLDER = 'offscreen-drag';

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
  /** A pop-up of the page's own is open (a <select>'s list, a picker). */
  popupOpen: boolean;
  /** Look again, soon, whether it's still open (after a click or a key, which may have closed it). */
  popupCheck: (() => void) | null;
  /** The finger being followed, in the page's CSS pixels, while one is down. */
  touch: {
    id: number;
    start: { x: number; y: number };
    last: { x: number; y: number };
    at: number;
    moved: boolean;
    /** Two fingers down: see PagePinch. */
    pinch: PagePinch | null;
    /** Held, then moved: asking whether what's under it drags, dragging it (the desktop carries it), or not. */
    drag?: 'asking' | 'dragging' | 'no';
    /** The frame it came down in (a session; undefined is the page's own), and where that frame is in the page. */
    frame: { session?: string; dx: number; dy: number };
  } | null;
  /** A touchpad's pinch under way: see PadPinch. */
  padPinch: PadPinch | null;
  /** The latest of the typing frame's reports, so a frame's (placed on its way) doesn't outlast a newer one. */
  typingReport: number;
  /** The frame whose focus is on somewhere to type (ime-preload.cjs), as `${processId}:${routingId}`, or null. */
  typingFrame: string | null;
  /** The frame whose tooltip is showing (ime-preload.cjs), as processId:routingId, or null. */
  tooltipFrame: string | null;
  /** The user's mouse button is down in the page (a drag that starts now is theirs). */
  mouseHeld: boolean;
  /** A drag out of the page, under way: see offscreen:drag. */
  drag: PageDrag | null;
  /** A drag from somewhere else (an app, the desktop) is over the page: see offscreen:drop-into. */
  dropping: boolean;
  /** Its frames in other processes (cross-site iframes), and where they are, for routing the pointer (page-frames.mts). */
  frames: PageFrames;
  /** The pointer's events, in order: each may wait on the frames being measured. */
  pointerQueue: Promise<unknown>;
  /** The frame the pointer's over (a session; undefined is the page's own), or null for none. */
  hover: { session?: string } | null;
  /** The frame a button went down in, which has the pointer till it's let go, or null. */
  capture: { session?: string } | null;
  /** Where the button last went down, in that frame's CSS pixels: where a drag begins. */
  pressedPoint: { session?: string; x: number; y: number } | null;
  /** The frame a drag from elsewhere is over (offscreen:drop-into), or null. */
  dropFrame: { session?: string } | null;
  /** The frame that asked for (or holds) the pointer lock: its session and context, to answer it. */
  lockFrame: { session?: string; contextId: number } | null;
  /** A selection a finger made, whose handles the element shows: its frame, and the timer following it. */
  touchSelection: { frame: { session?: string; dx: number; dy: number }; timer: NodeJS.Timeout } | null;
  /** When the user last pressed a button in the page: a pointer lock asked for long after isn't theirs. */
  pressedAt: number;
  /** The locked pointer's movement not yet handed to the page, and whether a hand-over is on its way. */
  lockMoves: { x: number; y: number; buttons: number; sending: boolean };
  /** Its accessibility tree being sent to its element, while a screen reader runs: see axStart. */
  ax: PageAx | null;
  /** The DevTools sessions of its frames in other processes (a cross-site iframe's), by session id. */
  frameSessions: Set<string>;
}

/** A page's accessibility tree on its way to its element. */
interface PageAx {
  /** Waiting out the interval since the tree was last sent. */
  timer: NodeJS.Timeout | null;
  /** The tree changed meanwhile: it goes again when the interval's up. */
  pending: boolean;
  /** Being gathered from the page's frames. */
  fetching: boolean;
  /**
   * Each node's number for the element, by frame and node (a frame's node
   * ids are its own, and repeat in the next), kept from one tree to the next.
   */
  ids: Map<string, number>;
  /** The DOM nodes in the tree last sent, by their number: what the desktop may act on, and in which frame's session. */
  doms: Map<number, { session?: string; backend: number }>;
  /** The next number to give. */
  next: number;
}

/** A node of a page's accessibility tree, as the element mirrors it (offscreenPage.ts). */
interface AxNode {
  id: number;
  /** Chromium's role: an ARIA one (`link`), or its own (`StaticText`, `RootWebArea`). */
  role: string;
  name: string;
  value?: string;
  description?: string;
  /** Its states and the like (focused, checked, level, url), as the protocol names them. */
  props: Record<string, string | number | boolean>;
  children: number[];
  /** Its DOM node, to act on. */
  dom?: number;
  /** Where it is, in the element's CSS pixels (the focused node's alone). */
  box?: { x: number; y: number; width: number; height: number };
}

/** The protocol's node properties the element mirrors. */
const AX_PROPS = new Set([
  'focusable', 'focused', 'disabled', 'checked', 'expanded', 'selected', 'pressed', 'level', 'required', 'invalid',
  'readonly', 'multiline', 'url', 'valuemin', 'valuemax', 'valuetext', 'hasPopup', 'modal', 'autocomplete', 'orientation',
  'busy', 'live', 'atomic', 'relevant', 'multiselectable', 'setsize', 'posinset',
]);
/** More than this many nodes and the rest of a page isn't mirrored. */
const AX_MAX_NODES = 30_000;
/** Din's own world in a page, for seeing how a drop went and telling the page it came from. */
const DRAG_WORLD_ID = 1_341;
const DROP_EFFECTS = new Set(['copy', 'move', 'link']);

/**
 * Before a drop on a page or an app: see whether it's taken (its drop
 * event cancelled, or it lands where text goes, whose own default takes
 * it), and with what effect. Read once the event is over (READ_PAGE_DROP).
 */
const WATCH_PAGE_DROP = `(() => {
  const state = { effect: 'none' };
  const onDrop = (e) => setTimeout(() => {
    const t = e.target;
    const field = t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !t.disabled && !t.readOnly) ||
      (t instanceof HTMLElement && t.isContentEditable);
    if (!e.defaultPrevented && !field) return;
    const effect = e.dataTransfer && e.dataTransfer.dropEffect;
    state.effect = effect === 'copy' || effect === 'move' || effect === 'link' ? effect : 'copy';
  }, 0);
  state.stop = () => window.removeEventListener('drop', onDrop, { capture: true });
  window.addEventListener('drop', onDrop, { capture: true, once: true });
  window.dinPageDrop = state;
})(); void 0`;

const READ_PAGE_DROP = `new Promise((resolve) => setTimeout(() => {
  const state = window.dinPageDrop;
  window.dinPageDrop = undefined;
  state?.stop();
  resolve(state ? state.effect : 'none');
}, 50))`;

/**
 * Before the page a drag came from hears it ended somewhere else: its
 * dragend says how it went there (EFFECT), as it would after a drop the
 * system carried. The protocol can only end it with none.
 */
const TELL_DRAG_END = `(() => {
  const onEnd = (e) => {
    try { if (e.dataTransfer) e.dataTransfer.dropEffect = EFFECT; } catch {}
  };
  window.addEventListener('dragend', onEnd, { capture: true, once: true });
  setTimeout(() => window.removeEventListener('dragend', onEnd, { capture: true }), 2000);
})(); void 0`;

/** The binding a page's pointer-lock shim asks Din through (Runtime.addBinding), hidden once the shim has it. */
const POINTER_LOCK_BINDING = 'dinPointerLock';

/**
 * Pointer lock, for a page Din draws itself: Electron's offscreen pages
 * refuse it (their view never has focus, and won't lock: checked on
 * Electron 45), so the page's API is stood in for, in every frame, before
 * its own scripts run. A request (with the user's gesture) goes to Din,
 * whose element locks the real pointer and answers (window[Symbol.for(
 * 'din.pointerLock')]); while it's locked, the mouse's movement is
 * handed to it (its .move), which moves the locked element, as Chrome does,
 * where the pointer was: Chromium works movement out from the pointer's
 * place unless it holds the lock itself, and drops moves outside the page.
 */
const POINTER_LOCK_SHIM = `(() => {
  const key = Symbol.for('din.pointerLock');
  if (window[key]) return;
  const binding = window.${POINTER_LOCK_BINDING};
  if (typeof binding !== 'function') return;
  try { delete window.${POINTER_LOCK_BINDING}; } catch {}
  let locked = null;
  let pending = null;
  // Where the pointer was, which stays put while it's locked.
  let at = { clientX: 0, clientY: 0, screenX: 0, screenY: 0 };
  window.addEventListener('mousemove', (e) => {
    if (!locked && e.isTrusted) at = { clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY };
  }, { capture: true, passive: true });
  const fire = (doc, type) => doc.dispatchEvent(new Event(type, { bubbles: true }));
  const fail = (doc, reject, name, message) => {
    setTimeout(() => fire(doc, 'pointerlockerror'));
    reject(new DOMException(message, name));
  };
  const answer = (ok) => {
    if (pending) {
      const request = pending;
      pending = null;
      const doc = request.el.ownerDocument;
      if (ok && request.el.isConnected) {
        locked = request.el;
        fire(doc, 'pointerlockchange');
        request.resolve();
      } else {
        if (ok) binding(JSON.stringify({ lock: false }));
        fail(doc, request.reject, 'NotSupportedError', 'The pointer could not be locked.');
      }
      return;
    }
    if (!ok && locked) {
      const doc = locked.ownerDocument;
      locked = null;
      fire(doc, 'pointerlockchange');
    }
  };
  // The locked pointer moved: the locked element hears it, as in Chrome.
  answer.move = (movementX, movementY, buttons) => {
    if (!locked || !locked.isConnected) return;
    const init = { bubbles: true, cancelable: true, composed: true, view: window, ...at, movementX, movementY, buttons, button: -1 };
    locked.dispatchEvent(new PointerEvent('pointermove', { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
    locked.dispatchEvent(new MouseEvent('mousemove', { ...init, button: 0 }));
  };
  Object.defineProperty(window, key, { value: answer });
  Element.prototype.requestPointerLock = function (options) {
    const el = this;
    const doc = el.ownerDocument;
    return new Promise((resolve, reject) => {
      if (!el.isConnected) return fail(doc, reject, 'WrongDocumentError', 'The element is not in a document.');
      if (locked === el) return resolve();
      if (!locked && !(navigator.userActivation && navigator.userActivation.isActive)) {
        return fail(doc, reject, 'NotAllowedError', 'Pointer lock needs a user gesture.');
      }
      if (locked) {
        locked = el;
        fire(doc, 'pointerlockchange');
        return resolve();
      }
      if (pending) fail(pending.el.ownerDocument, pending.reject, 'AbortError', 'Another request came first.');
      pending = { el, resolve, reject };
      binding(JSON.stringify({ lock: true, unadjusted: !!(options && options.unadjustedMovement) }));
    });
  };
  Document.prototype.exitPointerLock = function () {
    if (!locked) return;
    const doc = locked.ownerDocument;
    locked = null;
    binding(JSON.stringify({ lock: false }));
    fire(doc, 'pointerlockchange');
  };
  const get = function () {
    if (!locked || !locked.isConnected) return null;
    for (let node = locked; ; ) {
      const root = node.getRootNode();
      if (root === this) return node;
      if (!(root instanceof ShadowRoot)) return null;
      node = root.host;
    }
  };
  Object.defineProperty(Document.prototype, 'pointerLockElement', { configurable: true, enumerable: true, get });
  Object.defineProperty(ShadowRoot.prototype, 'pointerLockElement', { configurable: true, enumerable: true, get });
})(); void 0`;

/** How long after the user's press a page may ask to lock the pointer. */
const POINTER_LOCK_GESTURE_MS = 5_000;

/** How soon a page's tree is sent again while it changes, at most. */
const AX_INTERVAL = 300;
/** How long after the user's input its tree is sent, for the page to have handled it. */
const AX_SOON = 120;

/**
 * A page's accessibility tree (Accessibility.getFullAXTree's nodes) as
 * the element mirrors it: what's ignored gives way to its children, and a
 * text's own runs (InlineTextBox) go, as its text is the text node's.
 */
/** Page.getFrameTree's tree. */
interface FrameTree {
  frame?: { id?: string };
  childFrames?: FrameTree[];
}

function axTree(
  raw: unknown[],
  budget: number,
  /** A node's number for the element, from its id in this frame. */
  idOf: (nodeId: string) => number,
  /** A DOM node's number for the element, from its backend id. */
  domOf: (backend: number) => number,
): { root: number | null; nodes: AxNode[] } {
  type Raw = {
    nodeId?: string;
    ignored?: boolean;
    role?: { value?: unknown };
    name?: { value?: unknown };
    value?: { value?: unknown };
    description?: { value?: unknown };
    properties?: { name?: unknown; value?: { value?: unknown } }[];
    childIds?: string[];
    backendDOMNodeId?: number;
  };
  const byId = new Map<string, Raw>();
  for (const node of raw as Raw[]) if (typeof node?.nodeId === 'string') byId.set(node.nodeId, node);
  const nodes: AxNode[] = [];
  // A node's children as they're mirrored, with what's ignored flattened away.
  const kept = (ids: string[] | undefined, depth: number): number[] =>
    (ids ?? []).flatMap((id) => {
      const node = byId.get(id);
      if (!node || nodes.length >= budget || depth > 200) return [];
      if (node.role?.value === 'InlineTextBox') return [];
      if (node.ignored) return kept(node.childIds, depth + 1);
      const out = add(node, depth);
      return out === null ? [] : [out];
    });
  const text = (value: unknown) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');
  const add = (node: Raw, depth: number): number | null => {
    if (typeof node.nodeId !== 'string') return null;
    const id = idOf(node.nodeId);
    const props: AxNode['props'] = {};
    for (const p of node.properties ?? []) {
      const v = p.value?.value;
      if (typeof p.name === 'string' && AX_PROPS.has(p.name) && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) props[p.name] = v;
    }
    const out: AxNode = { id, role: text(node.role?.value) || 'generic', name: text(node.name?.value), props, children: [] };
    const value = text(node.value?.value);
    if (value) out.value = value;
    const description = text(node.description?.value);
    if (description) out.description = description;
    if (typeof node.backendDOMNodeId === 'number') out.dom = domOf(node.backendDOMNodeId);
    nodes.push(out);
    out.children = kept(node.childIds, depth + 1);
    return id;
  };
  const first = (raw as Raw[]).find((node) => node && !node.ignored && node.role?.value === 'RootWebArea');
  const root = first ? add(first, 0) : null;
  return { root, nodes };
}

/**
 * A drag the page started, which the desktop carries: Chromium hands it
 * over (Input.dragIntercepted) rather than running it itself, and it's
 * played into whatever the pointer is over, this page, another, or an app.
 */
interface PageDrag {
  /** What's dragged, as the protocol has it (Input.DragData): played as it is into every target. */
  data: { items: unknown[]; dragOperationsMask: number };
  /** The pages and apps it's over or has been, by WebContents id: it leaves each as it goes. */
  entered: Map<number, Electron.WebContents>;
  /** Apps whose DevTools connection it holds, to let go once it's over. */
  held: Set<Electron.WebContents>;
  /** Commands go out in order, each after the last has been answered. */
  queue: Promise<unknown>;
  /** The frame of the source page it began in (a session; undefined is the page's own). */
  session?: string;
  /** For each page it's over, the frame of it it's in. */
  frameIn: Map<number, { in: { session?: string } | null }>;
}

const pages = new Map<number, Page>();

/**
 * Run in a page: the place of the element whose pop-up is open (a <select>,
 * or an input's picker), in the page's CSS pixels, or null when none is.
 */
const OPEN_POPUP_OWNER = `(() => {
  let open = null;
  try { open = document.querySelector('select:open, input:open'); } catch { return null; }
  if (!open) return null;
  const r = open.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
})()`;

/**
 * Run in a page: tell it whether it's hidden (HIDDEN is replaced), as a
 * background tab's is. An offscreen page is always visible to Chromium, and
 * nothing Electron has changes that (hiding or minimizing its window, the
 * internal message a <webview>'s guest takes, stopPainting: checked on
 * Electron 45), so its document says so itself, and fires visibilitychange
 * as Chromium would. Painting stops with it, and with that its animation frames.
 */
const SET_VISIBILITY = `(() => {
  const hidden = HIDDEN;
  const key = Symbol.for('din.visibility');
  const d = document;
  if (!d[key]) {
    Object.defineProperty(d, key, { value: { hidden: false } });
    Object.defineProperty(d, 'visibilityState', { configurable: true, get: () => (d[key].hidden ? 'hidden' : 'visible') });
    Object.defineProperty(d, 'hidden', { configurable: true, get: () => d[key].hidden });
  }
  if (d[key].hidden === hidden) return;
  d[key].hidden = hidden;
  d.dispatchEvent(new Event('visibilitychange'));
})(); void 0`;

/** Tell a page whether it shows, now (and each new document, while hidden). */
function tellVisibility(page: Page): void {
  if (page.contents.isDestroyed()) return;
  page.contents.executeJavaScript(SET_VISIBILITY.replace('HIDDEN', String(!page.visible))).catch(() => {});
}

/** How far a finger can wander, in the page's CSS pixels, and still tap (Chromium's touch slop). */
const TOUCH_SLOP = 15;
/** How far two fingers can zoom a page in, as Chrome on a touchscreen. */
const MAX_PINCH_SCALE = 5;
/** A finger lifted sooner than this without moving is a tap. */
const TAP_MS = 350;
/** A finger held this long on a link, a picture or what drags, then moved, drags it out (Chromium's long press). */
const LONG_PRESS_MS = 500;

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

/**
 * The user's input, as the desktop sends it from <din-page>'s DOM events:
 * in its CSS pixels, with the DOM's names for keys and buttons.
 */
interface PageInput {
  type: 'mouseDown' | 'mouseUp' | 'mouseMove' | 'mouseLeave' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'imeComposition' | 'insertText'
    | 'touchStart' | 'touchMove' | 'touchEnd' | 'touchCancel';
  /** The fingers still down, in the element's CSS pixels (touchStart, touchMove). */
  points?: { id?: number; x?: number; y?: number; radiusX?: number; radiusY?: number; force?: number }[];
  x?: number;
  y?: number;
  button?: 'left' | 'middle' | 'right' | 'back' | 'forward';
  buttons?: number;
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  /** Notches, Chromium's way (up and left positive); fractions of one for a touchpad. */
  wheelTicksX?: number;
  wheelTicksY?: number;
  /** A touchpad's fine deltas, which the page follows rather than animating a step. */
  precise?: boolean;
  /** A touchpad's pinch (mouseWheel): a Ctrl+wheel of fractions of a notch. */
  pinch?: boolean;
  key?: string;
  code?: string;
  keyCode?: number;
  text?: string;
  location?: number;
  repeat?: boolean;
  modifiers?: string[];
  /** While the pointer's locked (mouseMove): how far it moved, in the element's CSS pixels. */
  locked?: boolean;
  movementX?: number;
  movementY?: number;
  /** An input method's composition so far (imeComposition): the selection in it. */
  selectionStart?: number;
  selectionEnd?: number;
}

const INPUT_TYPES = new Set([
  'mouseDown', 'mouseUp', 'mouseMove', 'mouseLeave', 'mouseWheel', 'keyDown', 'keyUp', 'imeComposition', 'insertText',
  'touchStart', 'touchMove', 'touchEnd', 'touchCancel',
]);

/**
 * Two fingers on a page. Where the page leaves pinching to the browser
 * (its touch-action allows pinch-zoom), they zoom it as Chrome does, the
 * page's visual viewport scaled about the fingers and carried with them
 * (zoomViewport); where it handles two fingers itself (a map), they're the
 * page's own touches. Nothing of Chromium's own turns them into a pinch in
 * a page drawn offscreen, and the protocol's own pinch takes the whole of
 * Din down with an offscreen page (checked on Electron 45).
 */
interface PagePinch {
  /** Deciding (asking the page what it handles), pinching, or the page's own touches. */
  mode: 'deciding' | 'pinch' | 'touches';
  /** The fingers' spread and midpoint as the pinch began, and the visual viewport then. */
  spread: number;
  mid: { x: number; y: number };
  base: VisualViewport | null;
}

/** A page's visual viewport: its pinch-zoom's scale, and where it is in the document, in CSS pixels. */
interface VisualViewport {
  scale: number;
  left: number;
  top: number;
}

/** Run in a page: its visual viewport. */
const READ_VIEWPORT = '[visualViewport.scale, visualViewport.pageLeft, visualViewport.pageTop]';

/**
 * Run in a page: its visual viewport's corner put at a place in the
 * document (LEFT, TOP replaced), as a pinch moves it. No script can move
 * the visual viewport itself, but scrolling something into view does: a
 * marker there, a pixel's size, scrolled to the corner and taken away.
 */
const PLACE_VIEWPORT = `((left, top) => {
  const mark = document.createElement('div');
  mark.style.cssText = 'position:absolute;left:0;top:0;width:1px;height:1px;margin:0;pointer-events:none;visibility:hidden';
  document.documentElement.append(mark);
  const at = mark.getBoundingClientRect();
  mark.style.left = (left - (at.left + scrollX)) + 'px';
  mark.style.top = (top - (at.top + scrollY)) + 'px';
  mark.scrollIntoView({ block: 'start', inline: 'start', behavior: 'instant' });
  mark.remove();
})(LEFT, TOP)`;

/**
 * Where a pinch puts the visual viewport: at `scale`, the document's point
 * that was under `from` (in the viewport, at `base`) under `to`.
 */
function pinched(base: VisualViewport, from: { x: number; y: number }, to: { x: number; y: number }, scale: number): VisualViewport {
  const x = base.left + from.x / base.scale;
  const y = base.top + from.y / base.scale;
  return { scale, left: x - to.x / scale, top: y - to.y / scale };
}

/**
 * Run in a frame: where its selection begins and ends (each the bottom of
 * its line, and the line's height), in the frame's CSS pixels, or null
 * where there's none to show handles for. A field's selection has no
 * ranges to measure: a one-line field's ends are its text up to each,
 * measured in its font; a textarea's, a copy laid out as it is, in a
 * closed shadow root, measured and taken away at once.
 */
const SELECTION_BOUNDS = `(() => {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    const field = active;
    const from = field.selectionStart;
    const to = field.selectionEnd;
    if (from === null || to === null || from === to) return null;
    const style = getComputedStyle(field);
    const box = field.getBoundingClientRect();
    const px = (v) => parseFloat(v) || 0;
    const line = px(style.lineHeight) || px(style.fontSize) * 1.2;
    const left = box.left + px(style.borderLeftWidth) + px(style.paddingLeft) - field.scrollLeft;
    if (field instanceof HTMLInputElement) {
      const context = document.createElement('canvas').getContext('2d');
      context.font = style.font;
      const at = (i) => left + context.measureText(field.value.slice(0, i)).width;
      const bottom = box.top + box.height / 2 + line / 2;
      return { start: { x: at(from), y: bottom, height: line }, end: { x: at(to), y: bottom, height: line } };
    }
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'closed' });
    const copy = document.createElement('div');
    for (const name of ['boxSizing', 'width', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'tabSize', 'textIndent', 'textTransform', 'wordSpacing']) copy.style[name] = style[name];
    Object.assign(copy.style, { position: 'absolute', top: '0', left: '-99999px', visibility: 'hidden', whiteSpace: 'pre-wrap', overflowWrap: 'break-word', borderStyle: 'solid' });
    const marks = [from, to].map((i) => {
      const mark = document.createElement('span');
      mark.textContent = '\u200b';
      return [i, mark];
    });
    copy.append(field.value.slice(0, from), marks[0][1], field.value.slice(from, to), marks[1][1], field.value.slice(to));
    root.append(copy);
    document.documentElement.append(host);
    const place = (mark) => ({
      x: box.left + mark.offsetLeft - field.scrollLeft,
      y: box.top + mark.offsetTop - field.scrollTop + line,
      height: line,
    });
    const result = { start: place(marks[0][1]), end: place(marks[1][1]) };
    host.remove();
    return result;
  }
  const s = getSelection();
  if (!s || s.rangeCount === 0 || s.isCollapsed) return null;
  const rects = [...s.getRangeAt(0).getClientRects()].filter((r) => r.width > 0 || r.height > 0);
  if (rects.length === 0) return null;
  const a = rects[0];
  const b = rects[rects.length - 1];
  return { start: { x: a.left, y: a.bottom, height: a.height }, end: { x: b.right, y: b.bottom, height: b.height } };
})()`;

/**
 * Run in a frame: move one end of its selection (WHICH, start or end) to
 * the text at a point (X, Y), the other end staying, never crossing it.
 */
const MOVE_SELECTION_END = `(() => {
  const s = getSelection();
  const p = document.caretPositionFromPoint(X, Y);
  if (!p) return;
  // In a field: the position's its offset in the field's text.
  const field = p.offsetNode;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const from = field.selectionStart;
    const to = field.selectionEnd;
    if (from === null || to === null) return;
    if (WHICH === 'start' && p.offset < to) field.setSelectionRange(p.offset, to);
    if (WHICH === 'end' && p.offset > from) field.setSelectionRange(from, p.offset);
    return;
  }
  if (!s || s.rangeCount === 0) return;
  const r = s.getRangeAt(0);
  const at = document.createRange();
  at.setStart(p.offsetNode, p.offset);
  if (WHICH === 'start') {
    if (at.compareBoundaryPoints(Range.START_TO_END, r) >= 0) return;
    s.setBaseAndExtent(r.endContainer, r.endOffset, p.offsetNode, p.offset);
  } else {
    if (at.compareBoundaryPoints(Range.START_TO_START, r) <= 0) return;
    s.setBaseAndExtent(r.startContainer, r.startOffset, p.offsetNode, p.offset);
  }
})(); void 0`;

/**
 * Run in a frame as a drag begins: where what's dragged is (X, Y the
 * press), in the frame's CSS pixels, for the picture that follows the
 * pointer: the selection, or the image or draggable element under the
 * press. A link is a label, not a picture (kind), as Chrome draws one.
 */
const DRAG_SOURCE = `(() => {
  const x = X;
  const y = Y;
  const box = (r, kind) => ({ x: r.left, y: r.top, width: r.width, height: r.height, kind });
  const s = SELECTION && getSelection();
  if (s && !s.isCollapsed && s.rangeCount > 0) {
    const r = s.getRangeAt(0).getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return box(r, 'picture');
  }
  const el = document.elementFromPoint(x, y);
  const source = el && el.closest('[draggable="true"], img, a[href]');
  if (!source) return null;
  if (source.matches('a[href]') && !source.querySelector('img')) return { kind: 'link' };
  return box(source.getBoundingClientRect(), 'picture');
})()`;

/** How often a touch selection's handles follow it (its page scrolling, its words changing). */
const SELECTION_FOLLOW_MS = 120;

/**
 * A touchpad's pinch, which comes as Ctrl+wheels of fractions of a notch
 * (Chromium's: deltaY is -100 ln of the scale it's pinched by). As in
 * Chrome, the page has it first: the gesture's first wheel goes to what's
 * under the pointer (PAGE_TAKES_PINCH), and a page that takes it (a map
 * zooming itself) gets the rest as they come. Otherwise it zooms the page's
 * visual viewport smoothly about the pointer, as the touchscreen's pinch
 * does; a pause of PAD_PINCH_END_MS ends it. A wheel of the protocol's, or
 * sendInputEvent's, that the page doesn't take scrolls it (with no notches
 * to zoom by, checked on Electron 45), so the page is asked with an event
 * of its own.
 */
interface PadPinch {
  /** Asking the page, the page's own, or zooming. */
  mode: 'deciding' | 'page' | 'zoom';
  /** The frame under the pointer as it began, and where that is in the page. */
  frame: { session?: string; dx: number; dy: number };
  /** The point it's about, in the page's viewport. */
  anchor: { x: number; y: number };
  /** The visual viewport as it began, and ln of the scale since. */
  base: VisualViewport | null;
  log: number;
  /** Ends it after a pause. */
  timer: NodeJS.Timeout | null;
}

/** How long a touchpad's pinch may pause before it's over. */
const PAD_PINCH_END_MS = 150;

/**
 * Run in a frame: a Ctrl+wheel to what's at the point, as Chrome gives a
 * page a touchpad's pinch (X, Y, DX and DY replaced), and whether the page
 * took it (cancelled it): then the pinch is the page's.
 */
const PAGE_TAKES_PINCH = `(() => {
  const target = document.elementFromPoint(X, Y) || document.documentElement;
  const wheel = new WheelEvent('wheel', {
    deltaX: DX, deltaY: DY, deltaMode: 0, ctrlKey: true,
    clientX: X, clientY: Y, screenX: X, screenY: Y,
    bubbles: true, cancelable: true, composed: true, view: window,
  });
  target.dispatchEvent(wheel);
  return wheel.defaultPrevented;
})()`;

/**
 * Run in a frame: whether what's at the point handles two fingers itself
 * (X and Y are replaced): its touch-action, or an ancestor's, rules out the
 * browser's pinch-zoom.
 */
const HANDLES_PINCH = `(() => {
  for (let el = document.elementFromPoint(X, Y); el; el = el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null)) {
    const action = getComputedStyle(el).touchAction;
    if (action && action !== 'auto' && action !== 'manipulation' && !action.includes('pinch-zoom')) return true;
  }
  return false;
})()`;

/** The DevTools protocol's modifier bits. */
function modifierBits(modifiers: string[] | undefined): number {
  let bits = 0;
  for (const m of modifiers ?? []) {
    if (m === 'alt') bits |= 1;
    else if (m === 'control') bits |= 2;
    else if (m === 'meta') bits |= 4;
    else if (m === 'shift') bits |= 8;
  }
  return bits;
}

/** The buttons the protocol knows: a mouse's side buttons are back and forward. */
const BUTTON_NAMES = new Set(['left', 'middle', 'right', 'back', 'forward']);

/** The button a move is made with, from MouseEvent.buttons' bits. */
function heldButton(buttons: number | undefined): 'left' | 'right' | 'middle' | 'back' | 'forward' | 'none' {
  const held = typeof buttons === 'number' ? buttons : 0;
  return held & 1 ? 'left' : held & 2 ? 'right' : held & 4 ? 'middle' : held & 8 ? 'back' : held & 16 ? 'forward' : 'none';
}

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
  /** An app's (a <webview>'s) WebContents in the shell, by id, or null: somewhere a page's drag can go. */
  guest: (id: number) => Electron.WebContents | null;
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

  // A page's accessibility tree, for a screen reader: the page is in no
  // window anyone reads, so its element mirrors its tree
  // (offscreenPage.ts), sent while a screen reader runs (Chromium turns
  // its accessibility on when one does), again as it changes, at most
  // every AX_INTERVAL. What a screen reader does to the mirror (activate a
  // link, move the focus) is done to the page (offscreen:ax).
  const axStart = (page: Page) => {
    if (page.ax || page.contents.isDestroyed()) return;
    page.ax = { timer: null, pending: false, fetching: false, ids: new Map(), doms: new Map(), next: 1 };
    axConnect(page);
    axWatch(page, true);
    axChanged(page);
  };
  /** Hear of the tree changing, and reach the page's frames in other processes (cross-site iframes), each a session of its own. */
  const axConnect = (page: Page) => {
    const dbg = page.contents.debugger;
    dbg.sendCommand('Accessibility.enable').catch(() => {});
    dbg.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  };
  /** Changes the page's documents make by themselves, which Chromium says nothing of (ime-preload.cjs), in every frame. */
  const axWatch = (page: Page, on: boolean) => {
    if (page.contents.isDestroyed()) return;
    for (const frame of page.contents.mainFrame.framesInSubtree) {
      try {
        frame.send('offscreen:ax-watch', on);
      } catch {
        // Gone meanwhile.
      }
    }
  };
  const axStop = (page: Page) => {
    const ax = page.ax;
    if (!ax) return;
    if (ax.timer) clearTimeout(ax.timer);
    page.ax = null;
    if (!page.contents.isDestroyed()) {
      page.contents.debugger.sendCommand('Accessibility.disable').catch(() => {});
      axWatch(page, false);
    }
    send(page.contents.id, 'ax-tree', { root: null, nodes: [] });
  };
  /** The tree changed (or will have, `soon`: after input the page is still handling): it goes now, or once the interval's up. */
  const axChanged = (page: Page, soon = false) => {
    const ax = page.ax;
    if (!ax) return;
    const later = (ms: number) => {
      ax.timer = setTimeout(() => {
        ax.timer = null;
        if (!ax.pending) return;
        ax.pending = false;
        axChanged(page);
      }, ms);
    };
    if (ax.timer || soon) {
      ax.pending = true;
      if (!ax.timer) later(AX_SOON);
      return;
    }
    later(AX_INTERVAL);
    if (ax.fetching) {
      ax.pending = true;
      return;
    }
    ax.fetching = true;
    void axGather(page, ax)
      .then((tree) => {
        if (page.ax === ax && tree && !page.contents.isDestroyed()) send(page.contents.id, 'ax-tree', tree);
      })
      .catch(() => {})
      .finally(() => {
        ax.fetching = false;
      });
  };
  /**
   * The page's whole tree: each frame's (Accessibility.getFullAXTree by
   * frame, in its process's session), each under its iframe element's node.
   */
  const axGather = async (page: Page, ax: PageAx): Promise<{ root: number | null; nodes: AxNode[] } | null> => {
    const dbg = page.contents.debugger;
    const ids = new Map<string, number>();
    const doms = new Map<number, { session?: string; backend: number }>();
    const domIds = new Map<string, number>();
    for (const [number, ref] of ax.doms) domIds.set(`${ref.session ?? ''}|${ref.backend}`, number);
    const number = (key: string, known: Map<string, number>) => known.get(key) ?? ax.next++;
    const frames: { session?: string; id: string; tree: { root: number | null; nodes: AxNode[] } }[] = [];
    let budget = AX_MAX_NODES;
    for (const session of [undefined, ...page.frameSessions]) {
      const frameTree = (await dbg.sendCommand('Page.getFrameTree', {}, session).catch(() => null)) as
        | { frameTree?: FrameTree }
        | null;
      const list: string[] = [];
      const walk = (tree: FrameTree | undefined) => {
        if (!tree?.frame?.id) return;
        list.push(tree.frame.id);
        for (const child of tree.childFrames ?? []) walk(child);
      };
      walk(frameTree?.frameTree);
      for (const frameId of list) {
        if (budget <= 0) break;
        const result = (await dbg.sendCommand('Accessibility.getFullAXTree', { frameId }, session).catch(() => null)) as
          | { nodes?: unknown[] }
          | null;
        if (!result || !Array.isArray(result.nodes)) continue;
        const tree = axTree(
          result.nodes,
          budget,
          (nodeId) => {
            const key = `${session ?? ''}|${frameId}|${nodeId}`;
            const n = number(key, ax.ids);
            ids.set(key, n);
            return n;
          },
          (backend) => {
            const key = `${session ?? ''}|${backend}`;
            const n = domIds.get(key) ?? ax.next++;
            domIds.set(key, n);
            doms.set(n, { session, backend });
            return n;
          },
        );
        budget -= tree.nodes.length;
        frames.push({ session, id: frameId, tree });
      }
    }
    if (page.ax !== ax || frames.length === 0) return null;
    // Each frame's tree under its iframe element's node, found in whichever
    // session its owner is (a cross-site frame's is in its parent's).
    const byDom = new Map<number, AxNode>();
    for (const frame of frames) for (const node of frame.tree.nodes) if (node.dom !== undefined) byDom.set(node.dom, node);
    const sessions = [undefined, ...page.frameSessions];
    for (const frame of frames.slice(1)) {
      if (frame.tree.root === null) continue;
      for (const session of [frame.session, ...sessions.filter((s) => s !== frame.session)]) {
        const owner = (await dbg.sendCommand('DOM.getFrameOwner', { frameId: frame.id }, session).catch(() => null)) as
          | { backendNodeId?: number }
          | null;
        if (typeof owner?.backendNodeId !== 'number') continue;
        const n = domIds.get(`${session ?? ''}|${owner.backendNodeId}`);
        const node = n === undefined ? undefined : byDom.get(n);
        if (node && !node.children.includes(frame.tree.root)) node.children.push(frame.tree.root);
        break;
      }
    }
    ax.ids = ids;
    ax.doms = doms;
    const nodes = frames.flatMap((frame) => frame.tree.nodes);
    // The focused node where it is, for a magnifier or the screen reader's
    // highlight: its box in its frame, through the frame's place in the page.
    // The innermost: the page's document counts as focused too, and comes first.
    const focused = nodes.findLast((node) => node.props.focused === true && node.dom !== undefined);
    const ref = focused?.dom === undefined ? undefined : doms.get(focused.dom);
    if (focused && ref) {
      const box = (await dbg.sendCommand('DOM.getBoxModel', { backendNodeId: ref.backend }, ref.session).catch(() => null)) as
        | { model?: { border?: number[] } }
        | null;
      const quad = box?.model?.border;
      const place = page.frames.placeOf(ref.session);
      if (Array.isArray(quad) && quad.length >= 8 && place) {
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        const toElement = (page.contents.getZoomFactor() || 1) / shellZoom(opts.shell());
        focused.box = {
          x: (Math.min(...xs) + place.x) * toElement,
          y: (Math.min(...ys) + place.y) * toElement,
          width: (Math.max(...xs) - Math.min(...xs)) * toElement,
          height: (Math.max(...ys) - Math.min(...ys)) * toElement,
        };
      }
    }
    return { root: frames[0].tree.root, nodes };
  };
  app.on('accessibility-support-changed', (_event, enabled) => {
    for (const page of pages.values()) {
      if (enabled) axStart(page);
      else axStop(page);
    }
  });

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
            // A page's full screen is the desktop's to show: its window
            // stays as it is, and out of sight (see enter-html-full-screen).
            disableHtmlFullscreenWindowResize: true,
            offscreen: { useSharedTexture: true, deviceScaleFactor: size.pixelRatio / zoom },
          },
        }),
    );
    const contents = win.webContents;
    const id = contents.id;
    const page: Page = {
      win, contents, visible: true, inFlight: 0, size, popupOpen: false, popupCheck: null, typingFrame: null, touch: null, mouseHeld: false, drag: null, ax: null,
      frameSessions: new Set(), tooltipFrame: null, dropping: false,
      lockFrame: null, pressedAt: 0, lockMoves: { x: 0, y: 0, buttons: 0, sending: false },
      frames: new PageFrames(contents.debugger), pointerQueue: Promise.resolve(), hover: null, capture: null, dropFrame: null,
      touchSelection: null, typingReport: 0, pressedPoint: null, padPinch: null,
    };
    // The user's input goes in over the DevTools protocol (see offscreen:input).
    // A connection made afresh (DevTools took it) hears of its tree changing again.
    // Each frame gets the pointer-lock shim, before its own scripts run: the
    // page's own, and those in other processes (cross-site iframes), whose
    // sessions come attached (Target.setAutoAttach).
    const prepare = (session?: string) => {
      const dbg = contents.debugger;
      dbg.sendCommand('Runtime.addBinding', { name: POINTER_LOCK_BINDING }, session).catch(() => {});
      dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: POINTER_LOCK_SHIM, runImmediately: true }, session).catch(() => {});
    };
    // A cross-site iframe's session is attached as the frame is made, and
    // what's set there then never reaches the document it goes on to load
    // (checked on Electron 45): each one gets it again as a frame loads.
    const prepareLoaded = (session: string) => {
      const dbg = contents.debugger;
      dbg.sendCommand('Runtime.addBinding', { name: POINTER_LOCK_BINDING }, session)
        .catch(() => {})
        .then(() => dbg.sendCommand('Runtime.evaluate', { expression: POINTER_LOCK_SHIM }, session))
        .catch(() => {});
    };
    contents.on('did-frame-finish-load', (_event, isMainFrame) => {
      if (isMainFrame) return;
      for (const session of page.frameSessions) prepareLoaded(session);
      // Frames came or moved: measured now, for the pointer's next move.
      page.frames.stale();
      void page.frames.measure();
    });
    const connect = () => {
      prepare();
      contents.debugger.sendCommand('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    };
    holdDebugger(contents, INPUT_HOLDER, () => {
      page.frameSessions.clear();
      page.frames.clear();
      connect();
      if (page.ax) axConnect(page);
    });
    connect();
    // A screen reader that's running reads the page in its element.
    if (app.isAccessibilitySupportEnabled()) axStart(page);
    // A drag the page starts while the user's button is down is handed to
    // the desktop, which carries it (offscreen:drag); one started any other
    // way has no one to carry it, and is called off.
    contents.debugger.on('message', (_event, method, params: {
      data?: PageDrag['data'];
      sessionId?: string;
      targetInfo?: { type?: string; targetId?: string };
      name?: string;
      payload?: string;
      executionContextId?: number;
    }, session?: string) => {
      if (method === 'Runtime.bindingCalled' && params?.name === POINTER_LOCK_BINDING) {
        // The page's own connection's session is '' here, which commands won't take.
        pointerLockAsked(page, params.payload, params.executionContextId, session || undefined);
        return;
      }
      if (method === 'Accessibility.nodesUpdated' || method === 'Accessibility.loadComplete') {
        axChanged(page);
        return;
      }
      // A frame in another process (a cross-site iframe) coming or going.
      if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe' && typeof params.sessionId === 'string') {
        page.frameSessions.add(params.sessionId);
        if (typeof params.targetInfo.targetId === 'string') page.frames.attach(params.sessionId, params.targetInfo.targetId);
        prepare(params.sessionId);
        axChanged(page);
        return;
      }
      if (method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
        page.frameSessions.delete(params.sessionId);
        page.frames.detach(params.sessionId);
        axChanged(page);
        return;
      }
      if (method !== 'Input.dragIntercepted' || !params?.data) return;
      const data = {
        items: Array.isArray(params.data.items) ? params.data.items : [],
        dragOperationsMask: Number(params.data.dragOperationsMask) || 0,
      };
      // The frame it began in: the one the button went down in, whichever
      // session Chromium tells of it on.
      const from = session || page.capture?.session;
      if (!page.mouseHeld || page.drag) {
        contents.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragCancel', x: 0, y: 0, data }, from).catch(() => {});
        return;
      }
      page.drag = { data, entered: new Map(), held: new Set(), queue: Promise.resolve(), session: from, frameIn: new Map() };
      const items = data.items.flatMap((raw) => {
        const item = raw as { mimeType?: unknown; data?: unknown; title?: unknown };
        if (typeof item?.mimeType !== 'string' || typeof item.data !== 'string') return [];
        return [{ type: item.mimeType, data: item.data, ...(typeof item.title === 'string' ? { title: item.title } : {}) }];
      });
      // Where what's dragged is, for the picture that follows the pointer.
      const pressed = page.pressedPoint;
      void (async () => {
        let picture: { x: number; y: number; width: number; height: number } | null = null;
        let link = false;
        if (pressed) {
          const found = (await contents.debugger
            .sendCommand('Runtime.evaluate', {
              expression: DRAG_SOURCE.replace('SELECTION', 'true').replace('X', String(pressed.x)).replace('Y', String(pressed.y)),
              returnByValue: true,
            }, pressed.session)
            .catch(() => null)) as { result?: { value?: { x?: number; y?: number; width?: number; height?: number; kind?: string } | null } } | null;
          const source = found?.result?.value;
          const place = page.frames.placeOf(pressed.session);
          link = source?.kind === 'link';
          if (source?.kind === 'picture' && place && [source.x, source.y, source.width, source.height].every(Number.isFinite)) {
            const toElement = (contents.getZoomFactor() || 1) / shellZoom(opts.shell());
            picture = {
              x: (source.x! + place.x) * toElement,
              y: (source.y! + place.y) * toElement,
              width: source.width! * toElement,
              height: source.height! * toElement,
            };
          }
        }
        send(id, 'drag-started', { items, operations: data.dragOperationsMask, ...(picture ? { picture } : {}), link });
      })();
    });
    pages.set(id, page);
    contents.setFrameRate(60);
    // Pinch-zoom, as a phone's or Chrome's on a touchscreen (two fingers: offscreen:input).
    void contents.setVisualZoomLevelLimits(1, MAX_PINCH_SCALE).catch(() => {});

    // A pop-up of the page's own (a <select>'s list, a date or color
    // picker) comes as frames of its own, with no word of where it is. It
    // goes where Chromium put it: under the element it's for, or over it
    // where there's no room below, which the desktop works out from the
    // element's place, asked of the page while it's open.
    let popupWatch: NodeJS.Timeout | null = null;
    const popupClosed = () => {
      if (popupWatch) clearInterval(popupWatch);
      popupWatch = null;
      page.popupOpen = false;
      page.popupCheck = null;
      send(id, 'popup-closed');
    };
    const popupOpened = () => {
      if (popupWatch) return;
      page.popupOpen = true;
      const locate = async () => {
        if (contents.isDestroyed()) return popupClosed();
        const rect = await contents.executeJavaScript(OPEN_POPUP_OWNER).catch(() => null);
        if (!rect) return popupClosed();
        // The page's CSS pixels, zoomed, are DIPs; the desktop's CSS pixels are those over the shell's zoom.
        const scale = contents.getZoomFactor() / shellZoom(opts.shell());
        send(id, 'popup-anchor', {
          x: rect.x * scale,
          y: rect.y * scale,
          width: rect.width * scale,
          height: rect.height * scale,
        });
      };
      popupWatch = setInterval(() => void locate(), 150);
      // A choice, or Escape, closes it: seen in a frame or so, not at the next look.
      page.popupCheck = () => {
        for (const ms of [20, 60]) setTimeout(() => void (popupWatch && locate()), ms);
      };
      void locate();
    };
    contents.on('did-start-navigation', (details) => {
      if (details.isMainFrame && !details.isSameDocument && popupWatch) popupClosed();
      // A new document holds no lock.
      if (details.isMainFrame && !details.isSameDocument && page.lockFrame) {
        page.lockFrame = null;
        send(id, 'pointer-lock', { lock: false });
      }
    });
    // A new document starts out visible: a hidden page's is told otherwise.
    contents.on('dom-ready', () => {
      if (!page.visible) tellVisibility(page);
    });
    contents.once('destroyed', () => {
      if (popupWatch) clearInterval(popupWatch);
    });

    contents.on('paint', (event) => {
      const texture = event.texture;
      if (!texture) return;
      const popup = texture.textureInfo.widgetType === 'popup';
      if (popup) popupOpened();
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
        .sendSharedTexture({ frame: shell.mainFrame, importedSharedTexture: imported }, { page: id, popup })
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
    contents.on('did-stop-loading', () => axChanged(page));
    // Each new document, in any frame, is watched for changes too.
    contents.on('did-frame-finish-load', () => {
      if (page.ax) axWatch(page, true);
    });
    // A page's own cursor image comes as a PNG, which the element shows,
    // at its scale and with its hotspot (in the image's pixels).
    contents.on('cursor-changed', (_event, type, image, scale, _size, hotspot) => {
      const custom = type === 'custom' && image && !image.isEmpty();
      send(id, 'cursor-changed', {
        cursorType: type,
        ...(custom ? { image: image.toDataURL(), scale, hotspotX: hotspot?.x ?? 0, hotspotY: hotspot?.y ?? 0 } : {}),
      });
    });
    // A page going full screen puts its window into full screen, which shows
    // it: on the user's screen, as a native window of its own. It never shows.
    const keepHidden = () => {
      if (win.isDestroyed()) return;
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isVisible()) win.hide();
    };
    win.on('show', keepHidden);
    // Nothing closes it but the desktop (destroy(), which skips 'close'): a
    // page's window.close() is main's to route, like a <webview>'s.
    win.on('close', (event) => event.preventDefault());
    win.on('enter-full-screen', keepHidden);
    // The page's full screen is its <din-page>'s in the desktop, as a
    // <webview>'s is its frame's: the element goes full screen, as a user
    // gesture (the page had one to ask, which the desktop's document
    // doesn't share), and the page is laid out at its new size. Either one
    // leaving takes the other out (offscreenPage.ts).
    contents.on('enter-html-full-screen', () => {
      keepHidden();
      send(id, 'enter-html-full-screen');
      const shell = opts.shell();
      if (!shell || shell.isDestroyed()) return;
      shell
        .executeJavaScript(
          `(() => {
            const el = document.querySelector('din-page[data-page-id="${id}"]');
            if (el && !el.matches(':fullscreen')) el.requestFullscreen().catch(() => el.pageFullscreenRefused?.());
          })(); void 0`,
          true,
        )
        .catch(() => {});
    });
    contents.on('leave-html-full-screen', () => send(id, 'leave-html-full-screen'));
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
    page.frames.stale();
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
    tellVisibility(page);
  });

  // Input the desktop sends, the user's: from the element, in its CSS
  // pixels. Keys and clicks go in over the DevTools protocol, as a person's
  // input does: Electron's sendInputEvent can't open a <select>'s list in an
  // offscreen page, by mouse or by keyboard (checked on Electron 45), where
  // the protocol's can. The wheel (below) and clicks in a pop-up that's
  // open are the exceptions. The protocol sends input to the page's own
  // widget, and a press there closes the pop-up, so those clicks go through
  // sendInputEvent, which takes them
  // to the pop-up where it is (and to the page around it, closing it, as a
  // click outside does).
  /** Send a command to one of a page's frames (a session; undefined is the page's own), not waiting on it. */
  const toFrame = (page: Page, session: string | undefined, method: string, params: Record<string, unknown>) => {
    const dbg = page.contents.debugger;
    if (!dbg.isAttached() && !holdDebugger(page.contents, INPUT_HOLDER)) return;
    dbg.sendCommand(method, params, session).catch(() => {});
  };
  /** One of the pointer's events, in order with the rest. */
  /** The page's visual viewport, or null where it can't be read. */
  const readViewport = async (page: Page): Promise<VisualViewport | null> => {
    const read = (await page.contents.debugger
      .sendCommand('Runtime.evaluate', { expression: READ_VIEWPORT, returnByValue: true })
      .catch(() => null)) as { result?: { value?: unknown } } | null;
    const value = read?.result?.value;
    if (!Array.isArray(value) || !value.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
    return { scale: value[0], left: value[1], top: value[2] };
  };

  /** Pinch-zoom the page: its visual viewport at `to`'s scale and place, in one go. */
  const zoomViewport = (page: Page, to: VisualViewport) => {
    const dbg = page.contents.debugger;
    return Promise.all([
      dbg.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: to.scale }),
      dbg.sendCommand('Runtime.evaluate', {
        expression: PLACE_VIEWPORT.replace('LEFT', String(to.left)).replace('TOP', String(to.top)),
      }),
    ]).then(() => {}, () => {});
  };

  /** A scale kept within what a pinch may zoom to. */
  const pinchScale = (scale: number) => Math.min(MAX_PINCH_SCALE, Math.max(1, scale));

  /**
   * One Ctrl+wheel of a touchpad's pinch (PadPinch). The point and deltas
   * are in the page's CSS pixels; `log` is ln of the scale it pinches by
   * (from the wheel as the desktop had it).
   */
  const padPinch = (page: Page, x: number, y: number, deltaX: number, deltaY: number, log: number, modifiers: number) => {
    const contents = page.contents;
    const end = () => {
      const p = page.padPinch;
      if (!p) return;
      page.padPinch = null;
      if (p.timer) clearTimeout(p.timer);
    };
    const zoom = (p: PadPinch) => {
      const base = p.base;
      if (!base) return;
      // The scale so far, held within its limits, so pinching back answers at once.
      p.log = Math.min(Math.log(MAX_PINCH_SCALE / base.scale), Math.max(Math.log(1 / base.scale), p.log + log));
      return zoomViewport(page, pinched(base, p.anchor, p.anchor, pinchScale(base.scale * Math.exp(p.log))));
    };
    let pinch = page.padPinch;
    if (!pinch) {
      const route = page.frames.route(x, y);
      const p: PadPinch = { mode: 'deciding', frame: { session: route.session, dx: x - route.x, dy: y - route.y }, anchor: { x, y }, base: null, log: 0, timer: null };
      page.padPinch = p;
      pinch = p;
      pointerInput(page, async () => {
        const asked = (await contents.debugger
          .sendCommand('Runtime.evaluate', {
            expression: PAGE_TAKES_PINCH.replace('DX', String(deltaX)).replace('DY', String(deltaY)).replaceAll('X', String(route.x)).replaceAll('Y', String(route.y)),
            returnByValue: true,
          }, route.session)
          .catch(() => null)) as { result?: { value?: unknown } } | null;
        if (page.padPinch !== p) return;
        if (asked?.result?.value === true) {
          p.mode = 'page';
          return;
        }
        p.base = await readViewport(page);
        p.mode = 'zoom';
        await zoom(p);
      });
    } else {
      const p = pinch;
      pointerInput(page, () => {
        if (page.padPinch !== p) return;
        if (p.mode === 'zoom') return zoom(p);
        if (p.mode !== 'page') return;
        // The page's: as the wheel it is, Ctrl and all, to its frame. It
        // takes them, so they don't scroll it.
        if (p.frame.session !== undefined) {
          return toFrame(page, p.frame.session, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel', x: x - p.frame.dx, y: y - p.frame.dy, deltaX, deltaY, modifiers: modifiers | 2, pointerType: 'mouse',
          });
        }
        const zoomFactor = contents.getZoomFactor() || 1;
        try {
          contents.sendInputEvent({
            type: 'mouseWheel', x: Math.round(x * zoomFactor), y: Math.round(y * zoomFactor),
            deltaX: -deltaX * zoomFactor, deltaY: -deltaY * zoomFactor,
            wheelTicksX: 0, wheelTicksY: 0, hasPreciseScrollingDeltas: true, canScroll: true, modifiers: ['control'],
          });
        } catch {
          // Nothing to send it to.
        }
      });
    }
    if (pinch.timer) clearTimeout(pinch.timer);
    pinch.timer = setTimeout(end, PAD_PINCH_END_MS);
  };

  const pointerInput = (page: Page, step: () => Promise<void> | void) => {
    page.pointerQueue = page.pointerQueue.then(step).catch(() => {});
  };
  /**
   * A mouse event at a point in the page (its CSS pixels; null: the pointer
   * left it), sent to the frame there (page-frames.mts): the one a button
   * went down in while it's held, as Chromium does. A frame the pointer
   * leaves hears it go (a move to -1, -1); the page's own, as the pointer
   * comes into a frame, has it over the iframe.
   */
  const mouseTo = (page: Page, point: { x: number; y: number } | null, params: Record<string, unknown> & { type: string }) => {
    const press = params.type === 'mousePressed';
    pointerInput(page, async () => {
      if (press && page.frames.any) await page.frames.measure();
      const leave = (session: string | undefined) =>
        toFrame(page, session, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: -1, y: -1, button: 'none', buttons: 0, pointerType: 'mouse' });
      if (!point) {
        if (page.hover?.session !== undefined) leave(page.hover.session);
        page.hover = null;
        leave(undefined);
        return;
      }
      const route = page.capture ? page.frames.into(page.capture.session, point.x, point.y) : page.frames.route(point.x, point.y);
      if (page.hover && page.hover.session !== route.session && page.hover.session !== undefined) leave(page.hover.session);
      if (route.session !== undefined && page.hover?.session !== route.session) {
        toFrame(page, undefined, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, button: 'none', buttons: 0, pointerType: 'mouse' });
      }
      page.hover = { session: route.session };
      if (press) {
        page.capture = { session: route.session };
        page.pressedPoint = { session: route.session, x: route.x, y: route.y };
        // A drag the page starts is handed to the desktop (offscreen:drag):
        // one begun in a frame of another process is told of where Chromium
        // tells, the page's own session or the frame's.
        toFrame(page, undefined, 'Input.setInterceptDrags', { enabled: true });
        if (route.session !== undefined) toFrame(page, route.session, 'Input.setInterceptDrags', { enabled: true });
      }
      toFrame(page, route.session, 'Input.dispatchMouseEvent', { ...params, x: route.x, y: route.y });
      if (params.type === 'mouseReleased' && !params.buttons) {
        toFrame(page, undefined, 'Input.setInterceptDrags', { enabled: false });
        const held = page.capture?.session ?? route.session;
        if (held !== undefined) toFrame(page, held, 'Input.setInterceptDrags', { enabled: false });
        page.capture = null;
      }
    });
  };

  ipcMain.on('offscreen:input', (event, id, raw: PageInput | null) => {
    const page = pageFor(event, id);
    if (!page || !raw || typeof raw.type !== 'string' || !INPUT_TYPES.has(raw.type)) return;
    // Keys and presses move the page's focus, which its mirror follows.
    if (page.ax && (raw.type === 'keyUp' || raw.type === 'mouseUp' || raw.type === 'touchEnd')) axChanged(page, true);
    const contents = page.contents;
    const dbg = contents.debugger;
    // Desktop CSS pixels to DIPs, and DIPs to the page's CSS pixels.
    const toDip = shellZoom(opts.shell());
    const toCss = toDip / (contents.getZoomFactor() || 1);
    const x = typeof raw.x === 'number' ? raw.x : 0;
    const y = typeof raw.y === 'number' ? raw.y : 0;
    const modifiers = modifierBits(raw.modifiers);
    // A choice, or Escape, may have closed the page's pop-up: it's looked for again soon.
    if (page.popupOpen && (raw.type === 'mouseUp' || raw.type === 'keyDown' || raw.type === 'touchEnd')) page.popupCheck?.();
    const command = (method: string, params: Record<string, unknown>) => {
      if (!dbg.isAttached()) holdDebugger(contents, INPUT_HOLDER);
      dbg.sendCommand(method, params).catch(() => {});
    };

    // An input method's text, composed in the element's own field
    // (ime-preload.cjs): shown in the page as it's composed, then put in.
    if (raw.type === 'imeComposition') {
      const text = typeof raw.text === 'string' ? raw.text : '';
      command('Input.imeSetComposition', {
        text,
        selectionStart: finite(raw.selectionStart, 0, text.length, text.length),
        selectionEnd: finite(raw.selectionEnd, 0, text.length, text.length),
      });
      return;
    }
    if (raw.type === 'insertText') {
      if (typeof raw.text === 'string') command('Input.insertText', { text: raw.text });
      return;
    }

    // A finger, as a touchscreen's. The protocol's touches reach the page
    // but never become scrolling or taps in a page drawn offscreen (nothing
    // there turns them into gestures; checked on Electron 45), so the first
    // finger goes in as DevTools' touch emulator's pointer, which does: the
    // page gets its touches, and scrolls and flings. Its taps came to
    // nothing, so a touch that hardly moved is a click when it's lifted soon
    // (one held still is the page's menu, the emulator's own). Two fingers
    // pinch-zoom the page, or are the page's own touches where it handles
    // them itself (PagePinch). The emulator never answers the pointer events
    // it takes, so nothing waits on them.
    if (raw.type === 'touchStart' || raw.type === 'touchMove' || raw.type === 'touchEnd' || raw.type === 'touchCancel') {
      const fingers = (raw.points ?? []).slice(0, 10);
      const state = page.touch;
      // Everything a finger does goes to the frame it came down in (a
      // cross-site iframe's through its session, at its own coordinates).
      const finger0 = page.touch?.frame ?? { session: undefined, dx: 0, dy: 0 };
      const send = (method: string, params: Record<string, unknown>, frame = finger0) =>
        pointerInput(page, () => toFrame(page, frame.session, method, params));
      const emulate = (enabled: boolean, frame = finger0) =>
        send('Emulation.setEmitTouchEventsForMouse', { enabled, configuration: 'mobile' }, frame);
      const at = (p: { x?: number; y?: number }) => ({ x: finite(p.x, -1e5, 1e5, 0) * toCss, y: finite(p.y, -1e5, 1e5, 0) * toCss });
      const pointer = (type: string, point: { x: number; y: number }, button: string, buttons: number, frame = finger0) =>
        send('Input.dispatchMouseEvent', { type, x: point.x - frame.dx, y: point.y - frame.dy, button, buttons, clickCount: 1, modifiers, pointerType: 'mouse' }, frame);
      if (!state && raw.type === 'touchStart' && fingers.length > 0) {
        const first = fingers[0];
        const point = at(first);
        const route = page.frames.route(point.x, point.y);
        const frame = { session: route.session, dx: point.x - route.x, dy: point.y - route.y };
        page.touch = { id: finite(first.id, 0, 1e9, 0), start: point, last: point, at: Date.now(), moved: false, pinch: null, frame };
        // A finger's drags stay in the page, DevTools' own.
        send('Input.setInterceptDrags', { enabled: false }, frame);
        emulate(true, frame);
        pointer('mousePressed', point, 'left', 1, frame);
        return;
      }
      if (!state) return;
      // How far apart the first two fingers are, with two down.
      let spread = 0;
      if (fingers.length >= 2) {
        const [a, b] = [at(fingers[0]), at(fingers[1])];
        spread = Math.hypot(b.x - a.x, b.y - a.y);
      }
      if (state.pinch || spread > 0) {
        const frame = state.frame;
        const touches = (type: string) =>
          toFrame(page, frame.session, 'Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : fingers.slice(0, 2).map((p, i) => {
              const point = at(p);
              return { x: point.x - frame.dx, y: point.y - frame.dy, id: finite(p.id, 0, 1e9, i), radiusX: finite(p.radiusX, 0, 500, 1), radiusY: finite(p.radiusY, 0, 500, 1), force: finite(p.force, 0, 1, 1) };
            }),
            modifiers,
          });
        if (raw.type === 'touchEnd' || raw.type === 'touchCancel') {
          const pinch = state.pinch;
          page.touch = null;
          pointerInput(page, () => {
            if (!pinch) {
              toFrame(page, frame.session, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: state.last.x - frame.dx, y: state.last.y - frame.dy, button: 'left', buttons: 0, clickCount: 1, modifiers, pointerType: 'mouse' });
            } else if (pinch.mode === 'touches') {
              touches(raw.type === 'touchCancel' ? 'touchCancel' : 'touchEnd');
            }
            toFrame(page, frame.session, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' });
          });
          return;
        }
        if (fingers.length < 2) return;
        const [a, b] = [at(fingers[0]), at(fingers[1])];
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (!state.pinch) {
          // The first finger's drag ends where it is, with no tap; then the
          // page says whether it handles two fingers itself.
          const pinch: PagePinch = { mode: 'deciding', spread, mid, base: null };
          state.pinch = pinch;
          pointer('mouseReleased', state.last, 'left', 0);
          pointerInput(page, async () => {
            const asked = (await contents.debugger
              .sendCommand('Runtime.evaluate', {
                expression: HANDLES_PINCH.replace('X', String(mid.x - frame.dx)).replace('Y', String(mid.y - frame.dy)),
                returnByValue: true,
              }, frame.session)
              .catch(() => null)) as { result?: { value?: unknown } } | null;
            if (asked?.result?.value === true) {
              pinch.mode = 'touches';
              toFrame(page, frame.session, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' });
              touches('touchStart');
            } else {
              // The first finger's emulated touch is over: the page's
              // viewport is zoomed and carried from here.
              toFrame(page, frame.session, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' });
              pinch.base = await readViewport(page);
              pinch.mode = 'pinch';
            }
          });
          return;
        }
        const pinch = state.pinch;
        pointerInput(page, () => {
          if (pinch.mode === 'touches') {
            touches('touchMove');
            return;
          }
          if (pinch.mode !== 'pinch' || spread <= 0 || !pinch.base) return;
          // Scaled by how far the fingers have spread, and carried with them.
          return zoomViewport(page, pinched(pinch.base, pinch.mid, mid, pinchScale(pinch.base.scale * spread / pinch.spread)));
        });
        return;
      }
      const finger = fingers.find((p) => finite(p.id, 0, 1e9, -1) === state.id);
      // A finger's drag is the desktop's to carry, and to drop where it's lifted.
      if (state.drag === 'dragging') {
        if (!finger || raw.type === 'touchCancel') page.touch = null;
        return;
      }
      if (raw.type === 'touchMove' || raw.type === 'touchStart') {
        if (!finger) return;
        const point = at(finger);
        state.last = point;
        // Held on a link, a picture, a selection or what drags, then moved:
        // it's dragged, out of the page if it goes there, as Chrome does on
        // a touchscreen. Chromium starts no drag from a finger in a page
        // drawn offscreen (nor with its touch drag flags), so the held touch
        // ends (its menu, the long press's, goes) and the mouse's press and
        // move at the same points start the drag, which the desktop carries
        // with the finger as it does with the mouse (drag-started).
        if (!state.moved && !state.drag && Date.now() - state.at >= LONG_PRESS_MS &&
            Math.hypot(point.x - state.start.x, point.y - state.start.y) > TOUCH_SLOP) {
          state.drag = 'asking';
          const frame = state.frame;
          pointerInput(page, async () => {
            const found = (await contents.debugger
              .sendCommand('Runtime.evaluate', {
                // Not a selection: a finger held there and moved on adjusts it.
                expression: DRAG_SOURCE.replace('SELECTION', 'false').replace('X', String(state.start.x - frame.dx)).replace('Y', String(state.start.y - frame.dy)),
                returnByValue: true,
              }, frame.session)
              .catch(() => null)) as { result?: { value?: unknown } } | null;
            if (page.touch !== state) return;
            if (!found?.result?.value) {
              state.drag = 'no';
              return;
            }
            state.drag = 'dragging';
            dismissMenuOf(contents);
            const mouse = (type: string, p: { x: number; y: number }, buttons: number) =>
              toFrame(page, frame.session, 'Input.dispatchMouseEvent', {
                type, x: p.x - frame.dx, y: p.y - frame.dy, button: buttons ? 'left' : 'none', buttons, clickCount: 1, modifiers, pointerType: 'mouse',
              });
            await toFrame(page, frame.session, 'Input.dispatchMouseEvent', {
              type: 'mouseReleased', x: state.last.x - frame.dx, y: state.last.y - frame.dy, button: 'left', buttons: 0, clickCount: 1, modifiers, pointerType: 'mouse',
            });
            await toFrame(page, frame.session, 'Emulation.setEmitTouchEventsForMouse', { enabled: false, configuration: 'mobile' });
            page.mouseHeld = true;
            page.pressedPoint = { session: frame.session, x: state.start.x - frame.dx, y: state.start.y - frame.dy };
            await toFrame(page, undefined, 'Input.setInterceptDrags', { enabled: true });
            if (frame.session !== undefined) await toFrame(page, frame.session, 'Input.setInterceptDrags', { enabled: true });
            await mouse('mouseMoved', state.start, 0);
            await mouse('mousePressed', state.start, 1);
            await mouse('mouseMoved', { x: (state.start.x + state.last.x) / 2, y: (state.start.y + state.last.y) / 2 }, 1);
            await mouse('mouseMoved', state.last, 1);
          });
          return;
        }
        if (state.drag === 'asking') return;
        // A finger's own wobble is no drag: Chromium's touch slop.
        if (Math.hypot(point.x - state.start.x, point.y - state.start.y) > TOUCH_SLOP) state.moved = true;
        pointer('mouseMoved', point, 'left', 1);
        return;
      }
      // Lifted (the first finger, or every one), or cancelled.
      if (finger && raw.type !== 'touchCancel') return;
      page.touch = null;
      pointer('mouseReleased', state.last, 'left', 0);
      emulate(false);
      // A long press selects a word (Chromium's own): its handles show.
      if (raw.type !== 'touchCancel' && !state.moved && Date.now() - state.at >= TAP_MS) {
        pointerInput(page, () => {
          setTimeout(() => followTouchSelection(page, state.frame), SELECTION_FOLLOW_MS);
        });
        return;
      }
      // In a frame of another process the emulator's own tap is a click.
      if (raw.type === 'touchCancel' || state.moved || Date.now() - state.at >= TAP_MS || state.frame.session !== undefined) return;
      pointer('mouseMoved', state.start, 'none', 0);
      pointer('mousePressed', state.start, 'left', 1);
      pointer('mouseReleased', state.start, 'left', 0);
      return;
    }

    if (raw.type === 'keyDown' || raw.type === 'keyUp') {
      const text = raw.type === 'keyDown' && typeof raw.text === 'string' ? raw.text : '';
      command('Input.dispatchKeyEvent', {
        type: raw.type === 'keyUp' ? 'keyUp' : text ? 'keyDown' : 'rawKeyDown',
        modifiers,
        key: typeof raw.key === 'string' ? raw.key : '',
        code: typeof raw.code === 'string' ? raw.code : '',
        windowsVirtualKeyCode: typeof raw.keyCode === 'number' ? raw.keyCode : 0,
        nativeVirtualKeyCode: typeof raw.keyCode === 'number' ? raw.keyCode : 0,
        text,
        unmodifiedText: text,
        autoRepeat: raw.repeat === true,
        location: typeof raw.location === 'number' ? raw.location : 0,
      });
      return;
    }

    if (page.popupOpen && (raw.type === 'mouseDown' || raw.type === 'mouseUp' || raw.type === 'mouseMove')) {
      // A side button means nothing to a pop-up.
      if (raw.type !== 'mouseMove' && (raw.button === 'back' || raw.button === 'forward')) return;
      const popupButton = raw.button === 'middle' || raw.button === 'right' ? raw.button : 'left';
      const electronModifiers = [...(raw.modifiers ?? [])];
      if (raw.type === 'mouseDown') electronModifiers.push(`${popupButton}buttondown`);
      try {
        contents.sendInputEvent({
          type: raw.type,
          x: Math.round(x * toDip),
          y: Math.round(y * toDip),
          button: popupButton,
          clickCount: typeof raw.clickCount === 'number' ? raw.clickCount : 1,
          modifiers: electronModifiers as Electron.MouseInputEvent['modifiers'],
        });
      } catch {
        // Nothing to send it to.
      }
      return;
    }

    // The wheel goes as the system's would (sendInputEvent): a Ctrl+wheel
    // the page doesn't take for itself (a map's zoom does) then zooms the
    // tab, as a <webview>'s does (zoom-changed, main.mts). Chromium zooms
    // only for a wheel with ticks, which the protocol's never has, and a
    // protocol wheel that isn't taken scrolls the page instead; the
    // protocol's plain wheels also left Chromium mid-scroll, so a native
    // Ctrl+wheel after them went past the page (checked on Electron 45).
    if (raw.type === 'mouseWheel' && raw.pinch === true && !page.touch) {
      const deltaY = finite(raw.deltaY, -1e4, 1e4, 0);
      padPinch(page, x * toCss, y * toCss, finite(raw.deltaX, -1e4, 1e4, 0) * toCss, deltaY * toCss, -deltaY / 100, modifiers);
      return;
    }
    if (raw.type === 'mouseWheel') {
      const deltaX = typeof raw.deltaX === 'number' ? raw.deltaX : 0;
      const deltaY = typeof raw.deltaY === 'number' ? raw.deltaY : 0;
      // The page scrolls, and its frames with it.
      page.frames.stale();
      // Over a cross-site iframe, the wheel scrolls it, through its session
      // (sendInputEvent goes to the page's own frame alone); Ctrl+wheel still
      // zooms the tab.
      const route = page.frames.route(x * toCss, y * toCss);
      if (route.session !== undefined && !(raw.modifiers ?? []).includes('control')) {
        pointerInput(page, () =>
          toFrame(page, route.session, 'Input.dispatchMouseEvent', {
            type: 'mouseWheel', x: route.x, y: route.y, deltaX: deltaX * toCss, deltaY: deltaY * toCss, modifiers, pointerType: 'mouse',
          }));
        return;
      }
      try {
        // Chromium's deltas are the way the content moves, the DOM's the way the view does.
        contents.sendInputEvent({
          type: 'mouseWheel',
          x: Math.round(x * toDip),
          y: Math.round(y * toDip),
          deltaX: -deltaX * toDip,
          deltaY: -deltaY * toDip,
          // The device's own: a mouse's whole notches, a touchpad's
          // fractions of one, which it scrolls by straight away, as it
          // would anywhere, where a notch is eased.
          wheelTicksX: raw.pinch ? 0 : typeof raw.wheelTicksX === 'number' && raw.wheelTicksX !== 0 ? raw.wheelTicksX : -Math.sign(deltaX),
          wheelTicksY: raw.pinch ? 0 : typeof raw.wheelTicksY === 'number' && raw.wheelTicksY !== 0 ? raw.wheelTicksY : -Math.sign(deltaY),
          hasPreciseScrollingDeltas: raw.precise === true,
          canScroll: true,
          modifiers: (raw.modifiers ?? []) as Electron.MouseWheelInputEvent['modifiers'],
        });
      } catch {
        // Nothing to send it to.
      }
      return;
    }

    const type = raw.type === 'mouseDown' ? 'mousePressed' : raw.type === 'mouseUp' ? 'mouseReleased' : 'mouseMoved';
    // Gone from the page: the pointer is nowhere over it, so nothing stays hovered.
    const away = raw.type === 'mouseLeave';
    // While the user's button is down, a drag the page starts is handed to
    // the desktop to carry, anywhere on the screen (offscreen:drag, set in
    // the frame pressed: mouseTo); other drags (the Assistant's, a
    // finger's) stay DevTools' own, in the page.
    if (raw.type === 'mouseDown') page.mouseHeld = true;
    // The mouse is the drag's while there is one: offscreen:drag ends it.
    if (page.drag) return;
    if (raw.type === 'mouseDown') page.pressedAt = Date.now();
    // While the pointer's locked, a move is only its movement, handed to
    // the frame that holds the lock (POINTER_LOCK_SHIM's .move).
    if (raw.type === 'mouseMove' && raw.locked === true) {
      const moves = page.lockMoves;
      moves.x += finite(raw.movementX, -1e4, 1e4, 0) * toCss;
      moves.y += finite(raw.movementY, -1e4, 1e4, 0) * toCss;
      moves.buttons = typeof raw.buttons === 'number' ? raw.buttons : 0;
      handLockMoves(page);
      return;
    }
    mouseTo(page, away ? null : { x: x * toCss, y: y * toCss }, {
      type,
      // A move says which button is held, or Chromium starts no drag (of
      // a selection, a link, an element) from it.
      button: type === 'mouseMoved' ? heldButton(raw.buttons) : raw.button && BUTTON_NAMES.has(raw.button) ? raw.button : 'left',
      buttons: typeof raw.buttons === 'number' ? raw.buttons : 0,
      clickCount: typeof raw.clickCount === 'number' ? raw.clickCount : type === 'mouseMoved' ? 0 : 1,
      modifiers,
      pointerType: 'mouse',
    });
    if (raw.type === 'mouseUp' && !raw.buttons) page.mouseHeld = false;
  });

  /**
   * A drag event at a point in a page (its CSS pixels; -1, -1 leaving it),
   * played into the frame there (a cross-site iframe's through its
   * session, page-frames.mts): a frame it leaves hears it go (a move to
   * -1, -1), one it comes to, it enter. `where` is the frame it's in.
   */
  const dragIntoFrames = async (
    page: Page,
    where: { in: { session?: string } | null },
    kind: string,
    x: number,
    y: number,
    data: unknown,
    modifiers: number,
  ) => {
    const dbg = page.contents.debugger;
    const go = (type: string, session: string | undefined, px: number, py: number) =>
      dbg.sendCommand('Input.dispatchDragEvent', { type, x: px, y: py, data, modifiers }, session).catch(() => {});
    if (x < 0 && y < 0) {
      if (where.in) await go(kind, where.in.session, -1, -1);
      where.in = null;
      return;
    }
    const route = page.frames.route(x, y);
    if (where.in && where.in.session !== route.session) {
      await go('dragOver', where.in.session, -1, -1);
      where.in = null;
    }
    if (!where.in) {
      await go('dragEnter', route.session, route.x, route.y);
      where.in = { session: route.session };
    }
    if (kind !== 'dragEnter') await go(kind, route.session, route.x, route.y);
  };

  // A page's drag, carried by the desktop (offscreenPage.ts): over a page
  // (this one or another) or an app, it's played into it, entering it,
  // moving over it, and dropped there; over the desktop's own surfaces it's
  // the desktop's to play, and this leaves any page it was over. Dropped
  // anywhere but the page it came from, or called off, that page hears it
  // ended (dragCancel: its dragend, saying how it went there), and its
  // button is let go. What's played is the page's own data, never anything
  // the desktop says.
  ipcMain.on('offscreen:drag', (event, id, rawType: unknown, rawTarget: unknown, rawModifiers: unknown, rawEffect: unknown) => {
    const page = pageFor(event, id);
    const drag = page?.drag;
    if (!page || !drag) return;
    const type = rawType === 'over' || rawType === 'drop' || rawType === 'cancel' ? rawType : null;
    if (!type) return;
    const modifiers = modifierBits(Array.isArray(rawModifiers) ? rawModifiers.filter((m): m is string => typeof m === 'string') : []);
    const play = (contents: Electron.WebContents, kind: string, x: number, y: number) => {
      drag.queue = drag.queue
        .then(() => {
          if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
          // A page's frames are played into one by one (dragIntoFrames); an app's Chromium routes itself.
          const over = pages.get(contents.id);
          if (over) {
            let where = drag.frameIn.get(contents.id);
            if (!where) drag.frameIn.set(contents.id, (where = { in: null }));
            return dragIntoFrames(over, where, kind, x, y, drag.data, modifiers);
          }
          return contents.debugger.sendCommand('Input.dispatchDragEvent', { type: kind, x, y, data: drag.data, modifiers });
        })
        .catch(() => {
          // It navigated or went away mid-drag.
        });
    };
    /** A command to the frame the drag began in. */
    const toSource = (method: string, params: Record<string, unknown>) =>
      page.contents.isDestroyed() || !page.contents.debugger.isAttached()
        ? Promise.resolve()
        : page.contents.debugger.sendCommand(method, params, drag.session).catch(() => {});

    // Where it is: a page's or an app's WebContents, and the point in its CSS pixels.
    let target: { contents: Electron.WebContents; x: number; y: number } | null = null;
    const t = rawTarget as { kind?: unknown; id?: unknown; x?: unknown; y?: unknown } | null;
    if (t && typeof t === 'object' && typeof t.id === 'number') {
      const contents = t.kind === 'page' ? (pages.get(t.id)?.contents ?? null) : t.kind === 'guest' ? opts.guest(t.id) : null;
      if (contents && !contents.isDestroyed()) {
        const toCss = shellZoom(opts.shell()) / (contents.getZoomFactor() || 1);
        target = { contents, x: finite(t.x, -1e5, 1e5, 0) * toCss, y: finite(t.y, -1e5, 1e5, 0) * toCss };
      }
    }
    if (target && type !== 'cancel' && !drag.entered.has(target.contents.id)) {
      const contents = target.contents;
      // An app's connection is held for the drag; a page's is already ours.
      if (pages.has(contents.id) || holdDebugger(contents, DRAG_HOLDER)) {
        if (!pages.has(contents.id)) drag.held.add(contents);
        drag.entered.set(contents.id, contents);
        play(contents, 'dragEnter', target.x, target.y);
      } else {
        target = null;
      }
    }
    // Left behind: moved over nothing of the page's (as mouseLeave's -1,
    // -1), whatever was under the drag there hears it go (dragleave).
    for (const [enteredId, contents] of drag.entered) {
      if (type !== 'cancel' && enteredId === target?.contents.id) continue;
      play(contents, 'dragOver', -1, -1);
      drag.entered.delete(enteredId);
    }
    if (type === 'over') {
      if (target) play(target.contents, 'dragOver', target.x, target.y);
      return;
    }
    // Dropped, or called off: over.
    const source = page.contents;
    // How it went: what the desktop's own surface said of a drop there, or
    // what the page or app it was dropped on did with it.
    let effect = type === 'drop' && typeof rawEffect === 'string' && DROP_EFFECTS.has(rawEffect) ? rawEffect : 'none';
    // Where a drop goes: the frame of the page under it (a cross-site
    // iframe's session, or undefined), measured first.
    let dropSession: string | undefined;
    const dropFrameOf = async (contents: Electron.WebContents, x: number, y: number) => {
      const over = pages.get(contents.id);
      if (!over) return undefined;
      await over.frames.measure();
      return over.frames.route(x, y).session;
    };
    if (type === 'drop' && target) {
      const dropped = target.contents;
      const home = dropped === source;
      // Whether the page takes it, seen in the frame it's dropped in, unless
      // that's the frame it came from, which hears how it went from the drop.
      let watched = false;
      drag.queue = drag.queue
        .then(async () => {
          if (dropped.isDestroyed()) return;
          dropSession = await dropFrameOf(dropped, target.x, target.y);
          if (home && dropSession === drag.session) return;
          watched = true;
          if (dropSession === undefined) return dropped.executeJavaScriptInIsolatedWorld(DRAG_WORLD_ID, [{ code: WATCH_PAGE_DROP }]);
          return dropped.debugger.sendCommand('Runtime.evaluate', { expression: WATCH_PAGE_DROP }, dropSession);
        })
        .catch(() => {});
      play(dropped, 'drop', target.x, target.y);
      drag.queue = drag.queue
        .then(async () => {
          if (dropped.isDestroyed() || !watched) return;
          const taken: unknown = dropSession === undefined
            ? await dropped.executeJavaScriptInIsolatedWorld(DRAG_WORLD_ID, [{ code: READ_PAGE_DROP }])
            : ((await dropped.debugger.sendCommand('Runtime.evaluate', { expression: READ_PAGE_DROP, awaitPromise: true, returnByValue: true }, dropSession)) as
                { result?: { value?: unknown } }).result?.value;
          effect = typeof taken === 'string' && DROP_EFFECTS.has(taken) ? taken : 'none';
        })
        .catch(() => {});
    }
    const droppedHome = type === 'drop' && target?.contents === source;
    drag.queue = drag.queue
      .then(async () => {
        if (droppedHome && dropSession === drag.session) return;
        if (effect !== 'none' && !source.isDestroyed()) {
          const tell = TELL_DRAG_END.replace('EFFECT', JSON.stringify(effect));
          if (drag.session === undefined) await source.executeJavaScriptInIsolatedWorld(DRAG_WORLD_ID, [{ code: tell }]);
          else await toSource('Runtime.evaluate', { expression: tell });
        }
        await toSource('Input.dispatchDragEvent', { type: 'dragCancel', x: 0, y: 0, data: drag.data, modifiers });
      })
      .catch(() => {});
    page.drag = null;
    drag.queue = drag.queue.then(() => {
      for (const contents of drag.held) if (!contents.isDestroyed()) releaseDebugger(contents, DRAG_HOLDER);
      // The button that started it is let go, out of the page's way.
      page.mouseHeld = false;
      page.capture = null;
      return Promise.all([
        toSource('Input.dispatchMouseEvent', { type: 'mouseReleased', x: -1, y: -1, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' }),
        toSource('Input.setInterceptDrags', { enabled: false }),
        drag.session === undefined
          ? undefined
          : page.contents.debugger.sendCommand('Input.setInterceptDrags', { enabled: false }).catch(() => {}),
      ]);
    });
  });

  // Pointer lock (POINTER_LOCK_SHIM): a frame's request goes to the
  // element, which locks the real pointer and says whether it did
  // (offscreen:pointer-lock); letting go, either side, is passed to the other.
  const pointerLockAsked = (page: Page, payload: unknown, contextId: unknown, session?: string) => {
    let request: { lock?: unknown; unadjusted?: unknown } = {};
    try {
      request = JSON.parse(String(payload)) as typeof request;
    } catch {
      return;
    }
    if (request.lock === true) {
      if (typeof contextId !== 'number') return;
      page.lockFrame = { session, contextId };
      // Asked for well after the user's press: not theirs.
      if (Date.now() - page.pressedAt > POINTER_LOCK_GESTURE_MS) {
        answerPointerLock(page, false);
        return;
      }
      send(page.contents.id, 'pointer-lock', { lock: true, unadjusted: request.unadjusted === true });
    } else if (request.lock === false) {
      send(page.contents.id, 'pointer-lock', { lock: false });
      page.lockFrame = null;
    }
  };
  /** Hand the locked pointer's movement to the frame holding the lock: one at a time, what came meanwhile together. */
  const handLockMoves = (page: Page) => {
    const moves = page.lockMoves;
    const frame = page.lockFrame;
    if (moves.sending || !frame || page.contents.isDestroyed() || (moves.x === 0 && moves.y === 0)) return;
    const [x, y, buttons] = [moves.x, moves.y, moves.buttons];
    moves.x = moves.y = 0;
    moves.sending = true;
    page.contents.debugger
      .sendCommand('Runtime.evaluate', {
        expression: `window[Symbol.for('din.pointerLock')]?.move?.(${x}, ${y}, ${buttons}); void 0`,
        contextId: frame.contextId,
      }, frame.session)
      .catch(() => {})
      .finally(() => {
        moves.sending = false;
        handLockMoves(page);
      });
  };
  /** Tell the frame that asked (or holds the lock) whether it has it. */
  const answerPointerLock = (page: Page, locked: boolean) => {
    const frame = page.lockFrame;
    if (!frame || page.contents.isDestroyed()) return;
    if (!locked) page.lockFrame = null;
    page.contents.debugger
      .sendCommand('Runtime.evaluate', {
        expression: `window[Symbol.for('din.pointerLock')]?.(${locked}); void 0`,
        contextId: frame.contextId,
      }, frame.session)
      .catch(() => {});
  };
  ipcMain.on('offscreen:pointer-lock', (event, id, locked: unknown) => {
    const page = pageFor(event, id);
    if (page && typeof locked === 'boolean') answerPointerLock(page, locked);
  });

  // Touch selection handles: a selection a finger made shows a handle at
  // each end (the element draws them, as Chromium draws them only in a
  // window of the page's own), which follow it while it's there, and
  // dragging one moves that end to the text under the finger.
  const followTouchSelection = (page: Page, frame: { session?: string; dx: number; dy: number }) => {
    if (page.touchSelection) clearTimeout(page.touchSelection.timer);
    const contents = page.contents;
    const look = async () => {
      if (contents.isDestroyed()) return;
      const result = (await contents.debugger
        .sendCommand('Runtime.evaluate', { expression: SELECTION_BOUNDS, returnByValue: true }, frame.session)
        .catch(() => null)) as { result?: { value?: { start: { x: number; y: number; height: number }; end: { x: number; y: number; height: number } } | null } } | null;
      const bounds = result?.result?.value;
      if (!bounds) {
        page.touchSelection = null;
        send(contents.id, 'touch-selection', { shown: false });
        return;
      }
      // The frame's CSS pixels to the element's.
      const toElement = (contents.getZoomFactor() || 1) / shellZoom(opts.shell());
      const place = (p: { x: number; y: number; height: number }) => ({
        x: (p.x + frame.dx) * toElement,
        y: (p.y + frame.dy) * toElement,
        height: p.height * toElement,
      });
      send(contents.id, 'touch-selection', { shown: true, start: place(bounds.start), end: place(bounds.end) });
      page.touchSelection = { frame, timer: setTimeout(() => void look(), SELECTION_FOLLOW_MS) };
    };
    page.touchSelection = { frame, timer: setTimeout(() => void look(), 0) };
  };
  ipcMain.on('offscreen:selection-handle', (event, id, which: unknown, rawX: unknown, rawY: unknown) => {
    const page = pageFor(event, id);
    const selection = page?.touchSelection;
    if (!page || !selection || (which !== 'start' && which !== 'end')) return;
    const toCss = shellZoom(opts.shell()) / (page.contents.getZoomFactor() || 1);
    const x = finite(rawX, -1e5, 1e5, 0) * toCss - selection.frame.dx;
    const y = finite(rawY, -1e5, 1e5, 0) * toCss - selection.frame.dy;
    const code = MOVE_SELECTION_END.replaceAll('WHICH', JSON.stringify(which)).replace('X', String(x)).replace('Y', String(y));
    pointerInput(page, () => toFrame(page, selection.frame.session, 'Runtime.evaluate', { expression: code }));
    followTouchSelection(page, selection.frame);
  });

  // A drag from somewhere else (an app's text or link, the desktop's) over
  // the page, as the desktop has it from the element: played into the page
  // as Chromium would a drag from another window, entering it, moving over
  // it, leaving it (a move to -1, -1, its dragleave) or dropped there. Its
  // data can't be read till it's dropped, so moves carry its types alone,
  // and the drop all of it.
  ipcMain.on('offscreen:drop-into', (event, id, rawType: unknown, rawX: unknown, rawY: unknown, rawItems: unknown, rawMask: unknown, rawModifiers: unknown) => {
    const page = pageFor(event, id);
    const type = rawType === 'over' || rawType === 'leave' || rawType === 'drop' ? rawType : null;
    if (!page || !type || page.drag) return;
    const contents = page.contents;
    const toCss = shellZoom(opts.shell()) / (contents.getZoomFactor() || 1);
    const x = finite(rawX, -1e5, 1e5, 0) * toCss;
    const y = finite(rawY, -1e5, 1e5, 0) * toCss;
    const items = (Array.isArray(rawItems) ? rawItems : []).slice(0, 32).flatMap((raw) => {
      const item = raw as { type?: unknown; data?: unknown };
      return typeof item?.type === 'string' && typeof item.data === 'string' ? [{ mimeType: item.type, data: item.data }] : [];
    });
    const data = { items, dragOperationsMask: finite(rawMask, 0, 255, 1) };
    const modifiers = modifierBits(Array.isArray(rawModifiers) ? rawModifiers.filter((m): m is string => typeof m === 'string') : []);
    if (!contents.debugger.isAttached() && !holdDebugger(contents, INPUT_HOLDER)) return;
    pointerInput(page, async () => {
      const where = { in: page.dropFrame };
      if (type === 'drop') await page.frames.measure();
      await dragIntoFrames(page, where, type === 'leave' ? 'dragOver' : type === 'drop' ? 'drop' : 'dragOver', type === 'leave' ? -1 : x, type === 'leave' ? -1 : y, data, modifiers);
      page.dropFrame = type === 'over' ? where.in : null;
    });
    page.dropping = type === 'over';
  });

  // The tooltip under the pointer changed (ime-preload.cjs, in each frame of
  // every page): passed on for pages Din draws, which the desktop shows.
  ipcMain.on('offscreen:tooltip', (event, text: unknown) => {
    const page = pages.get(event.sender.id);
    const frame = event.senderFrame;
    if (!page || !frame || frame.top !== page.contents.mainFrame || typeof text !== 'string') return;
    // The frame the pointer's in says so last; another one letting go of
    // its tooltip, after, changes nothing.
    const key = `${frame.processId}:${frame.routingId}`;
    if (!text && page.tooltipFrame !== null && page.tooltipFrame !== key) return;
    page.tooltipFrame = text ? key : null;
    send(page.contents.id, 'tooltip', { text: text.slice(0, 1024) });
  });

  // The page's document changed (ime-preload.cjs, while a screen reader runs).
  ipcMain.on('offscreen:ax-dirty', (event) => {
    const page = pages.get(event.sender.id);
    if (page?.ax && event.senderFrame?.top === page.contents.mainFrame) axChanged(page);
  });

  // A screen reader acting on the page's mirror: activating a node (a
  // link, a button) clicks it, and moving its focus focuses it, in the page.
  ipcMain.on('offscreen:ax', (event, id, dom: unknown, action: unknown) => {
    const page = pageFor(event, id);
    const ref = typeof dom === 'number' ? page?.ax?.doms.get(dom) : undefined;
    if (!page || !ref || (action !== 'click' && action !== 'focus')) return;
    const dbg = page.contents.debugger;
    const session = ref.session;
    dbg
      .sendCommand('DOM.resolveNode', { backendNodeId: ref.backend }, session)
      .then((result: { object?: { objectId?: string } }) => {
        const objectId = result?.object?.objectId;
        if (!objectId) return;
        return dbg
          .sendCommand('Runtime.callFunctionOn', {
            objectId,
            functionDeclaration: action === 'click'
              ? 'function () { this.scrollIntoView?.({ block: "nearest" }); this.click?.(); }'
              : 'function () { this.scrollIntoView?.({ block: "nearest" }); this.focus?.(); }',
            userGesture: true,
          }, session)
          .finally(() => dbg.sendCommand('Runtime.releaseObject', { objectId }, session).catch(() => {}));
      })
      .catch(() => {});
    axChanged(page, true);
  });

  // Where a page's frames are typing (ime-preload.cjs, in every page's
  // frames): for an offscreen page's element, which keeps the keyboard in a
  // field of its own while the page's focus is on one, for the input method.
  // The frame with the focus is the one that said so last; another one
  // letting go of it, after, changes nothing.
  ipcMain.on('offscreen:editable', (event, raw: unknown) => {
    const page = pages.get(event.sender.id);
    const frame = event.senderFrame;
    if (!page || !frame || !raw || typeof raw !== 'object') return;
    const state = raw as { editable?: unknown; password?: unknown; caret?: unknown; top?: unknown };
    const key = `${frame.processId}:${frame.routingId}`;
    if (state.editable !== true) {
      if (page.typingFrame !== null && page.typingFrame !== key) return;
      page.typingFrame = null;
      page.typingReport++;
      send(page.contents.id, 'editable', { editable: false, password: false, caret: null });
      return;
    }
    page.typingFrame = key;
    const report = ++page.typingReport;
    const password = state.password === true;
    const c = state.caret as { x?: unknown; y?: unknown; height?: unknown; inPage?: { x?: unknown; y?: unknown; height?: unknown; top?: unknown } } | null;
    if (frame === page.contents.mainFrame || !c || typeof c !== 'object') {
      const caret = c && typeof c === 'object' ? { x: finite(c.x, -1, 2, 0), y: finite(c.y, -1, 2, 0), height: finite(c.height, 0, 1, 0) } : null;
      send(page.contents.id, 'editable', { editable: true, password, caret });
      return;
    }
    // A frame's caret: where it is in the page, through the frames it's in
    // (ime-preload.cjs adds up those it can see; a cross-site frame's place
    // is known here), as fractions of the page.
    const inPage = c.inPage;
    void (async () => {
      let x = finite(inPage?.x, -1e5, 1e5, 0);
      let y = finite(inPage?.y, -1e5, 1e5, 0);
      if (inPage?.top !== true) {
        const place = await page.frames.focusedPlace();
        if (!place) {
          if (report === page.typingReport) send(page.contents.id, 'editable', { editable: true, password, caret: null });
          return;
        }
        x += place.x;
        y += place.y;
      }
      // A newer report came meanwhile: it says where the caret is.
      if (report !== page.typingReport) return;
      const toCss = shellZoom(opts.shell()) / (page.contents.getZoomFactor() || 1);
      const width = page.size.width * toCss || 1;
      const height = page.size.height * toCss || 1;
      send(page.contents.id, 'editable', {
        editable: true,
        password,
        caret: { x: finite(x / width, -1, 2, 0), y: finite(y / height, -1, 2, 0), height: finite(finite(inPage?.height, 0, 64, 0) / height, 0, 1, 0) },
      });
    })();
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

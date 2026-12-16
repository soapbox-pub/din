// @ts-check
/* global document, window, innerWidth, innerHeight, requestAnimationFrame, MutationObserver, HTMLElement, HTMLInputElement, HTMLTextAreaElement, HTMLIFrameElement, HTMLFrameElement, Element, SVGElement, SVGTitleElement, ShadowRoot */
// Session preload for web pages that tells main whether what has the
// keyboard in a frame is somewhere to type (a text field, a password field,
// an editable element), and where its caret is.
//
// A page Din draws itself (offscreen-pages.mts) never holds the keyboard:
// its <din-page> in the desktop does, and sends the keys on. An input method
// (Mozc, a dead key's accent) composes text only in a field it can see, so
// while the page's focus is on one, the <din-page> keeps the keyboard in a
// hidden field of its own at the caret, and the input method's text goes to
// the page from there (src/platform/offscreenPage.ts). Main passes this on
// only for those pages; for any other, it's dropped.
//
// While a screen reader runs, it also says when the page's document changes,
// for the mirror of its accessibility tree (src/platform/pageMirror.ts).
//
// Registered with session.registerPreloadScript in main.mts, so it runs in
// every frame: a field in an iframe is focused in that frame's document,
// which its parent never sees into.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { ipcRenderer } = require('electron');

/** The <input> types text is typed into. */
const TEXT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number', '']);

/**
 * Whether an element takes typing, and whether it's a password's.
 * @param {Element | null} el
 * @returns {{ editable: boolean, password: boolean }}
 */
function kindOf(el) {
  if (el instanceof HTMLInputElement) {
    const editable = TEXT_TYPES.has(el.type) && !el.disabled && !el.readOnly;
    return { editable, password: editable && el.type === 'password' };
  }
  if (el instanceof HTMLTextAreaElement) return { editable: !el.disabled && !el.readOnly, password: false };
  if (el instanceof HTMLElement && el.isContentEditable) return { editable: true, password: false };
  return { editable: false, password: false };
}

/**
 * The caret's place in the frame's viewport, as fractions of it (the
 * focused element's top left where there's no caret to measure).
 * @param {Element} el
 */
function caretOf(el) {
  let rect = null;
  const selection = document.getSelection();
  if (selection && selection.rangeCount > 0 && el instanceof HTMLElement && el.isContentEditable) {
    const r = selection.getRangeAt(0).getBoundingClientRect();
    if (r.height > 0) rect = r;
  }
  rect ??= el.getBoundingClientRect();
  const width = innerWidth || 1;
  const height = innerHeight || 1;
  // In a frame, where it is in the frames above too, as far up as they let
  // this one see (each a same-origin parent): its place in the page itself,
  // or in the cross-site frame it's in (top false), which main knows the
  // place of.
  let x = rect.left;
  let y = rect.top;
  /** @type {Window} */
  let w = window;
  try {
    while (w !== w.top && w.frameElement) {
      const owner = w.frameElement;
      const box = owner.getBoundingClientRect();
      const style = w.parent.getComputedStyle(owner);
      x += box.left + (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0);
      y += box.top + (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0);
      w = w.parent;
    }
  } catch {
    // A parent of another origin: as far as it goes.
  }
  return {
    x: rect.left / width,
    y: rect.top / height,
    height: Math.min(rect.height, 64) / height,
    inPage: { x, y, height: Math.min(rect.height, 64), top: w === w.top },
  };
}

let last = '';
let queued = false;

function report() {
  queued = false;
  const el = document.activeElement;
  // A frame's own focus is its document's; an iframe element focused here
  // means the field is in that frame, which reports it.
  if (el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement) return;
  const kind = kindOf(el);
  const state = {
    editable: kind.editable && document.hasFocus(),
    password: kind.password,
    caret: kind.editable && el ? caretOf(el) : null,
    top: window === window.top,
  };
  const key = JSON.stringify(state);
  if (key === last) return;
  last = key;
  ipcRenderer.send('offscreen:editable', state);
}

/** Report on the next frame, once whatever is moving focus or the caret is done. */
function soon() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(report);
}

document.addEventListener('focusin', soon, true);
document.addEventListener('focusout', soon, true);
document.addEventListener('selectionchange', () => {
  if (kindOf(document.activeElement).editable) soon();
});
window.addEventListener('focus', soon);
window.addEventListener('blur', () => {
  // A hidden page's frames don't draw, so this can't wait for one.
  queued = false;
  report();
});

// While a screen reader runs, each of the page's frames says when its
// document changes, for the mirror of its accessibility tree in the desktop
// (offscreen-pages.mts, axStart): Chromium says nothing of changes the page
// makes by itself (a message appearing, a list filling in). At most once
// every AX_DIRTY_MS, and not at all otherwise.
const AX_DIRTY_MS = 250;
/** @type {MutationObserver | null} */
let axWatch = null;
let axQueued = false;

function axDirty() {
  if (axQueued) return;
  axQueued = true;
  setTimeout(() => {
    axQueued = false;
    if (axWatch) ipcRenderer.send('offscreen:ax-dirty');
  }, AX_DIRTY_MS);
}

ipcRenderer.on('offscreen:ax-watch', (_event, on) => {
  axWatch?.disconnect();
  axWatch = null;
  if (on !== true) return;
  axWatch = new MutationObserver(axDirty);
  axWatch.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
});

// A page Din draws itself has no tooltips of its own (Chromium leaves them
// to a window it doesn't have), so each frame says what the pointer's
// tooltip is when it changes: the nearest `title` (an SVG element's
// <title>), or none. The desktop shows it by the pointer
// (src/platform/pageTooltip.ts); main passes it on for those pages only.
const TOOLTIP_MAX = 1024;
let tooltip = '';

/**
 * The tooltip of what's under the pointer, as Chrome finds it.
 * @param {EventTarget | null} target
 */
function tooltipOf(target) {
  for (let el = target instanceof Element ? target : null; el; el = el.parentElement ?? (el.getRootNode() instanceof ShadowRoot ? /** @type {ShadowRoot} */ (el.getRootNode()).host : null)) {
    if (el instanceof SVGElement) {
      const title = [...el.children].find((child) => child instanceof SVGTitleElement);
      if (title) return title.textContent ?? '';
    } else if (el.hasAttribute('title')) {
      return el.getAttribute('title') ?? '';
    }
  }
  return '';
}

/** @param {string} text */
function reportTooltip(text) {
  const next = text.slice(0, TOOLTIP_MAX);
  if (next === tooltip) return;
  tooltip = next;
  ipcRenderer.send('offscreen:tooltip', next);
}

document.addEventListener('mouseover', (e) => reportTooltip(tooltipOf(e.composedPath()[0] ?? e.target)), { capture: true, passive: true });
document.addEventListener('mouseout', (e) => {
  if (!e.relatedTarget) reportTooltip('');
}, { capture: true, passive: true });
for (const type of ['mousedown', 'keydown', 'wheel']) {
  document.addEventListener(type, () => reportTooltip(''), { capture: true, passive: true });
}

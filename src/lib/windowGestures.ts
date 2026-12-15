import { WINDOW_GESTURE_ATTR } from '@/shared/liquidGlass';

/**
 * Which windows are mid-gesture: being dragged or resized, wobbling, or
 * playing a genie or maximize animation. Those paint through CSS transforms
 * and commit their geometry only when they finish, so the window manager's
 * rects say nothing about where they are on screen until then. The desktop
 * reads this so a window it's hiding behind one of them (see WindowStack's
 * covered windows) shows again the moment the one above starts to move.
 * The root's data-window-gesture tells liquid glass's light (liquidGlass.ts)
 * to hold still meanwhile.
 *
 * A set of ids rather than a counter: a gesture may end more than once (a
 * snap drop ends the drag, then its FLIP), and ending one twice is harmless.
 */
let moving: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

function update(next: ReadonlySet<string>): void {
  moving = next;
  document.documentElement.toggleAttribute(WINDOW_GESTURE_ATTR, next.size > 0);
  for (const listener of listeners) listener();
}

/** A window's gesture began. */
export function beginWindowGesture(id: string): void {
  if (moving.has(id)) return;
  update(new Set(moving).add(id));
}

/** A window's gesture ended (or it went away mid-gesture). */
export function endWindowGesture(id: string): void {
  if (!moving.has(id)) return;
  const next = new Set(moving);
  next.delete(id);
  update(next);
  // Whatever held the pointer for it is done with it too.
  if (next.size === 0) releaseWindowPointer();
}

/** The ids of the windows mid-gesture. */
export function movingWindows(): ReadonlySet<string> {
  return moving;
}

/** Called after the windows mid-gesture change; returns the unsubscribe. */
export function subscribeMovingWindows(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** On the root while a window gesture holds the pointer (holdWindowPointer). */
const POINTER_HELD_ATTR = 'data-window-pointer';
/** On the element holding it, the one thing still hit-tested meanwhile. */
const POINTER_HOLDER_ATTR = 'data-pointer-holder';

/** The element holding the pointer for a window gesture, and how to let it go. */
let held: { el: HTMLElement; release: () => void } | null = null;

/**
 * Capture the pointer on `el` for a window gesture (a drag by the title bar,
 * a resize), and until it's let go hit-test nothing else on the desktop
 * (index.css). Under a window carried at the pointer's speed, the pointer
 * crossed a new element most frames, and every :hover it left or entered
 * was a style recalc of that element and what's in it: half the main
 * thread's work per frame of a drag. Events go to `el` either way, and so
 * does the cursor's shape, which it alone still decides.
 *
 * With nothing else hit-tested, a hold that outlived its gesture would leave
 * the whole desktop unclickable, so it's let go by whatever ends a gesture:
 * `el` losing the capture, the pointer coming up or being cancelled anywhere
 * (the document hears those, and a lost capture, when `el` has left the
 * page mid-gesture and can't), and the last window gesture ending.
 */
export function holdWindowPointer(el: HTMLElement, pointerId: number): void {
  el.setPointerCapture(pointerId);
  held?.release();
  const root = document.documentElement;
  const events = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
  const release = () => {
    if (held?.el !== el) return;
    held = null;
    el.removeAttribute(POINTER_HOLDER_ATTR);
    root.removeAttribute(POINTER_HELD_ATTR);
    el.removeEventListener('lostpointercapture', release);
    for (const type of events) document.removeEventListener(type, release, true);
  };
  held = { el, release };
  el.setAttribute(POINTER_HOLDER_ATTR, '');
  root.setAttribute(POINTER_HELD_ATTR, '');
  el.addEventListener('lostpointercapture', release);
  for (const type of events) document.addEventListener(type, release, true);
}

/** Let go of a window gesture's hold on the pointer, if there is one. */
export function releaseWindowPointer(): void {
  held?.release();
}

/**
 * A page's tooltip (its `title`), for a page Din draws itself
 * (offscreenPage.ts): Chromium shows tooltips only in a window of the
 * page's own, which an offscreen page doesn't have. The page's frames say
 * what's under the pointer (electron/ime-preload.cjs); this shows it by
 * the pointer as Chrome does: after the pointer rests a moment, then at
 * once for the next one, until the pointer leaves, presses or types.
 *
 * One for the desktop, in the top layer (a popover), so neither the
 * window's edge nor anything over the page cuts it off. Styled as Din's
 * own tooltips (components/ui/tooltip.tsx).
 */

/** How long the pointer rests before a tooltip shows, as Chrome. */
const SHOW_DELAY_MS = 500;
/** How long a tooltip shows by itself, as Chrome. */
const HIDE_AFTER_MS = 10_000;
/** Below and right of the pointer's tip, clear of the cursor. */
const OFFSET = { x: 4, y: 20 };

let tip: HTMLDivElement | null = null;
/** The page whose tooltip is showing, or waiting to. */
let owner: object | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
/** One has shown since the pointer came to this page: the next shows at once. */
let warm = false;

function element(): HTMLDivElement {
  if (tip?.isConnected) return tip;
  tip = document.createElement('div');
  tip.setAttribute('popover', 'manual');
  tip.setAttribute('role', 'tooltip');
  tip.className =
    'pointer-events-none m-0 max-w-md overflow-hidden rounded-md border-0 bg-foreground px-3 py-1.5 text-xs whitespace-pre-wrap break-words text-background shadow-md';
  // Placed by hand, not the popover's default centering.
  Object.assign(tip.style, { position: 'fixed', inset: 'auto', left: '0px', top: '0px' });
  document.body.append(tip);
  return tip;
}

function clearTimers(): void {
  if (showTimer !== null) clearTimeout(showTimer);
  if (hideTimer !== null) clearTimeout(hideTimer);
  showTimer = hideTimer = null;
}

/** Put it by the pointer, kept on the screen. */
function place(el: HTMLDivElement, at: { x: number; y: number }): void {
  const width = el.offsetWidth;
  const height = el.offsetHeight;
  let left = at.x + OFFSET.x;
  let top = at.y + OFFSET.y;
  if (left + width > innerWidth) left = Math.max(0, innerWidth - width);
  // No room below: above the pointer instead.
  if (top + height > innerHeight) top = Math.max(0, at.y - height - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

/**
 * The page `from` says its tooltip is now `text` (empty: none), with the
 * pointer `at` (viewport pixels).
 */
export function setPageTooltip(from: object, text: string, at: { x: number; y: number }): void {
  if (owner !== from) warm = false;
  owner = from;
  clearTimers();
  if (!text.trim()) {
    hide();
    return;
  }
  const show = () => {
    const el = element();
    el.textContent = text;
    if (!el.matches(':popover-open')) el.showPopover();
    place(el, at);
    warm = true;
    hideTimer = setTimeout(() => hidePageTooltip(from), HIDE_AFTER_MS);
  };
  if (warm && tip?.matches(':popover-open')) show();
  else showTimer = setTimeout(show, SHOW_DELAY_MS);
}

function hide(): void {
  if (tip?.matches(':popover-open')) tip.hidePopover();
}

/** The pointer left the page `from`, or it went away: its tooltip goes, and the next waits again. */
export function hidePageTooltip(from: object): void {
  if (owner !== from) return;
  clearTimers();
  hide();
  owner = null;
  warm = false;
}

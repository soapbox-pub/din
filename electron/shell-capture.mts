// While Din's whole window is captured as "the screen", the desktop covers
// the Assistant's area.
//
// A page sharing the entire screen gets what the display shows, from
// din-shell (screen-source.mts). Where that can't be had, it gets a capture
// of the shell's own frame (screen-share.mts), which is Din's whole window:
// where din-shell runs it on past the displays for the Assistant's windows
// (DIN_ASSISTANT_AREA in main.mts), whatever the Assistant has open there
// would go into the video too, beside the user's screen. So the desktop
// draws an opaque cover over that area for as long as the window is
// captured: told before the capture's first frame, and told again once
// nothing captures the window any more. (Studio's capture of the frame is
// cropped to the primary display by Studio itself, and needs none.)
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import type { WebContents } from 'electron';

/** How often to look whether the window is still captured. */
const POLL_MS = 500;
/** How long a capture that was handed out has to begin before it's taken as never begun. */
const START_GRACE_MS = 15_000;

let notify: ((captured: boolean) => void) | null = null;
let timer: NodeJS.Timeout | null = null;
let covered = false;

function set(captured: boolean): void {
  if (covered === captured) return;
  covered = captured;
  notify?.(captured);
}

/** Main's sender to the desktop (monitors:captured). */
export function onShellCapture(send: (captured: boolean) => void): void {
  notify = send;
}

/** Whether the desktop's covering the Assistant's area now, for a desktop that (re)loads. */
export function shellCaptured(): boolean {
  return covered;
}

/**
 * Call before handing a capture of the shell's frame out: the cover goes up
 * at once, and comes down once the window has been captured and isn't any
 * more (or the capture never began).
 */
export function shellCaptureStarting(shell: WebContents): void {
  set(true);
  if (timer) clearInterval(timer);
  const since = Date.now();
  let began = false;
  timer = setInterval(() => {
    if (!shell.isDestroyed() && shell.isBeingCaptured()) {
      began = true;
      return;
    }
    if (!shell.isDestroyed() && !began && Date.now() - since < START_GRACE_MS) return;
    if (timer) clearInterval(timer);
    timer = null;
    set(false);
  }, POLL_MS);
}

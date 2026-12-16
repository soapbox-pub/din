// The screen, as the displays show it, for a page sharing the entire screen
// or an app recording it.
//
// Din's window isn't the screen: din-shell runs it on past the displays for
// the Assistant's windows (DIN_ASSISTANT_AREA in main.mts), and native apps'
// windows are din-shell's to draw, not Din's. So "the screen" comes from
// din-shell itself: xdg-desktop-portal's ScreenCast, served by
// xdg-desktop-portal-wlr from din-shell's screencopy (os/configuration.nix),
// which Chromium reaches through desktopCapturer and PipeWire.
//
// The portal's chooser (din-screencast-choice, also there) shares a display
// only when Din is asking for that one: while it asks, this leaves a note in
// the runtime directory naming the output, good for a few seconds at most
// and taken away once the answer's in.
// Anything else on the session bus asking the portal (a Flatpak) finds no
// note and is refused, as it was before there was a ScreenCast portal.
//
// Where there's no such portal (the windowed dev shell, another compositor,
// a DinOS from before it), there's no source, and the caller falls back to
// Din's own window (shell-capture.mts).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs/promises';
import path from 'node:path';
import { desktopCapturer, type DesktopCapturerSource } from 'electron';

/** How long a note stands: the portal's chooser runs as Chromium asks for the source. */
const NOTE_SECONDS = 15;
/** How long the portal gets to answer before it's taken as absent. */
const SOURCES_TIMEOUT_MS = 8000;
/** What an output's name may be (eDP-1, HDMI-A-1, DP-3): nothing that could break the note's line. */
const OUTPUT_NAME = /^[\w.-]{1,64}$/;

/** The note the portal's chooser reads (os/configuration.nix, din-screencast-choice). */
function notePath(): string | null {
  const dir = process.env.XDG_RUNTIME_DIR;
  return dir ? path.join(dir, 'din', 'screencast-choice') : null;
}

/** One request at a time: each note names one display. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * The video of the display named `output` (wl_output's name), from the
 * displays themselves, or null where they can't be had that way.
 */
export function displayVideo(output: string): Promise<DesktopCapturerSource | null> {
  const run = queue.then(() => askPortal(output), () => askPortal(output));
  queue = run.catch(() => {});
  return run;
}

async function askPortal(output: string): Promise<DesktopCapturerSource | null> {
  // Only under din-shell, whose portal this is.
  if (process.env.WAYLAND_DISPLAY !== 'din-shell' || !OUTPUT_NAME.test(output)) return null;
  const note = notePath();
  if (!note) return null;
  try {
    await fs.mkdir(path.dirname(note), { recursive: true, mode: 0o700 });
    const until = Math.floor(Date.now() / 1000) + NOTE_SECONDS;
    await fs.writeFile(note, `${until} ${output}\n`, { mode: 0o600 });
  } catch {
    return null;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    const sources = await Promise.race([
      desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SOURCES_TIMEOUT_MS);
      }),
    ]);
    return sources?.[0] ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    // Its choice is made: the stream Chromium opens with the source restores
    // that session's display without asking again, and a note left lying
    // would let whatever asked next have the screen too.
    await fs.rm(note, { force: true }).catch(() => {});
  }
}

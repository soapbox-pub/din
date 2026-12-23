// What kind of thing a WebContents is, for the modules that treat the
// desktop's guests (apps, widgets, web pages) differently from everything
// else. A guest is the desktop's <webview>, or an offscreen page
// (offscreen-pages.mts): a page rendered out of any window, whose frames the
// desktop draws and whose input it sends, so that it never holds the
// keyboard. Both are "guests" here; only getType() tells them apart, and
// nothing else should ask it.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

/** The offscreen pages' WebContents ids, while they live. */
const offscreenIds = new Set<number>();
/** Set while an offscreen page's WebContents is being made (web-contents-created runs inside). */
let makingOffscreen = false;

/**
 * Make an offscreen page: `make` constructs it, and every 'web-contents-created'
 * handler running meanwhile already sees it as a guest.
 */
export function makingOffscreenGuest<T extends { webContents: Electron.WebContents }>(make: () => T): T {
  makingOffscreen = true;
  try {
    const made = make();
    const contents = made.webContents;
    offscreenIds.add(contents.id);
    contents.once('destroyed', () => offscreenIds.delete(contents.id));
    return made;
  } finally {
    makingOffscreen = false;
  }
}

/**
 * The WebContents being made right now (in 'web-contents-created') is an
 * offscreen page's. Electron calls every offscreen window's 'offscreen', ours
 * or not, so it takes being made here too.
 */
function beingMadeOffscreen(contents: Electron.WebContents): boolean {
  return makingOffscreen && contents.getType() === 'offscreen' && !offscreenIds.has(contents.id);
}

/** Whether a WebContents is an offscreen page (offscreen-pages.mts). */
export function isOffscreenGuest(contents: Electron.WebContents): boolean {
  return offscreenIds.has(contents.id) || beingMadeOffscreen(contents);
}

/** Whether a WebContents is one of the desktop's guests: a <webview>, or an offscreen page. */
export function isGuest(contents: Electron.WebContents): boolean {
  return contents.getType() === 'webview' || isOffscreenGuest(contents);
}

/** The shell's WebContents, for the offscreen pages, which have no host of their own. */
let shell: () => Electron.WebContents | null = () => null;

/** Tell this module where the shell is (main.mts, once). */
export function setGuestShell(get: () => Electron.WebContents | null): void {
  shell = get;
}

/**
 * The WebContents a guest is shown in: a <webview>'s embedder, or the shell
 * for an offscreen page, which the shell draws. Null for anything else.
 */
export function guestHost(contents: Electron.WebContents): Electron.WebContents | null {
  if (contents.getType() === 'webview') return contents.hostWebContents ?? null;
  return isOffscreenGuest(contents) ? shell() : null;
}

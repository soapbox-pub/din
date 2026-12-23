// Full screen for a frame inside a page in one of the shell's <webview>s: an
// embedded YouTube or Twitch player, a video in an app's preview frame.
//
// A page going full screen makes its <webview>'s frame in the shell full
// screen too, which PageFullscreenHost.tsx then fits to its monitor. Electron
// does that only when the page's top document asks (its
// webview_fullscreen.patch looks at the frame asking, not at the page the
// frame is in), so a frame inside the page went full screen inside the
// page's window, under its title bar, the menu bar and the Dock. Once the
// page is full screen Electron tells the shell it is too, and a request of
// the shell's own after that waits forever for a change that never comes.
//
// So a frame's request is held at its permission, which Electron asks before
// anything else: the shell puts the page's frame in full screen first, as a
// user gesture (from here, it's as if the user had clicked), and the page
// goes full screen inside it once that's done.

/** How long a frame's request waits on the shell before going ahead anyway. */
const SHELL_WAIT_MS = 1000;

/**
 * Before a frame inside a shell guest's page is let into full screen, put
 * the guest's frame in the shell into full screen. Settles once it is, or
 * at once for a page's top document, which Electron already handles.
 */
export async function fullscreenGuestFrame(
  shell: Electron.WebContents | null | undefined,
  guest: Electron.WebContents | null | undefined,
  details: { isMainFrame: boolean },
): Promise<void> {
  if (details.isMainFrame || !shell || shell.isDestroyed() || !guest || guest.hostWebContents?.id !== shell.id) return;
  const entered = shell
    .executeJavaScript(
      `(() => {
        const host = [...document.querySelectorAll('webview')].find((el) => {
          try { return el.getWebContentsId() === ${guest.id}; } catch { return false; }
        });
        const frame = host?.shadowRoot?.querySelector('iframe');
        if (!frame || frame.matches(':fullscreen')) return;
        return frame.requestFullscreen().catch(() => {});
      })()`,
      true,
    )
    .catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([entered, new Promise((resolve) => (timer = setTimeout(resolve, SHELL_WAIT_MS)))]);
  clearTimeout(timer);
}

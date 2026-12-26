// @ts-check
// Session preload for web pages - browser tabs (private and Tor ones too) and
// installed web apps - keeping window.outerWidth and outerHeight within the
// screen the page is on.
//
// Din's window spans every display, and the Assistant's area past them, and
// Chromium gives a page in it that window's size: with an AirPlay display
// above a laptop's, a browser window of 3200x2280 on a screen of 1920x1200.
// YouTube's check that it's playing in a real browser turns such a page
// away, and stops sending the video: some 45 seconds in, "Something went
// wrong. Refresh or try again later." (ump.spsrejectfailure). It let 3200x1200
// through, the same screen's with one display, so it came with the AirPlay
// display and went with it. No browser window is larger than its screen, so
// a page is told the screen's size at most, which in full screen is the
// monitor's (pageFullscreen:fit in main.mts).
//
// Registered with session.registerPreloadScript in main.mts, so it runs
// alongside each guest's own preload, in every frame of web pages.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { contextBridge } = require('electron');

/** Runs in the page's world. */
function fitWindowSize() {
  /**
   * @param {'outerWidth' | 'outerHeight'} name
   * @param {'width' | 'height'} side
   */
  const fit = (name, side) => {
    const own = Object.getOwnPropertyDescriptor(window, name);
    if (!own?.get || !own.configurable) return;
    // Chromium's own getter, asked each time: the window, the screen and
    // full screen all change under a page.
    const get = new Proxy(own.get, {
      apply: (target, self, args) => Math.min(Reflect.apply(target, self, args), screen[side]),
    });
    Object.defineProperty(window, name, { ...own, get });
  };
  fit('outerWidth', 'width');
  fit('outerHeight', 'height');
}

if (/^(https?|nsite):$/.test(location.protocol)) {
  contextBridge.executeInMainWorld({ func: fitWindowSize });
}

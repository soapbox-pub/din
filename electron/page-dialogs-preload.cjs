// @ts-check
// Session preload for web pages - browser tabs (private and Tor ones too) and
// installed web apps - giving them an alert(), confirm() and prompt() that
// Din draws over the tab (see electron/page-dialogs.mts) in place of
// Electron's, which open a native GTK message box outside Din (or, for
// prompt(), nothing at all).
//
// Each asks the main process over synchronous IPC, so the page waits for the
// answer as it would behind a real dialog. Preloads don't run in about:blank
// frames, so their windows get the same functions as the page reaches them,
// as print-preload.cjs does for print().
//
// Registered with session.registerPreloadScript in main.mts, so it runs
// alongside each guest's own preload, in every frame.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Runs in the page's world.
 * @param {(type: 'alert' | 'confirm' | 'prompt', message: string, defaultValue: string) => { ok: boolean, value: string | null }} ask
 */
function installDialogs(ask) {
  /**
   * The functions each window was given. A frame's window object outlives
   * its navigations, each new document with Chromium's own functions again,
   * so it's patched again once they're no longer ours.
   * @type {WeakMap<Window, { alert: (message?: unknown) => void }>}
   */
  const patched = new WeakMap();

  // As WebIDL converts the arguments: an optional one left undefined is "",
  // and a Symbol throws, as it does natively.
  /** @param {unknown} value */
  const text = (value) => (value === undefined ? '' : `${/** @type {string} */ (value)}`);

  const functions = {
    /** @param {unknown} [message] */
    alert(message) {
      // alert(undefined) says "undefined"; only alert() says nothing.
      ask('alert', arguments.length > 0 ? `${/** @type {string} */ (message)}` : '', '');
    },
    /** @param {unknown} [message] */
    confirm(message) {
      return ask('confirm', text(message), '').ok;
    },
    /** @param {unknown} [message] @param {unknown} [defaultValue] */
    prompt(message, defaultValue) {
      const answer = ask('prompt', text(message), text(defaultValue));
      return answer.ok ? (answer.value ?? '') : null;
    },
  };

  /** @param {Window | null} win */
  const patch = (win) => {
    if (!win) return;
    try {
      const mine = patched.get(win);
      if (mine && win.alert === mine.alert) return;
      for (const [name, fn] of Object.entries(functions)) {
        Object.defineProperty(win, name, { value: fn, writable: true, configurable: true, enumerable: true });
      }
      patched.set(win, functions);
    } catch {
      // Another origin's frame: its own copy of this preload sees to it.
    }
  };

  patch(window);

  const proto = HTMLIFrameElement.prototype;
  const contentWindow = Object.getOwnPropertyDescriptor(proto, 'contentWindow');
  const contentDocument = Object.getOwnPropertyDescriptor(proto, 'contentDocument');
  if (contentWindow?.get) {
    const get = contentWindow.get;
    Object.defineProperty(proto, 'contentWindow', {
      ...contentWindow,
      get() {
        const win = get.call(this);
        patch(win);
        return win;
      },
    });
  }
  if (contentDocument?.get) {
    const get = contentDocument.get;
    Object.defineProperty(proto, 'contentDocument', {
      ...contentDocument,
      get() {
        const doc = get.call(this);
        if (doc) patch(doc.defaultView);
        return doc;
      },
    });
  }
}

if (/^(https?|nsite|file|about|blob|data):$/.test(location.protocol)) {
  contextBridge.executeInMainWorld({
    func: installDialogs,
    args: [
      /**
       * @param {'alert' | 'confirm' | 'prompt'} type
       * @param {string} message
       * @param {string} defaultValue
       */
      (type, message, defaultValue) => {
        const answer = ipcRenderer.sendSync('page-dialog:open', type, message, defaultValue);
        return answer && typeof answer.ok === 'boolean' ? answer : { ok: false, value: null };
      },
    ],
  });
}

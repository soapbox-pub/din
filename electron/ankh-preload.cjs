// @ts-check
// Session preload giving web pages window.ankh, the signer of the user's Ankh
// accounts (Ankh's spec 14 §5.2): browser tabs (not private ones), installed
// web apps and nsites, and their service workers as self.ankh. It's made and
// registered as window.nostr is: nostr-preload.cjs says how, and why Din's
// can't be replaced by a page or an extension.
//
// The provider holds no keys and decides nothing. main (ankh-provider.mts)
// establishes who is asking, and the desktop (AnkhBridgeHost) asks the user.
//
// Stays plain CommonJS (.cjs): sandboxed preloads run through Electron's own
// loader, which does not support ESM or TypeScript - typed via JSDoc instead.

const { contextBridge, ipcRenderer } = require('electron');

/**
 * Runs in the page's world: everything it needs comes in through `bridge`.
 *
 * @param {{
 *   call: (method: string, params: string, userActivated: boolean) => Promise<{ result?: unknown, error?: { code: string, message?: string, key?: string } }>,
 * }} bridge
 */
function installAnkh(bridge) {
  // A worker's preload can't see its scope, so it checks here (main checks
  // every call's anyway).
  const where = globalThis.location;
  const secure = /^(https|nsite):$/.test(where.protocol) || (where.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(where.hostname));
  if (!secure) return;

  // One call at a time, in order: a page that fires off ten signatures gets
  // ten questions in a row, not ten at once.
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();

  /** @param {{ code: string, message?: string, key?: string }} error */
  const failure = (error) => Object.assign(new Error(error.message), error);

  /** @param {{ method: string, params: object }} request */
  const signer = async (request) => {
    // Read now, before waiting in line: whether the page was just clicked is
    // only true for a moment.
    const activated = Boolean(globalThis.navigator.userActivation && globalThis.navigator.userActivation.isActive);
    /** @type {string | undefined} */
    let params;
    let method;
    try {
      ({ method } = request);
      params = JSON.stringify(request.params);
    } catch {
      // Said below.
    }
    if (typeof method !== 'string' || params === undefined) {
      throw failure({ code: 'invalid', message: 'a request has a method, a string, and params, an object' });
    }
    const [name, text] = [method, params];
    const run = () =>
      bridge.call(name, text, activated).then((answer) => {
        if (answer.error) throw failure(answer.error);
        return answer.result;
      });
    const result = tail.then(run, run);
    tail = result.catch(() => undefined);
    return result;
  };

  Object.defineProperty(globalThis, 'ankh', { value: Object.freeze({ signer }), writable: false, configurable: false, enumerable: true });
}

/**
 * @param {string} method
 * @param {string} params
 * @param {boolean} userActivated
 */
const invoke = (method, params, userActivated) => ipcRenderer.invoke('ankh-bridge:call', { method, params, userActivated });

if (typeof window === 'undefined') {
  contextBridge.executeInMainWorld({
    func: installAnkh,
    args: [
      {
        // A worker that starts before main has seen it gets "no handler":
        // once more after a beat.
        call: /** @param {string} method @param {string} params */ (method, params) =>
          invoke(method, params, false).catch(async () => {
            await new Promise((resolve) => setTimeout(resolve, 200));
            return invoke(method, params, false).catch(() => ({ error: { code: 'unavailable', message: 'Din is unavailable' } }));
          }),
      },
    ],
  });
} else {
  // Top documents of secure web pages only, as with window.nostr.
  const isLocalhost = location.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  if (window.top === window.self && (/^(https|nsite):$/.test(location.protocol) || isLocalhost)) {
    contextBridge.executeInMainWorld({ func: installAnkh, args: [{ call: invoke }] });
  }
}

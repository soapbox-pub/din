// ---------------------------------------------------------------------------
// HTTP authentication for browser tabs (and installed web apps' windows).
//
// A server (or a proxy) that answers 401/407 with a Basic or Digest challenge
// fires Electron's 'login', and Electron cancels it unless someone answers,
// which left the page showing the server's bare "401 Unauthorized". Chrome
// asks in a dialog that holds the whole window. Din asks in the tab itself
// instead (src/components/desktop/apps/SignInPage.tsx), over the page, so the
// user can still switch tabs, close this one, or go somewhere else.
//
// The request waits, as it would behind Chrome's dialog, until the user signs
// in. There's no Cancel: whatever takes the tab elsewhere (a new navigation,
// a reload, Stop, closing it) drops the prompt and cancels the request, the
// same as leaving a page that's still loading.
//
// Requests for the same server and realm while one is asking share its
// answer (a page's images behind the same login), so the user signs in once.
// The credentials go straight to Chromium, which keeps them for the session
// as it does Chrome's; Din never stores them.
// ---------------------------------------------------------------------------

import { app, ipcMain, webContents } from 'electron';

/** What the tab's sign-in page shows (src/lib/browser.ts, HttpAuthPrompt). */
export interface HttpAuthPrompt {
  id: number;
  wcId: number;
  /** The address that asked. */
  url: string;
  /** The server (or proxy) asking, as host or host:port. */
  host: string;
  /** What the server calls the protected area, as it sent it (untrusted). */
  realm: string;
  /** 'basic', 'digest', ... */
  scheme: string;
  isProxy: boolean;
  /** Plain http, so a Basic password would cross the network readable. */
  insecure: boolean;
  /** The last try was turned down. */
  retry: boolean;
}

type Answer = (username?: string, password?: string) => void;

interface Pending {
  prompt: HttpAuthPrompt;
  key: string;
  callbacks: Answer[];
  detach: () => void;
}

/** Prompts waiting for an answer, by id. */
const pending = new Map<number, Pending>();
let nextId = 1;

/** The longest field Din passes on; a real username or password is far shorter. */
const MAX_FIELD = 4096;

let sendToShell: (channel: string, payload?: unknown) => void = () => {};

function defaultPort(url: string): number | null {
  if (/^https:/i.test(url)) return 443;
  if (/^http:/i.test(url)) return 80;
  return null;
}

/** The prompt showing on a guest, if any. Only one shows at a time. */
function promptOf(wcId: number): Pending | undefined {
  for (const p of pending.values()) if (p.prompt.wcId === wcId) return p;
  return undefined;
}

/**
 * Finish a prompt: answer (or, with no credentials, cancel) every request
 * waiting on it and take its page down. Answering a request Chromium has
 * already dropped does nothing.
 */
function settle(p: Pending, username?: string, password?: string): void {
  if (pending.get(p.prompt.id) !== p) return;
  pending.delete(p.prompt.id);
  p.detach();
  for (const callback of p.callbacks) {
    try {
      if (username === undefined) callback();
      else callback(username, password ?? '');
    } catch {
      // The request is gone already.
    }
  }
  sendToShell('browser:httpAuth', { wcId: p.prompt.wcId, prompt: null });
  // Another challenge on the same guest (a different realm) waited behind it.
  const next = promptOf(p.prompt.wcId);
  if (next) sendToShell('browser:httpAuth', { wcId: next.prompt.wcId, prompt: next.prompt });
}

/**
 * Drop a prompt when its guest goes somewhere else or closes, and, for a
 * navigation's, when it stops loading (Stop): the request it held is gone.
 * A page's own request (a fetch) can ask after the page has loaded, so only
 * leaving the page drops that one.
 */
function watch(contents: Electron.WebContents, p: Pending, navigation: boolean): () => void {
  const onStart = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (details.isMainFrame && !details.isSameDocument) settle(p);
  };
  const onStop = () => settle(p);
  contents.on('did-start-navigation', onStart);
  if (navigation) contents.on('did-stop-loading', onStop);
  contents.once('destroyed', onStop);
  return () => {
    if (contents.isDestroyed()) return;
    contents.off('did-start-navigation', onStart);
    contents.off('did-stop-loading', onStop);
    contents.off('destroyed', onStop);
  };
}

export function setupHttpAuth(options: {
  /** Whether a guest asks here: a browser tab or an installed web app's window. */
  isGuest: (contents: Electron.WebContents) => boolean;
  assertShellSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  sendToShell = options.sendToShell;
  const { assertShellSender, isGuest } = options;

  app.on('login', (event, contents, details, authInfo, callback) => {
    // Anything else (the shell, built-in apps, the Assistant's pages) is
    // left as Electron leaves it: cancelled.
    if (!contents || contents.isDestroyed() || !isGuest(contents)) return;
    event.preventDefault();

    const port = authInfo.port && authInfo.port !== defaultPort(details.url) ? `:${authInfo.port}` : '';
    const host = `${authInfo.host}${port}`;
    const key = `${authInfo.isProxy ? 'proxy' : 'server'}\u0000${host}\u0000${authInfo.scheme}\u0000${authInfo.realm}`;
    const wcId = contents.id;

    // The same login is already being asked for on this guest: wait for it.
    for (const p of pending.values()) {
      if (p.prompt.wcId === wcId && p.key === key) {
        p.callbacks.push(callback);
        return;
      }
    }

    const showing = promptOf(wcId);
    let insecure = false;
    try {
      insecure = !authInfo.isProxy && new URL(details.url).protocol === 'http:' && authInfo.scheme.toLowerCase() === 'basic';
    } catch {
      // An address Chromium sent is a URL; if not, say nothing of it.
    }
    const prompt: HttpAuthPrompt = {
      id: nextId++,
      wcId,
      url: details.url,
      host,
      realm: authInfo.realm.slice(0, 200),
      scheme: authInfo.scheme.toLowerCase(),
      isProxy: authInfo.isProxy,
      insecure,
      retry: !details.firstAuthAttempt,
    };
    const entry: Pending = { prompt, key, callbacks: [callback], detach: () => {} };
    entry.detach = watch(contents, entry, details.isRequestForNavigation);
    pending.set(prompt.id, entry);
    // A second realm on one guest waits until the first is settled.
    if (!showing) sendToShell('browser:httpAuth', { wcId, prompt });
  });

  // What the tab shows now, for a page that mounts after the prompt arrived.
  ipcMain.handle('browser:httpAuthOf', (event, wcId: unknown) => {
    assertShellSender(event);
    return typeof wcId === 'number' ? (promptOf(wcId)?.prompt ?? null) : null;
  });

  // The user signed in.
  ipcMain.handle('browser:httpAuthAnswer', (event, id: unknown, username: unknown, password: unknown) => {
    assertShellSender(event);
    if (typeof id !== 'number' || typeof username !== 'string' || typeof password !== 'string') {
      throw new Error('Invalid sign-in');
    }
    if (username.length > MAX_FIELD || password.length > MAX_FIELD) throw new Error('Invalid sign-in');
    const p = pending.get(id);
    if (!p) throw new Error('Nothing is asking to sign in');
    const contents = webContents.fromId(p.prompt.wcId);
    if (!contents || contents.isDestroyed()) {
      settle(p);
      throw new Error('Nothing is asking to sign in');
    }
    settle(p, username, password);
  });
}

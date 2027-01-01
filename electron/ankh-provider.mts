// Carries what sites ask of window.ankh (ankh-preload.cjs) to the desktop and
// the answers back, as main.mts does for window.nostr. What a site may do, and
// asking the user, are the desktop's (AnkhBridgeHost). This side establishes
// who is asking, from the calling frame or the worker's scope, never from what
// the page says.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { ipcMain } from 'electron';

/** What a page gets: a result, or an error of Ankh's (spec 14 §2.2). */
type Answer = { result: unknown } | { error: { code: string; message?: string; key?: string } };

type Source = 'tab' | 'app' | 'worker';

interface Options {
  /** Who a page's call is from, or null if it may not make one. */
  callerOf: (event: Electron.IpcMainInvokeEvent) => { origin: string; source: Source } | null;
  /** Whether the user pressed something in it a moment ago, as main saw. */
  justPressed: (contents: Electron.WebContents) => boolean;
  isShellSender: (event: Electron.IpcMainEvent) => boolean;
  sendToShell: (channel: string, payload?: unknown) => void;
}

/** More than the 262,144 bytes that every signer takes (spec 14 §2.1), as Nostr's events may be longer. */
const MAX_REQUEST_LENGTH = 1_048_576;
/** Long enough for a prompt to wait in a background tab or window. */
const TIMEOUT_MS = 10 * 60_000;
/** What one page or worker may have waiting. Its own preload sends one at a time. */
const MAX_WAITING = 64;

const fail = (code: string, message: string): Answer => ({ error: { code, message } });

let options: Options | null = null;
let nextId = 1;
const waiting = new Map<number, { wcId: number | null; origin: string; settle: (answer: Answer) => void }>();

function relay(origin: string, source: Source, wcId: number | null, userActivated: boolean, payload: unknown): Promise<Answer> | Answer {
  const { method, params } = (payload ?? {}) as { method?: unknown; params?: unknown };
  if (typeof method !== 'string' || typeof params !== 'string') return fail('invalid', 'not a request');
  if (params.length > MAX_REQUEST_LENGTH) return fail('invalid', `a request has at most ${MAX_REQUEST_LENGTH} bytes`);
  const { sendToShell } = options!;
  if ([...waiting.values()].filter((w) => w.wcId === wcId && w.origin === origin).length >= MAX_WAITING) return fail('unavailable', 'too many requests at once');
  return new Promise((resolve) => {
    const requestId = nextId++;
    const timer = setTimeout(() => {
      sendToShell('ankh-bridge:cancel', requestId);
      settle(fail('not-allowed', 'nobody answered'));
    }, TIMEOUT_MS);
    const settle = (answer: Answer) => {
      clearTimeout(timer);
      waiting.delete(requestId);
      resolve(answer);
    };
    waiting.set(requestId, { wcId, origin, settle });
    sendToShell('ankh-bridge:request', { requestId, origin, source, wcId, userActivated, method, params });
  });
}

/** Answers a website's service worker. `originOf` reads the origin from its scope, or gives null if it gets no signer. */
export function attachAnkhWorker(worker: Electron.ServiceWorkerMain, originOf: (event: Electron.IpcMainServiceWorkerInvokeEvent) => string | null): void {
  try {
    worker.ipc.handle('ankh-bridge:call', (event, payload) => {
      const origin = originOf(event);
      return origin ? relay(origin, 'worker', null, false, payload) : fail('not-allowed', 'Ankh is not available here');
    });
  } catch {
    // Already wired (a second handle() for the same worker throws).
  }
}

/** Fails what a page was waiting for, as it's gone. */
export function cancelAnkhRequestsFor(wcId: number): void {
  for (const [requestId, { wcId: asker, settle }] of waiting) {
    if (asker !== wcId) continue;
    options?.sendToShell('ankh-bridge:cancel', requestId);
    settle(fail('not-allowed', 'the page was closed'));
  }
  options?.sendToShell('ankh-bridge:page-changed', wcId);
}

export function registerAnkhProvider(given: Options): void {
  options = given;
  ipcMain.handle('ankh-bridge:call', (event, payload) => {
    const caller = given.callerOf(event);
    if (!caller) return fail('not-allowed', 'Ankh is not available here');
    const activated = Boolean((payload as { userActivated?: unknown } | null)?.userActivated) && given.justPressed(event.sender);
    return relay(caller.origin, caller.source, event.sender.id, activated, payload);
  });
  ipcMain.on('ankh-bridge:response', (event, requestId: number, answer: Answer) => {
    if (given.isShellSender(event)) waiting.get(requestId)?.settle(answer);
  });
}

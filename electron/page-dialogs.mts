// ---------------------------------------------------------------------------
// alert(), confirm() and prompt() for browser tabs and installed web apps'
// windows (PWAs and installed nsites alike).
//
// Electron hands alert() and confirm() to a native GTK message box, a window
// of its own outside Din (the size of its text, unthemed, and under din-shell
// not a Din window at all), and answers prompt() with null without showing
// anything. Din asks in the tab itself instead
// (src/components/desktop/apps/PageDialog.tsx), over the page, the way the
// HTTP sign-in does (http-auth.mts): it holds that tab alone, so the user can
// still switch tabs, close this one or go elsewhere.
//
// The page's own alert(), confirm() and prompt() are swapped for ones that
// ask here over synchronous IPC (page-dialogs-preload.cjs), so the page waits
// for the answer as it would behind Chromium's dialog: the reply is sent when
// the user answers, and until then the renderer's main thread is blocked,
// exactly as a real dialog blocks it.
//
// Leaving the page (a navigation, a reload, closing the tab) answers as
// Cancel would. After a page's first dialog, the next ones offer to stop it
// showing more until it's left, as Chrome does, so a page calling alert() in
// a loop can't hold the tab. Pages Din doesn't draw over (the Assistant's,
// which ask the user nothing; anything outside a tab or web app window) get
// what Chromium gives with dialogs turned off: alert() returns, confirm()
// says no and prompt() null.
// ---------------------------------------------------------------------------

import { ipcMain } from 'electron';

export type PageDialogType = 'alert' | 'confirm' | 'prompt';

/** What the tab's dialog shows (src/lib/browser.ts, PageDialog). */
export interface PageDialog {
  id: number;
  wcId: number;
  type: PageDialogType;
  /** The page's text, as it gave it (untrusted; shown as plain text). */
  message: string;
  /** prompt()'s default answer. */
  defaultValue: string;
  /** The address of the frame that asked. */
  url: string;
  /** A frame of another origin than the page asked, not the page itself. */
  embedded: boolean;
  /** The page has shown a dialog before, so this one may stop it showing more. */
  canSuppress: boolean;
}

/** What the page's dialog function answers (page-dialogs-preload.cjs). */
interface Reply {
  ok: boolean;
  value: string | null;
}

interface Pending {
  dialog: PageDialog;
  reply: (reply: Reply) => void;
  detach: () => void;
}

/** Dialogs waiting for an answer, in the order they were asked. */
const pending = new Map<number, Pending>();
let nextId = 1;

/** Per guest: how many dialogs its page has shown, and whether it may show more. */
const pages = new Map<number, { shown: number; suppressed: boolean }>();

/** The longest message shown; past this the rest is cut, as Chrome elides it. */
const MAX_MESSAGE = 8192;
/** The longest default or answer passed on for prompt(). */
const MAX_VALUE = 65536;

const CANCEL: Reply = { ok: false, value: null };

let sendToShell: (channel: string, payload?: unknown) => void = () => {};

/** The dialog showing on a guest, if any: the first asked. Only one shows at a time. */
function dialogOf(wcId: number): Pending | undefined {
  for (const p of pending.values()) if (p.dialog.wcId === wcId) return p;
  return undefined;
}

/** Answer a dialog and take it down, showing the next one waiting on its guest. */
function settle(p: Pending, reply: Reply): void {
  if (pending.get(p.dialog.id) !== p) return;
  pending.delete(p.dialog.id);
  p.detach();
  try {
    p.reply(reply);
  } catch {
    // The frame is gone already.
  }
  const wcId = p.dialog.wcId;
  sendToShell('browser:pageDialog', { wcId, dialog: null });
  const next = dialogOf(wcId);
  if (next) sendToShell('browser:pageDialog', { wcId, dialog: next.dialog });
}

/** Leaving the page, or the guest going away, answers as Cancel would. */
function watch(contents: Electron.WebContents, p: Pending): () => void {
  const onStart = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
    if (details.isMainFrame && !details.isSameDocument) settle(p, CANCEL);
  };
  const onGone = () => settle(p, CANCEL);
  contents.on('did-start-navigation', onStart);
  contents.on('render-process-gone', onGone);
  contents.once('destroyed', onGone);
  return () => {
    if (contents.isDestroyed()) return;
    contents.off('did-start-navigation', onStart);
    contents.off('render-process-gone', onGone);
    contents.off('destroyed', onGone);
  };
}

/** Each page gets a fresh count, and leave to show dialogs again, when its guest goes somewhere new. */
function trackPage(contents: Electron.WebContents): { shown: number; suppressed: boolean } {
  let page = pages.get(contents.id);
  if (page) return page;
  page = { shown: 0, suppressed: false };
  pages.set(contents.id, page);
  const wcId = contents.id;
  contents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    const state = pages.get(wcId);
    if (state) {
      state.shown = 0;
      state.suppressed = false;
    }
  });
  contents.once('destroyed', () => pages.delete(wcId));
  return page;
}

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    // Node gives nsite:// (a standard scheme to Chromium) the opaque origin "null".
    return parsed.origin !== 'null' ? parsed.origin : parsed.host ? `${parsed.protocol}//${parsed.host}` : null;
  } catch {
    return null;
  }
}

export function setupPageDialogs(options: {
  /** Whether Din draws a guest's dialogs: a browser tab or an installed web app's window. */
  isGuest: (contents: Electron.WebContents) => boolean;
  assertShellSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  sendToShell = options.sendToShell;
  const { assertShellSender, isGuest } = options;

  // From the page's alert(), confirm() or prompt(), which waits for the reply.
  ipcMain.on('page-dialog:open', (event, type: unknown, message: unknown, defaultValue: unknown) => {
    const reply = (value: Reply) => {
      event.returnValue = value;
    };
    const contents = event.sender;
    if (
      (type !== 'alert' && type !== 'confirm' && type !== 'prompt') ||
      contents.isDestroyed() ||
      !isGuest(contents)
    ) {
      reply(CANCEL);
      return;
    }
    const page = trackPage(contents);
    if (page.suppressed) {
      reply(CANCEL);
      return;
    }
    const frameUrl = event.senderFrame?.url ?? contents.getURL();
    const pageOrigin = originOf(contents.getURL());
    const frameOrigin = originOf(frameUrl);
    const embedded = event.senderFrame !== contents.mainFrame && frameOrigin !== pageOrigin;
    const dialog: PageDialog = {
      id: nextId++,
      wcId: contents.id,
      type,
      message: (typeof message === 'string' ? message : '').slice(0, MAX_MESSAGE),
      defaultValue: type === 'prompt' && typeof defaultValue === 'string' ? defaultValue.slice(0, MAX_VALUE) : '',
      url: frameUrl,
      embedded,
      canSuppress: page.shown > 0,
    };
    page.shown++;
    const showing = dialogOf(contents.id);
    const entry: Pending = { dialog, reply, detach: () => {} };
    entry.detach = watch(contents, entry);
    pending.set(dialog.id, entry);
    // A second frame's dialog (another process's) waits behind the first.
    if (!showing) sendToShell('browser:pageDialog', { wcId: contents.id, dialog });
  });

  // What the tab shows now, for a page that mounts after the dialog arrived.
  ipcMain.handle('browser:pageDialogOf', (event, wcId: unknown) => {
    assertShellSender(event);
    return typeof wcId === 'number' ? (dialogOf(wcId)?.dialog ?? null) : null;
  });

  // The user answered: OK (with prompt()'s text) or Cancel, and maybe asked
  // that the page show no more.
  ipcMain.handle('browser:pageDialogAnswer', (event, id: unknown, ok: unknown, value: unknown, suppress: unknown) => {
    assertShellSender(event);
    if (typeof id !== 'number' || typeof ok !== 'boolean') throw new Error('Invalid answer');
    if (value !== null && (typeof value !== 'string' || value.length > MAX_VALUE)) throw new Error('Invalid answer');
    const p = pending.get(id);
    if (!p) return;
    if (suppress === true && p.dialog.canSuppress) {
      const page = pages.get(p.dialog.wcId);
      if (page) page.suppressed = true;
    }
    settle(p, ok ? { ok: true, value: p.dialog.type === 'prompt' ? (value ?? '') : null } : CANCEL);
    // Once the page is held no more, whatever else it had waiting goes the same way.
    if (suppress === true && p.dialog.canSuppress) {
      for (const other of [...pending.values()]) if (other.dialog.wcId === p.dialog.wcId) settle(other, CANCEL);
    }
  });
}

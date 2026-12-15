// The emoji picker's bridge (window.dinos.emoji, see src/lib/emojiPicker.ts).
//
// The desktop draws the picker and types the emoji itself, through
// dictation's way into a page (dictation:insert-guest). What only main can
// do is here: find where the caret is in a page, so the picker opens beside
// it, and offer "Emoji…" on a text field's right-click menu.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { ipcMain, MenuItem, type WebContents } from 'electron';

/** A world of its own, so the page can't see or change what it runs. */
const CARET_WORLD_ID = 1_341;

/**
 * Where the caret is in the page's focused field, in its viewport's CSS
 * pixels, with the viewport's width to scale them to the screen by; null
 * when no field takes text. A field in a frame gives the frame's bottom
 * left, which the page can't let a world of the top frame into.
 */
const READ_CARET = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (!el || el === document.body) return null;
  const view = { width: window.innerWidth };
  const box = (r) => ({ x: r.left, y: r.top, height: r.height, ...view });
  if (el instanceof HTMLIFrameElement) {
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.bottom - 24, height: 24, ...view };
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return box(el.getBoundingClientRect());
  if (!(el instanceof HTMLElement) || !el.isContentEditable) return null;
  const selection = document.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(false);
    const r = range.getClientRects()[0] || range.getBoundingClientRect();
    if (r.height > 0) return box(r);
    const node = range.endContainer;
    const at = node.nodeType === 1 ? node : node.parentElement;
    if (at) {
      const b = at.getBoundingClientRect();
      if (b.height > 0) return { x: b.left, y: b.top, height: Math.min(b.height, 24), ...view };
    }
  }
  const b = el.getBoundingClientRect();
  return { x: b.left, y: b.top, height: Math.min(b.height, 24), ...view };
})()`;

/** The caret in a page, as READ_CARET gives it. */
export interface PageCaret {
  x: number;
  y: number;
  height: number;
  width: number;
}

function isCaret(value: unknown): value is PageCaret {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return ['x', 'y', 'height', 'width'].every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]));
}

/** Fields an emoji has no place in. */
const NO_EMOJI = new Set(['input-password', 'input-number', 'input-telephone', 'input-email', 'input-url']);

let send: (channel: string, payload?: unknown) => void = () => {};
let shellId: () => number | null = () => null;

/**
 * "Emoji…" for a text field's right-click menu: the picker opens where it was
 * right-clicked, and the emoji goes into the field, which has the keyboard
 * back by the time an item runs (electron/menus.mts).
 */
export function emojiMenuItem(contents: WebContents, params: Electron.ContextMenuParams): MenuItem | null {
  if (!params.isEditable || NO_EMOJI.has(params.formControlType)) return null;
  return new MenuItem({
    label: 'Emoji…',
    click: () => {
      if (contents.isDestroyed()) return;
      // Which guest it's for, as menus.mts says it: none for the desktop's own fields.
      const guest = contents.id === shellId() ? null : contents.id;
      send('emoji:open', { guest, x: params.x, y: params.y });
    },
  });
}

/** Register the emoji picker's IPC surface (window.dinos.emoji in the preload). */
export function registerEmojiPickerHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
  shellContentsId: () => number | null;
  guestFromId: (wcId: unknown) => WebContents | null;
}): void {
  send = options.sendToShell;
  shellId = options.shellContentsId;
  ipcMain.handle('emoji:caret', async (event, wcId: unknown): Promise<PageCaret | null> => {
    options.assertShellSender(event);
    const guest = options.guestFromId(wcId);
    if (!guest) return null;
    const caret: unknown = await guest
      .executeJavaScriptInIsolatedWorld(CARET_WORLD_ID, [{ code: READ_CARET }])
      .catch(() => null);
    return isCaret(caret) ? { x: caret.x, y: caret.y, height: caret.height, width: caret.width } : null;
  });
}

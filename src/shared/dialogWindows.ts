import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useChildLine, useParentLine } from './childWindows';
import { windowLaunch } from './launch';
import type { PanelLook } from './panelLook';

/*
 * A document's dialogs as windows of their own. The creative apps (Photo
 * Editor, Vector Editor, Publisher, Paint, CAD) each had a dialog frame of
 * their own, drawn over the document; each now opens a child window of the
 * document's window in its place, which keeps the dialog's own body and
 * controls and talks to the document on a line private to that window:
 *
 * - The document's window renders a `DialogWindow` where it rendered the
 *   dialog: mounting it opens the window, unmounting it closes it, and what
 *   the window says comes back as `onOk`, `onCancel` and `onPreview`, the
 *   handlers the dialog had, so the result is applied as it always was.
 * - The app's entry renders its dialog page when its launch params name a
 *   `window` (`isDialogWindow`), the dialog component inside a
 *   `DialogWindowPage` (dialogWindowFrame.tsx), with `useDialogHost()`'s `ok`, `cancel` and `preview`
 *   as its callbacks.
 * - The app's dialog frame (`Dialog`, `RetroDialog`) asks `useDialogFrame()`
 *   whether it's in a window, and if so draws `DialogPanel`, a PanelWindow
 *   with its title, its body and its buttons, in place of its overlay.
 *
 * Closing the window by its title bar, or Escape, is Cancel: the window
 * holds a Web Lock while it lives, which the document's window waits on, so
 * it hears of the window going however it goes.
 */

/** The launch param naming the dialog a window is for, matched against the document's handlers. */
export const DIALOG_PARAM = 'dialog';

export type ToChild = { type: 'close'; id: string } | { type: 'data'; id: string; data: unknown };
export type ToParent =
  | { type: 'ready'; id: string }
  | { type: 'ok'; id: string; result: unknown }
  | { type: 'preview'; id: string; value: unknown }
  | { type: 'cancel'; id: string };

export const lockName = (id: string) => `din-dialog-window:${id}`;

export interface Handlers {
  onOk: (result: unknown) => void;
  onCancel: () => void;
  onPreview?: (value: unknown) => void;
  /** What the window starts from, too much for its URL: sent once it's ready. */
  data?: () => unknown;
}

// ---- in the document's window ----

/** A document window's dialog windows: one per window, passed to each `DialogWindow`. */
export function useDialogWindows() {
  const [handlers] = useState(() => new Map<string, { current: Handlers }>());
  const post = useRef<(message: ToChild) => void>(() => {});
  const line = useChildLine<ToChild, ToParent>((m) => {
    const h = handlers.get(m.id);
    if (!h) return;
    if (m.type === 'ready') {
      if (h.current.data) post.current({ type: 'data', id: m.id, data: h.current.data() });
      // The window holds its lock now: when it's let go, the window's gone.
      void navigator.locks?.request(lockName(m.id), () => {
        const still = handlers.get(m.id);
        if (still) {
          handlers.delete(m.id);
          still.current.onCancel();
        }
      });
    } else if (m.type === 'preview') {
      h.current.onPreview?.(m.value);
    } else {
      handlers.delete(m.id);
      if (m.type === 'ok') h.current.onOk(m.result);
      else h.current.onCancel();
    }
  });
  useEffect(() => {
    post.current = line.post;
  }, [line]);
  return useMemo(() => ({ line, handlers }), [line, handlers]);
}

export type DialogWindows = ReturnType<typeof useDialogWindows>;

// ---- in the dialog's window ----

/** Whether this window is one of the app's dialog windows, by its launch params. */
export function isDialogWindow(): boolean {
  const { params } = windowLaunch();
  return typeof params.window === 'string' && typeof params[DIALOG_PARAM] === 'string';
}

/** This dialog window's name (its `window` launch param) and what it was opened with. */
export function dialogWindowParams(): Record<string, unknown> & { window: string } {
  const { params } = windowLaunch();
  return { ...params, window: String(params.window) };
}

/**
 * A dialog window's line to its document: `ok` hands over the result and
 * closes the window, `cancel` closes it, and `preview` shows the document
 * what OK would do (null for nothing). `data` is what the document sends
 * once the window's ready (`DialogWindow`'s `data`), undefined until then.
 */
export function useDialogHost<Result = void, Preview = never, Data = never>() {
  const { params } = windowLaunch();
  const id = typeof params[DIALOG_PARAM] === 'string' ? params[DIALOG_PARAM] : '';
  const done = useRef(false);
  const [data, setData] = useState<Data | undefined>(undefined);
  const line = useParentLine<ToParent, ToChild>(params, (m) => {
    if (m.id !== id) return;
    // The document's let go of it: answered, or replaced by another.
    if (m.type === 'close') {
      done.current = true;
      window.close();
    } else if (m.type === 'data') {
      setData(m.data as Data);
    }
  });
  useEffect(() => {
    if (!line.connected || !id) return;
    const held = new AbortController();
    if (!navigator.locks) {
      line.post({ type: 'ready', id });
      return;
    }
    void navigator.locks
      .request(lockName(id), { signal: held.signal }, () => {
        line.post({ type: 'ready', id });
        return new Promise<void>((resolve) => held.signal.addEventListener('abort', () => resolve()));
      })
      .catch(() => {});
    return () => held.abort();
  }, [line, id]);
  const host = useMemo(() => {
    const finish = (message: ToParent) => {
      if (done.current) return;
      done.current = true;
      line.post(message);
      // The document answers with `close`; a window whose document is gone closes anyway.
      setTimeout(() => window.close(), 400);
    };
    return {
      connected: line.connected && id !== '',
      ok: (result: Result) => finish({ type: 'ok', id, result }),
      cancel: () => finish({ type: 'cancel', id }),
      preview: (value: Preview | null) => {
        if (!done.current) line.post({ type: 'preview', id, value });
      },
    };
  }, [line, id]);
  return useMemo(() => ({ ...host, data }), [host, data]);
}

// ---- the frame ----

export interface DialogFrame {
  look: PanelLook;
  icon: ReactNode;
  /** Classes for the surface the dialog's body is laid on: its app's own colors. */
  surface?: string;
}

export const DialogFrameContext = createContext<DialogFrame | null>(null);

/** How a dialog frame in a window is dressed; null over a document, where the frame draws its overlay. */
export function useDialogFrame(): DialogFrame | null {
  return useContext(DialogFrameContext);
}


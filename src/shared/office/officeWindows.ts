import { useEffect, useRef, useState } from 'react';
import { windowLaunch } from '@/shared/launch';
import { useChildLine, useParentLine, type ChildWindowSize } from '@/shared/childWindows';

/*
 * The office apps' bigger dialogs (Format Cells, Font, Paragraph, Page
 * Setup, Find and Replace, Word Count…) are windows of their own, child
 * windows of the document's: the same dialog component, drawn as the
 * window (OfficeDialog, in a window opened on `window: <kind>`), talking to
 * its document over the private line between them (useChildLine), so each
 * document's dialogs talk only to it.
 *
 * The talk, by kind: the child says it's `ready`, the document answers with
 * the dialog's `state` (what the dialog starts from; again whenever it
 * changes, for a `live` one such as Word Count), the child asks it to `act`
 * (OK, Find Next) and gets its `reply` (where Find stopped, or why a name
 * won't do), and says when it's `gone`.
 */

/** What one kind of dialog window and its document tell each other. */
export interface OfficeWindowType {
  state: unknown;
  action: unknown;
  reply: unknown;
}

/** An app's dialog windows, by kind. */
export type OfficeWindowTypes = Record<string, OfficeWindowType>;

/** How the document serves one kind of dialog window. */
export interface OfficeWindowDef<T extends OfficeWindowType> {
  /** Its size when it opens. */
  size: ChildWindowSize;
  /** What it starts from, worked out when it's ready. */
  state: () => T['state'];
  /** It follows the document: sent its state again whenever that changes. */
  live?: boolean;
  /** Does what it asks, and answers. */
  act: (action: T['action']) => T['reply'] | Promise<T['reply']>;
  /** It closed. */
  gone?: () => void;
}

export type OfficeWindowDefs<M extends OfficeWindowTypes> = { [K in keyof M]: OfficeWindowDef<M[K]> };

type ToChild = { to: string; state: unknown } | { to: string; reply: { id: number; value: unknown } } | { to: string; close: true };
type ToParent = { from: string; type: 'ready' } | { from: string; type: 'gone' } | { from: string; type: 'act'; id: number; action: unknown };

/** One kind's def, for the talk, which carries any kind's messages. */
const defOf = (defs: OfficeWindowDefs<OfficeWindowTypes>, kind: string): OfficeWindowDef<OfficeWindowType> | undefined => defs[kind];

const sameState = (a: unknown, b: unknown) => {
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
};

/**
 * The document's side: `open(kind, params)` opens a dialog window of that
 * kind over this window (closing one of that kind already open), and the
 * defs answer it.
 */
export function useOfficeWindows<M extends OfficeWindowTypes>(defs: OfficeWindowDefs<M>) {
  // The talk carries any kind's messages, so the defs are kept by kind alone.
  const anyKind = defs as unknown as OfficeWindowDefs<OfficeWindowTypes>;
  const latest = useRef(anyKind);
  useEffect(() => {
    latest.current = anyKind;
  });
  /** The kinds open, and the live state each was last sent. */
  const open = useRef(new Map<string, unknown>());
  const post = useRef<(message: ToChild) => void>(() => {});
  const line = useChildLine<ToChild, ToParent>((m) => {
    const def = defOf(latest.current, m.from);
    if (!def) return;
    if (m.type === 'ready') {
      const state = def.state();
      open.current.set(m.from, state);
      post.current({ to: m.from, state });
    } else if (m.type === 'gone') {
      open.current.delete(m.from);
      def.gone?.();
    } else {
      void Promise.resolve(def.act(m.action)).then((value) => post.current({ to: m.from, reply: { id: m.id, value } }));
    }
  });
  useEffect(() => {
    post.current = line.post;
  }, [line]);
  // A live window hears what changed.
  useEffect(() => {
    for (const [kind, sent] of open.current) {
      const def = defOf(latest.current, kind);
      if (!def?.live) continue;
      const state = def.state();
      if (sameState(state, sent)) continue;
      open.current.set(kind, state);
      line.post({ to: kind, state });
    }
  });
  return {
    open<K extends keyof M & string>(kind: K, params: Record<string, unknown> = {}) {
      if (open.current.has(kind)) line.post({ to: kind, close: true });
      line.open({ ...params, window: kind }, defs[kind].size);
    },
  };
}

/** The kind of dialog window this one is, if it is one. */
export function dialogWindowKind(): string | null {
  const kind = windowLaunch().params.window;
  return typeof kind === 'string' ? kind : null;
}

/**
 * The dialog window's side: the state its document sent (null until it
 * comes), and `act` to ask it something.
 */
export function useOfficeWindow<T extends OfficeWindowType>(kind: string) {
  const [params] = useState(() => windowLaunch().params);
  const [state, setState] = useState<{ value: T['state'] } | null>(null);
  const pending = useRef(new Map<number, (value: unknown) => void>());
  const next = useRef(0);
  const line = useParentLine<ToParent, ToChild>(params, (m) => {
    if (m.to !== kind) return;
    if ('close' in m) window.close();
    else if ('state' in m) setState({ value: m.state });
    else {
      pending.current.get(m.reply.id)?.(m.reply.value);
      pending.current.delete(m.reply.id);
    }
  });
  useEffect(() => {
    line.post({ from: kind, type: 'ready' });
    const gone = () => line.post({ from: kind, type: 'gone' });
    window.addEventListener('pagehide', gone);
    return () => window.removeEventListener('pagehide', gone);
  }, [line, kind]);
  return {
    connected: line.connected,
    /** The document has answered (its state may still be null: nothing to work on). */
    ready: state !== null,
    state: state?.value ?? null,
    params,
    act(action: T['action']): Promise<T['reply']> {
      const id = next.current++;
      return new Promise((resolve) => {
        pending.current.set(id, resolve as (value: unknown) => void);
        line.post({ from: kind, type: 'act', id, action });
      });
    },
  };
}

/** Closes the dialog window (its Cancel, and its OK once the document has what it said). */
export const closeWindow = () => window.close();

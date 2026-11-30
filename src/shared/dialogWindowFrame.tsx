import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useDin, useWindowTitle } from '@/sdk/react';
import { cn } from '@/lib/utils';
import { useParentLine, type ChildWindowSize } from './childWindows';
import { DIALOG_PARAM, DialogFrameContext, useDialogFrame, type DialogFrame, type DialogWindows, type Handlers, type ToChild, type ToParent } from './dialogWindows';
import { windowLaunch } from './launch';
import { PanelButton, PanelWindow } from './panelWindow';
import type { PanelLook } from './panelLook';

/* The parts of a document's dialog windows that draw (dialogWindows.ts says how they work). */

/**
 * A dialog of the document's, in a child window of its own while this is
 * rendered. `name` is the window's `window` launch param, `params` what the
 * dialog starts from (JSON, in the window's URL), and the handlers are the
 * dialog's own, called with what its OK, Cancel and preview hand over.
 */
export function DialogWindow<Result, Preview = never>({
  windows,
  name,
  params,
  size,
  onOk,
  onCancel,
  onPreview,
  data,
}: {
  windows: DialogWindows;
  name: string;
  params?: Record<string, unknown>;
  size: ChildWindowSize;
  onOk: (result: Result) => void;
  onCancel: () => void;
  onPreview?: (value: Preview | null) => void;
  /** What the window starts from when it's too much for its URL (a drawing): asked for as it opens. */
  data?: () => unknown;
}) {
  // The latest handlers, as the document has changed since the window opened.
  const latest = useRef<Handlers>({ onOk: () => {}, onCancel });
  useEffect(() => {
    latest.current = {
      onOk: (r) => onOk(r as Result),
      onCancel,
      onPreview: onPreview && ((v) => onPreview(v as Preview | null)),
      data,
    };
  });
  // What it opens with is what it was first rendered with.
  const opening = useRef({ name, params, size });
  useEffect(() => {
    const id = crypto.randomUUID();
    const { name, params, size } = opening.current;
    windows.handlers.set(id, latest);
    windows.line.open({ ...params, window: name, [DIALOG_PARAM]: id }, size);
    return () => {
      windows.handlers.delete(id);
      windows.line.post({ type: 'close', id });
    };
  }, [windows]);
  return null;
}

/**
 * An app's dialog window: the frame its dialog component draws, and what a
 * window opened for a document that's gone says instead.
 */
export function DialogWindowPage({ look = 'mac', icon, surface, children }: Omit<DialogFrame, 'look'> & { look?: PanelLook; children: ReactNode }) {
  const { params } = windowLaunch();
  const line = useParentLine<ToParent, ToChild>(params);
  const frame = useMemo(() => ({ look, icon, surface }), [look, icon, surface]);
  // The app's own windows have Din's title bar; this one draws PanelWindow's.
  const din = useDin();
  useLayoutEffect(() => din.window.setChrome({ frame: 'custom' }), [din]);
  if (!line.connected) {
    return (
      <DialogFrameContext.Provider value={frame}>
        <DialogPanel title="Closed" onCancel={() => window.close()} cancelLabel="Close">
          <p className="text-sm">The document this window was for is closed.</p>
        </DialogPanel>
      </DialogFrameContext.Provider>
    );
  }
  return <DialogFrameContext.Provider value={frame}>{children}</DialogFrameContext.Provider>;
}

/**
 * A dialog's frame in a window of its own: a PanelWindow with the dialog's
 * title, its body on its app's surface, and its buttons (anything `extra`
 * first, then Cancel, then OK). Escape cancels, Enter outside a button or a
 * text area is OK, as in the dialog.
 */
export function DialogPanel({
  title,
  onCancel,
  onOk,
  okLabel = 'OK',
  cancelLabel = 'Cancel',
  okDisabled,
  extra,
  width = 'normal',
  className,
  children,
}: {
  title: string;
  onCancel: () => void;
  onOk?: () => void;
  okLabel?: string;
  cancelLabel?: string;
  okDisabled?: boolean;
  extra?: ReactNode;
  width?: 'normal' | 'wide' | 'full';
  className?: string;
  children: ReactNode;
}) {
  const frame = useDialogFrame() ?? { look: 'mac' as const, icon: null };
  useWindowTitle(title);
  const body = useRef<HTMLDivElement>(null);
  const keys = useRef({ onCancel, onOk, okDisabled });
  useEffect(() => {
    keys.current = { onCancel, onOk, okDisabled };
  });
  useEffect(() => {
    const el = body.current;
    if (el && !el.contains(document.activeElement)) el.querySelector<HTMLElement>('[autofocus],[data-autofocus]')?.focus();
    // On the window, so a key with nothing focused counts; fields that use
    // Escape or Enter themselves stop them before they get here.
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const { onCancel, onOk, okDisabled } = keys.current;
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      } else if (e.key === 'Enter' && onOk && !okDisabled && !(e.target instanceof HTMLTextAreaElement) && !(e.target instanceof HTMLButtonElement)) {
        e.preventDefault();
        // A field commits as it loses focus, before OK reads it.
        (document.activeElement as HTMLElement | null)?.blur();
        requestAnimationFrame(onOk);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // The window opens at a size guessed for the dialog; once it's laid out,
  // it takes its content's height, staying centered where it opened.
  useLayoutEffect(() => {
    const column = body.current?.parentElement;
    const scroller = column?.parentElement;
    if (!column || !scroller) return;
    // While it settles (its title bar becoming its own, fonts), not after:
    // then a size is the user's.
    const until = performance.now() + 1500;
    const fit = () => {
      if (performance.now() > until) return observer.disconnect();
      const overflow = scroller.scrollHeight - scroller.clientHeight;
      const slack = scroller.clientHeight - column.offsetHeight;
      const room = screen.availHeight - window.outerHeight - 48;
      const dh = Math.round(overflow > 0 ? Math.min(overflow, Math.max(0, room)) : -Math.max(0, slack));
      if (Math.abs(dh) < 8) return;
      window.resizeBy(0, dh);
      window.moveBy(0, -Math.round(dh / 2));
    };
    const observer = new ResizeObserver(fit);
    observer.observe(scroller);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);
  return (
    <PanelWindow
      title={title}
      icon={frame.icon}
      look={frame.look}
      width={width}
      footer={
        <>
          {extra && <div className="mr-auto flex min-w-0 items-center gap-2">{extra}</div>}
          <PanelButton onClick={onCancel}>{cancelLabel}</PanelButton>
          {onOk && (
            <PanelButton variant="primary" onClick={onOk} disabled={okDisabled}>
              {okLabel}
            </PanelButton>
          )}
        </>
      }
    >
      <div ref={body} className={cn(frame.surface, className)}>
        {children}
      </div>
    </PanelWindow>
  );
}

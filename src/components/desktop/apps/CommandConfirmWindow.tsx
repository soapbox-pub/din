import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Bot, SquareTerminal } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useWindow, useWindowActions } from '@/contexts/WindowManagerContext';
import { cn } from '@/lib/utils';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import type { AppComponentProps } from '@/lib/apps';
import { answerCommandQuestion, getCommandQuestion, type CommandAnswer } from '@/lib/commandConfirmWindows';
import { PanelButton, PanelWindow } from '@/shared/panelWindow';
import { screenRect } from '@/lib/monitors';

/** How many windows show each question (one, but for a remount). */
const mounted = new Map<number, number>();

/**
 * A `din` command asking the user first (COMMAND_CONFIRM_APP_ID), one window
 * per question, opened by CommandHost: a window, not a dialog, so the rest of
 * the desktop stays usable (moving it aside, reading what's behind it, taking
 * a screenshot of part of the screen) while it waits. Answering closes it;
 * closing it or Escape is Don't Allow.
 */
export function CommandConfirmWindow({ windowId, params }: AppComponentProps) {
  const { close, resize } = useWindowActions();
  const requestId = typeof params?.request === 'number' ? params.request : null;
  // Read once: answering forgets it, while the window plays its close.
  const [question] = useState(() => (requestId !== null ? getCommandQuestion(requestId) : undefined));
  useOwnWindowHeader();
  useWindowTitle(question?.title ?? 'Allow this?');

  // However the window goes (its close button, the Dock's Quit), the
  // command hears no. Deferred, so a remount doesn't count as closing.
  useEffect(() => {
    if (requestId === null) return;
    mounted.set(requestId, (mounted.get(requestId) ?? 0) + 1);
    return () => {
      mounted.set(requestId, (mounted.get(requestId) ?? 1) - 1);
      window.setTimeout(() => {
        if ((mounted.get(requestId) ?? 0) > 0) return;
        mounted.delete(requestId);
        answerCommandQuestion(requestId, null);
      }, 0);
    };
  }, [requestId]);

  const answer = (choice: CommandAnswer) => {
    if (requestId !== null) answerCommandQuestion(requestId, choice);
    close(windowId);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    answer(null);
  };

  // Who ran the command, as the kernel has it (main's caller), so a program
  // can't pass for the Assistant.
  const fromAssistant = question?.caller === 'Assistant';
  const Icon = fromAssistant ? Bot : SquareTerminal;

  // The window opens at its app's size, then takes its question's height,
  // about its middle: a long description shows whole rather than scrolling
  // in a window too short for it, and a short one leaves no gap. It never
  // grows past most of the screen; what's left scrolls.
  const win = useWindow(windowId);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const fitted = useRef(false);
  useLayoutEffect(() => {
    if (fitted.current || !win || !scroller.current || !content.current) return;
    fitted.current = true;
    if (win.maximized || win.snapped) return;
    const height = Math.round(
      Math.min(win.height + content.current.offsetHeight - scroller.current.clientHeight, screenRect().height * 0.85),
    );
    if (Math.abs(height - win.height) < 2) return;
    const y = Math.max(0, win.y - Math.round((height - win.height) / 2));
    resize(windowId, { x: win.x, y, width: win.width, height });
  }, [win, windowId, resize]);

  const cancelButton = (
    <PanelButton className="w-full" onClick={() => answer(null)}>
      Don’t Allow
    </PanelButton>
  );
  const actionButton = question && (
    <PanelButton className="w-full" variant={question.destructive ? 'destructive' : 'primary'} onClick={() => answer('action')}>
      {question.action}
    </PanelButton>
  );

  return (
    <PanelWindow
      title={!question ? 'A command asks' : fromAssistant ? 'The Assistant asks' : `${question.caller} asks`}
      region={WindowDragRegion}
      controls={<WindowControls />}
      bare
    >
        {question ? (
          // Nothing is focused to answer with: Enter mustn't press the action.
          <div className="flex min-h-0 flex-1 flex-col outline-none" tabIndex={-1} onKeyDown={onKeyDown}>
            <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
              <div ref={content} className="flex flex-col items-center px-8 pt-8 pb-6 text-center">
                <span aria-hidden className="grid size-14 place-items-center rounded-2xl bg-secondary text-muted-foreground clay">
                  <Icon className="size-7" strokeWidth={1.75} />
                </span>
                <h2 className="mt-5 text-base leading-snug font-semibold text-balance select-text">{question.title}</h2>
                {question.description && (
                  <p className="mt-2 text-sm leading-relaxed text-pretty whitespace-pre-line text-muted-foreground select-text">
                    {question.description}
                  </p>
                )}
                <code className="mt-4 max-w-full rounded-lg bg-foreground/[0.05] px-2.5 py-1.5 font-mono text-xs break-all text-muted-foreground select-text">
                  {question.command}
                </code>
              </div>
            </div>
            {/* As a macOS alert's: the buttons span the pane, two side by
                side (the default one last), three stacked (it first). */}
            <footer className={cn('grid shrink-0 gap-2 px-6 pt-2 pb-6', question.alternative ? 'grid-cols-1' : 'grid-cols-2')}>
              {question.alternative ? (
                <>
                  {actionButton}
                  <PanelButton className="w-full" onClick={() => answer('alternative')}>{question.alternative}</PanelButton>
                  {cancelButton}
                </>
              ) : (
                <>
                  {cancelButton}
                  {actionButton}
                </>
              )}
            </footer>
          </div>
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Nothing to answer: whatever asked has stopped waiting.</p>
        )}
    </PanelWindow>
  );
}

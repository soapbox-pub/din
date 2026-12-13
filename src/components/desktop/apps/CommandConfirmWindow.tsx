import { useEffect, useState, type KeyboardEvent } from 'react';
import { Bot, SquareTerminal } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import type { AppComponentProps } from '@/lib/apps';
import { answerCommandQuestion, getCommandQuestion, type CommandAnswer } from '@/lib/commandConfirmWindows';
import { PanelButton, PanelWindow } from '@/shared/panelWindow';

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
  const { close } = useWindowActions();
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
            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 pt-6 text-center [&>*]:shrink-0">
              <span aria-hidden className="grid size-14 place-items-center rounded-2xl bg-secondary text-muted-foreground">
                <Icon className="size-7" />
              </span>
              <h2 className="mt-4 text-base leading-snug font-semibold text-balance select-text">{question.title}</h2>
              {question.description && (
                <p className="mt-2 text-sm text-balance whitespace-pre-line text-muted-foreground select-text">{question.description}</p>
              )}
              <p className="mt-3 font-mono text-xs break-all text-muted-foreground/80 select-text">{question.command}</p>
            </div>
            <footer className="flex shrink-0 flex-wrap justify-end gap-2 p-6">
              <PanelButton onClick={() => answer(null)}>Don’t Allow</PanelButton>
              {question.alternative && <PanelButton onClick={() => answer('alternative')}>{question.alternative}</PanelButton>}
              <PanelButton variant={question.destructive ? 'destructive' : 'primary'} onClick={() => answer('action')}>
                {question.action}
              </PanelButton>
            </footer>
          </div>
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Nothing to answer: whatever asked has stopped waiting.</p>
        )}
    </PanelWindow>
  );
}

/**
 * The window a `din` command's question opens in (ctx.confirm, answered in
 * src/components/desktop/apps/CommandConfirmWindow.tsx): hidden from the
 * launcher, one per question, opened by CommandHost with a `request` launch
 * param naming one of the questions below. A window rather than a dialog, so
 * it can be moved aside, looked past and screenshotted around while the rest
 * of the desktop goes on working. Never restored: what asked before a
 * restart isn't waiting.
 */
export const COMMAND_CONFIRM_APP_ID = 'command-confirm';

export interface CommandQuestion {
  title: string;
  description: string;
  /** The button that says yes. */
  action: string;
  destructive?: boolean;
  /** A second, broader yes beside `action` (Allow All for This Conversation), for `ctx.choose`. */
  alternative?: string;
  /** What asked: the command, as typed (`din mail unsubscribe`). */
  command: string;
  /**
   * Who ran the command, as main found it from the kernel, never the
   * command's own word: 'Assistant', 'Terminal', 'Din', a program's name,
   * or 'A program'.
   */
  caller: string;
}

/** The button pressed: the action, the alternative, or neither (Don't Allow, or the window closed). */
export type CommandAnswer = 'action' | 'alternative' | null;

interface Waiting extends CommandQuestion {
  resolve: (answer: CommandAnswer) => void;
}

const waiting = new Map<number, Waiting>();
let next = 1;

/** Keep a question until it's answered; returns its id for the window. */
export function addCommandQuestion(question: CommandQuestion, resolve: (answer: CommandAnswer) => void): number {
  const id = next++;
  waiting.set(id, { ...question, resolve });
  return id;
}

export function getCommandQuestion(id: number): CommandQuestion | undefined {
  return waiting.get(id);
}

/** Answer it, once; later answers (the window closing after a click) are ignored. */
export function answerCommandQuestion(id: number, answer: CommandAnswer): void {
  const q = waiting.get(id);
  if (!q) return;
  waiting.delete(id);
  q.resolve(q.alternative || answer !== 'alternative' ? answer : null);
}

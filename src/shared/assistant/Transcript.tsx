import { createContext, createElement, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow,
  Bot,
  Braces,
  ChevronRight,
  CircleAlert,
  Clock,
  Copy,
  FilePen,
  FileText,
  FolderSearch,
  GitFork,
  Globe,
  Highlighter,
  KeyRound,
  Lightbulb,
  ListTodo,
  Loader2,
  MessageCircleQuestion,
  Search,
  Sparkles,
  Square,
  SquareTerminal,
  Volume2,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { attachmentOf, splitAttachedPaths } from '@/shared/assistant/attachedFiles';
import { AttachmentItem } from '@/shared/assistant/Attachments';
import { CopyButton } from '@/shared/assistant/CopyButton';
import { useAssistantHost } from '@/shared/assistant/host';
import { markdownHighlight } from '@/shared/highlightText';
import { ReadAloudButton } from '@/shared/assistant/ReadAloudButton';
import {
  backgroundNotice,
  blocks,
  group,
  replyCut,
  replyText,
  type AssistantMessage,
  type Block,
  type Entry,
  type ReasoningPart,
  type Step,
  type ToolPart,
  type TurnEntry,
  type UserMessage,
} from '@/shared/assistant/turns';
import { Markdown } from '@/shared/assistant/Markdown';
import { dayBreaks, dayLabel, dayOf, fullTime } from '@/shared/assistant/messageTime';
import { PreviewOpenContext, previewIcon, previewsOf } from '@/shared/assistant/previews';
import {
  modelKey,
  relativeTime,
  tildify,
  toolTaskID,
  type PromptFile,
  type QueuedMessage,
  type SessionMessage,
  type ToolContent,
  type ToolState,
  type ModelRef,
  secretAttachment,
} from '@/lib/assistant';
import { cn } from '@/lib/utils';
import { useAgentColor, useAssistantModels } from '@/hooks/useAssistant';

/** Tool output shown in full up to this many characters. */
const MAX_OUTPUT_CHARS = 20_000;

const NO_TASKS: ReadonlySet<string> = new Set();

/** The ids of the commands and subagents the conversation started that still run. */
const TasksContext = createContext(NO_TASKS);

/** Whether a step's call has returned but left a command or subagent running. */
function stillRunning(step: Step, tasks: ReadonlySet<string>): boolean {
  if (step.type !== 'tool' || toolRunning(step)) return false;
  const id = toolTaskID(step);
  return id !== undefined && tasks.has(id);
}

function compacting(message: SessionMessage): boolean {
  return message.type === 'compaction' && message.status === 'running';
}

/** The turn a prompt opens before the agent has written anything. */
function emptyTurn(prompt: UserMessage): TurnEntry {
  return { kind: 'turn', id: `turn:${prompt.id}`, start: prompt.time.created, items: [] };
}

/** When an entry in the transcript began. */
function entryTime(entry: Entry): number {
  return entry.kind === 'turn' ? entry.start : entry.message.time.created;
}

/** "Yesterday", between the last message of one day and the first of the next. */
function DayDivider({ at, today }: { at: number; today: number }) {
  const label = dayLabel(at, today);
  return (
    <li className="flex items-center gap-3 text-xs font-medium text-muted-foreground" role="separator" aria-label={label}>
      <span className="h-px flex-1 bg-border/60" aria-hidden />
      <time dateTime={new Date(dayOf(at)).toISOString()} title={fullTime(at)}>
        {label}
      </time>
      <span className="h-px flex-1 bg-border/60" aria-hidden />
    </li>
  );
}

/** The current time, a minute at a time, for the transcript's relative times. */
const NowContext = createContext(0);

/** The current time, ticking each minute. */
function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** "3h" beside a message's buttons, the full date and time on hover; nothing in its first minute. */
function MessageTime({ at }: { at: number }) {
  const now = useContext(NowContext);
  if (now - at < 60_000) return null;
  return (
    <time
      dateTime={new Date(at).toISOString()}
      title={fullTime(at)}
      className="inline-flex h-8 items-center px-2 text-xs tabular-nums text-muted-foreground"
    >
      {relativeTime(at, now)}
    </time>
  );
}

/**
 * "Working · 7s · Running npm test…", for the conversation the agent is
 * working on: what its last turn's working line says, then `children`.
 * `fallback` while it compacts, which says so itself.
 */
export function CurrentWork({
  messages,
  fallback,
  children,
}: {
  messages: SessionMessage[];
  fallback: ReactNode;
  children?: ReactNode;
}) {
  const status = currentWork(messages, useNow(true));
  if (!status) return fallback;
  return (
    <span className="min-w-0 truncate">
      <Shimmer active>{status}</Shimmer>
      {children}
    </span>
  );
}

function currentWork(messages: SessionMessage[], now: number): string | undefined {
  const entries = group(messages);
  const last = entries[entries.length - 1];
  if (last?.kind === 'turn') return workingLabel(last, now);
  if (last?.kind === 'user') return workingLabel(emptyTurn(last.message), now);
  return last && compacting(last.message) ? undefined : 'Working…';
}

/** Whether the trailing group of steps is still going, for the line to narrate it. */
function stepsLive(steps: Step[]): boolean {
  const last = steps[steps.length - 1];
  return steps.some(toolRunning) || (last?.type === 'reasoning' && !last.time?.completed);
}

/** Tools that wait on the user: their own panel asks, below the transcript. */
const ASKS_USER = /^question$|(^|__)ask_secret$/;

/**
 * The question (or secret) the turn is waiting on the user for: its last
 * step, still running. Then the turn reads as ended: the prose before it is
 * the reply, the question itself is in its panel, and the clock stops.
 */
function waitingOnUser(list: Block[]): Step | undefined {
  const tail = list[list.length - 1];
  const step = tail?.kind === 'steps' ? tail.steps[tail.steps.length - 1] : undefined;
  return step?.type === 'tool' && ASKS_USER.test(step.name) && toolRunning(step) ? step : undefined;
}

/** `list` without the step it's waiting on the user in. */
function withoutAsk(list: Block[], ask: Step): Block[] {
  const tail = list[list.length - 1];
  if (tail?.kind !== 'steps') return list;
  const steps = tail.steps.filter((s) => s !== ask);
  return steps.length > 0 ? [...list.slice(0, -1), { ...tail, steps }] : list.slice(0, -1);
}

function workingLabel(turn: TurnEntry, now: number): string {
  const list = blocks(turn.items);
  const ask = waitingOnUser(list);
  if (ask?.type === 'tool') return `Worked for ${duration(Math.max(0, ask.time.created - turn.start))} · Waiting for you`;
  const tail = list[list.length - 1];
  const tailSteps = tail?.kind === 'steps' ? tail.steps : [];
  const step = stepsLive(tailSteps) ? activeLabel(tailSteps) : tail?.kind === 'text' ? 'Writing…' : 'Thinking…';
  return `Working · ${duration(Math.max(0, now - turn.start))} · ${step}`;
}

/** A conversation's messages, oldest first. */
export const Transcript = memo(function Transcript({
  messages,
  queued = [],
  running,
  tasks = NO_TASKS,
  home,
  onCancelQueued,
  onSendNow,
  onFork,
  workElsewhere = false,
}: {
  messages: SessionMessage[];
  /** Messages sent while it works that the agent hasn't taken yet. */
  queued?: QueuedMessage[];
  /** The agent is working: the last turn shows it. */
  running: boolean;
  /**
   * The ids of the commands and subagents it started that still run: the
   * calls that started them, and what holds those, keep spinning.
   */
  tasks?: ReadonlySet<string>;
  home?: string;
  onCancelQueued?: (message: QueuedMessage) => void;
  /**
   * Given while it's waiting on a command or subagent that can go to the
   * background (Ctrl+B): messages waiting for its next step offer Send now,
   * which moves them there.
   */
  onSendNow?: () => void;
  /** Fork the conversation from before one of the user's messages. */
  onFork?: (message: UserMessage) => void;
  /**
   * What it's doing shows outside the transcript (`CurrentWork`), so the
   * turn it's working on doesn't narrate it: its line just sums up the
   * steps so far ("Read 3 files, ran a command"), to open them.
   */
  workElsewhere?: boolean;
}) {
  const entries = group(messages);
  const last = entries[entries.length - 1];
  // One the agent has just taken can show up in both until the inbox refetches.
  const taken = new Set(messages.map((m) => m.id));
  const waiting = queued.filter((q) => !taken.has(q.id));
  const today = useMinute();
  const breaks = dayBreaks(entries.map(entryTime), today);
  return (
    <NowContext value={today}>
    <TasksContext value={tasks}>
    <ol className="flex flex-col gap-8" aria-label="Conversation">
      {entries.map((entry, index) => {
        let item: ReactNode;
        let key: string;
        if (entry.kind === 'user') {
          key = entry.message.id;
          item = (
            <li key={key} className="group/user flex justify-end">
              <UserBubble message={entry.message} onFork={onFork && (() => onFork(entry.message))} />
            </li>
          );
        } else if (entry.kind === 'turn') {
          key = entry.id;
          item = (
            <li key={key} className="group/turn">
              <Turn
                turn={entry}
                working={running && entry === last}
                latest={entry === last}
                workElsewhere={workElsewhere}
                home={home}
              />
            </li>
          );
        } else {
          key = entry.message.id;
          const note = <Note message={entry.message} home={home} />;
          item = note ? <li key={key}>{note}</li> : null;
        }
        return breaks[index] ? [<DayDivider key={`day:${key}`} at={entryTime(entry)} today={today} />, item] : item;
      })}
      {running && last?.kind === 'user' && !workElsewhere && (
        <li key={`turn:${last.message.id}`} className="group/turn">
          <Turn turn={emptyTurn(last.message)} working latest home={home} />
        </li>
      )}
      {running && !workElsewhere && last?.kind === 'note' && !compacting(last.message) && (
        <li>
          <Working />
        </li>
      )}
      {waiting.map((message) => (
        <li key={message.id} className="group/user flex justify-end">
          <QueuedBubble
            message={message}
            onCancel={onCancelQueued && (() => onCancelQueued(message))}
            onSendNow={message.delivery === 'steer' ? onSendNow : undefined}
          />
        </li>
      ))}
    </ol>
    </TasksContext>
    </NowContext>
  );
});

function QueuedBubble({
  message,
  onCancel,
  onSendNow,
}: {
  message: QueuedMessage;
  onCancel?: () => void;
  onSendNow?: () => void;
}) {
  const { text, paths, secrets } = splitAttachedPaths(message.payload.text);
  return (
    <div className="flex max-w-[80%] flex-col items-end gap-1.5">
      <Attachments files={message.payload.files} paths={paths} secrets={secrets} />
      {text.trim() && (
        <div className="whitespace-pre-wrap wrap-anywhere rounded-3xl border border-dashed border-border px-5 py-2.5 leading-7 text-muted-foreground">
          {text}
        </div>
      )}
      <div className="flex items-center gap-1 text-xs text-muted-foreground">
        <Clock className="size-3" aria-hidden />
        {message.delivery === 'steer' ? 'Sending at its next step' : 'Queued until it’s done'}
        {onSendNow && (
          <button
            type="button"
            onClick={onSendNow}
            title="Move what it’s waiting on to the background (Ctrl+B)"
            className="ml-1 h-6 rounded-md px-2 font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Send now
          </button>
        )}
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel this message"
            title="Cancel"
            className="ml-1 grid size-6 place-items-center rounded-md hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}

/** A message's files, and those it named by path at the end of its text (`withAttachedPaths`). */
function Attachments({ files = [], paths = [], secrets = [] }: { files?: PromptFile[]; paths?: string[]; secrets?: string[] }) {
  if (files.length === 0 && paths.length === 0 && secrets.length === 0) return null;
  return (
    <ul className="flex flex-wrap items-end justify-end gap-1.5" aria-label="Attachments">
      {files.map((file, index) => (
        <AttachmentItem key={index} file={{ ...file, uri: file.source?.type === 'uri' ? file.source.uri : undefined }} />
      ))}
      {paths.map((path) => (
        <AttachmentItem key={path} file={attachmentOf(path)} />
      ))}
      {secrets.map((name) => (
        <AttachmentItem key={`secret:${name}`} file={secretAttachment(name)} />
      ))}
    </ul>
  );
}

function UserBubble({ message, onFork }: { message: UserMessage; onFork?: () => void }) {
  const { text, paths, secrets } = splitAttachedPaths(message.text);
  const hasText = !!text.trim();
  return (
    <div className="flex max-w-[80%] flex-col items-end gap-1.5">
      <Attachments files={message.files} paths={paths} secrets={secrets} />
      <ContextMenu>
        <ContextMenuTrigger asChild disabled={!hasText && !onFork}>
          <div className={cn('whitespace-pre-wrap wrap-anywhere rounded-3xl bg-muted px-5 py-2.5 leading-7 text-foreground', !hasText && 'hidden')}>
            {text}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          {hasText && (
            <ContextMenuItem onSelect={() => void navigator.clipboard?.writeText(text).catch(() => {})}>
              <Copy aria-hidden /> Copy
            </ContextMenuItem>
          )}
          {onFork && (
            <ContextMenuItem onSelect={onFork}>
              <GitFork aria-hidden /> Fork
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <div className="-mt-0.5 flex opacity-0 focus-within:opacity-100 group-hover/user:opacity-100">
        <MessageTime at={message.time.created} />
        {onFork && (
          <button
            type="button"
            onClick={onFork}
            aria-label="Fork from here"
            title="Fork: a new conversation from before this message, with it in the composer"
            className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <GitFork className="size-4" aria-hidden />
          </button>
        )}
        {hasText && <CopyButton text={text} label="Copy message" />}
      </div>
    </div>
  );
}

function Working() {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <span className="flex gap-1" aria-hidden>
        {[0, 150, 300].map((delay) => (
          <span
            key={delay}
            className="size-1.5 rounded-full bg-current motion-safe:animate-bounce"
            style={{ animationDelay: `${delay}ms` }}
          />
        ))}
      </span>
      Working…
    </div>
  );
}

function toolRunning(step: Step): boolean {
  return step.type === 'tool' && (step.state.status === 'streaming' || step.state.status === 'running');
}

/** The current time, ticking each second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** "12s", "5m 12s", "1h 5m". */
function duration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * One turn: the work folded into a single line that narrates it while it runs
 * and sums it up after ("Worked for 5m 12s"), then the reply in full.
 */
function Turn({
  turn,
  working,
  latest,
  workElsewhere = false,
  home,
}: {
  turn: TurnEntry;
  working: boolean;
  latest: boolean;
  /** What it's doing shows elsewhere: while it works, the line only sums up the steps so far, to open them. */
  workElsewhere?: boolean;
  home?: string;
}) {
  const [open, setOpen] = useState(false);
  const tasks = useContext(TasksContext);
  const assistants = turn.items.filter((m): m is AssistantMessage => m.type === 'assistant');
  const lastMessage = assistants[assistants.length - 1];
  const all = blocks(turn.items);
  // Waiting on the user's answer, the turn reads as ended: what it wrote
  // before asking is its reply, and the question is in its own panel.
  const ask = working ? waitingOnUser(all) : undefined;
  const asked = ask?.type === 'tool' ? ask.time.created : undefined;
  const list = ask ? withoutAsk(all, ask) : all;
  // Working, and not just waiting for the user's answer.
  const busy = working && !ask;
  const now = useNow(busy);
  const tail = list[list.length - 1];
  // The trailing group narrates the work while a step in it is still going.
  const live = busy && tail?.kind === 'steps' && stepsLive(tail.steps);

  // The reply is the prose after the last step; everything before it is the work.
  const cut = replyCut(list);
  const work = list.slice(0, cut + 1).filter((block) => block.kind !== 'error');
  const workErrors = list.slice(0, cut + 1).filter((block) => block.kind === 'error');
  const after = list.slice(cut + 1);
  const reply = replyText(after);

  const outcome = turn.idle?.outcome ?? (lastMessage?.error ? 'failed' : 'succeeded');
  const end = turn.idle?.time.created ?? asked ?? Math.max(turn.start, ...assistants.map((m) => m.time.completed ?? m.time.created));
  const elapsed = duration(Math.max(0, end - turn.start));
  // While what it's doing shows elsewhere, the line is only the way into the steps.
  const quiet = busy && workElsewhere;
  let label: string;
  if (quiet) label = doneLabel(work.flatMap((block) => (block.kind === 'steps' ? block.steps : [])));
  else if (busy) label = workingLabel(turn, now);
  else if (ask) label = `Worked for ${elapsed} · Waiting for you`;
  else if (outcome === 'interrupted') label = `Stopped after ${elapsed}`;
  else if (outcome === 'failed') label = `Failed after ${elapsed}`;
  else label = `Worked for ${elapsed}`;
  // What it left running keeps the line spinning after the turn is over.
  const leftRunning = busy
    ? 0
    : work.reduce((n, block) => n + (block.kind === 'steps' ? block.steps.filter((s) => stillRunning(s, tasks)).length : 0), 0);
  if (leftRunning > 0) label += ` · ${stillRunningLabel(leftRunning)}`;
  const spinning = (busy && !quiet) || leftRunning > 0;

  const render = (block: Block) => {
    if (block.kind === 'text') return <Markdown key={block.key} text={block.text} />;
    if (block.kind === 'error') return <ErrorBanner key={block.key} message={block.message} />;
    if (block.kind === 'note') return <Note key={block.key} message={block.message} home={home} />;
    return <Steps key={block.key} steps={block.steps} live={live && block === tail} />;
  };

  const summary = (
    <>
      {spinning && <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />}
      <Shimmer active={busy && !quiet} className="min-w-0 truncate">{label}</Shimmer>
    </>
  );

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {work.length > 0 ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className={cn(TRIGGER, 'max-w-full')} title={busy ? undefined : `Finished ${fullTime(end)}`}>
            {summary}
            <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="ml-1.5 mt-3 flex flex-col gap-4 border-l border-border/60 pl-4">{work.map(render)}</div>
          </CollapsibleContent>
        </Collapsible>
      ) : (
        ((busy && !quiet) || !!ask || (!busy && outcome !== 'succeeded')) && (
          <p className="flex min-w-0 items-center gap-1.5 text-sm text-muted-foreground" title={busy ? undefined : `Finished ${fullTime(end)}`}>
            {summary}
          </p>
        )
      )}
      {workErrors.map(render)}
      {reply ? (
        <ReplyMenu reply={reply} id={turn.id} model={lastMessage?.model}>
          {after.map(render)}
        </ReplyMenu>
      ) : (
        after.map(render)
      )}
      <TurnPreviews items={turn.items} />
      {turn.idle?.outcome === 'failed' && turn.idle.error && (
        <ErrorBanner message={turn.idle.error.message ?? 'The assistant stopped with an error'} />
      )}
      {busy && lastMessage?.retry && (
        <p className="text-xs text-muted-foreground">
          Retrying (attempt {lastMessage.retry.attempt})… {lastMessage.retry.error.message}
        </p>
      )}
      {!busy && reply && (
        <div
          className={cn(
            '-ml-2 -mt-2 flex',
            !latest && 'opacity-0 focus-within:opacity-100 group-hover/turn:opacity-100 has-[[data-speaking]]:opacity-100',
          )}
        >
          <CopyButton text={reply} label="Copy reply" />
          <ReadAloudButton text={reply} id={turn.id} />
          <MessageTime at={end} />
        </div>
      )}
    </div>
  );
}

/** Elements whose text is a paragraph, for a highlight's context. */
const PARAGRAPHS = new Set(['P', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'TD', 'TH', 'FIGCAPTION']);

/** Line endings normalized and trimmed, keeping internal line breaks. */
const normalizeText = (value: string) => value.replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').trim();

/** Text selected in a reply, as drawn, with the paragraph it's in (when that holds it whole and is more than it). */
interface ReplySelection {
  text: string;
  paragraph?: string;
}

/** The text selected inside `root`, or null when nothing in it is. */
function selectionIn(root: HTMLElement | null): ReplySelection | null {
  const selection = window.getSelection();
  if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return null;
  const text = normalizeText(selection.toString());
  if (!text) return null;
  const elementOf = (node: Node) => (node instanceof Element ? node : node.parentElement);
  for (let el = elementOf(range.commonAncestorContainer); el && root.contains(el); el = el.parentElement) {
    if (!PARAGRAPHS.has(el.tagName)) continue;
    const paragraph = normalizeText(el.textContent ?? '');
    return paragraph !== text && paragraph.includes(text) ? { text, paragraph } : { text };
  }
  return { text };
}

/**
 * The highlight of a selection in a reply: as Markdown, where it's found in
 * the reply's (`markdown`), the slice of it that draws the selection with the
 * whole reply (or the paragraphs around it) as its context
 * (markdownHighlight); else the text as drawn, with its paragraph. The
 * excerpt is in its context word for word either way, as NIP-84 has it.
 */
function replyHighlight(selected: ReplySelection, markdown: string): { text: string; context?: string } {
  const asMarkdown = markdownHighlight(normalizeText(markdown), selected.text);
  if (asMarkdown) return { text: asMarkdown.content, context: asMarkdown.context };
  return { text: selected.text, context: selected.paragraph };
}

/**
 * A reply's right-click menu: what its buttons do (Copy reply, Read aloud),
 * with Copy and Highlight on Nostr for text selected in it. The highlight
 * names the model that wrote the reply as its source, and is the reply's
 * Markdown: the excerpt as written, in the whole reply.
 */
function ReplyMenu({ reply, id, model, children }: { reply: string; id: string; model?: ModelRef; children: ReactNode }) {
  const host = useAssistantHost();
  const voice = host.useVoice();
  const { data } = useAssistantModels();
  const ref = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState<ReplySelection | null>(null);
  const source = model ? (data?.models.find((m) => modelKey(m) === modelKey(model))?.name ?? model.id) : undefined;
  const speaking = voice.speaking === id;
  const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div ref={ref} className="flex min-w-0 flex-col gap-4" onContextMenu={() => setSelected(selectionIn(ref.current))}>
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {selected ? (
          <>
            <ContextMenuItem onSelect={() => copy(selected.text)}>
              <Copy aria-hidden /> Copy
            </ContextMenuItem>
            {host.highlight && source && (
              <ContextMenuItem onSelect={() => host.highlight?.({ ...replyHighlight(selected, reply), source })}>
                <Highlighter aria-hidden /> Highlight on Nostr
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
          </>
        ) : null}
        <ContextMenuItem onSelect={() => copy(reply)}>
          <Copy aria-hidden /> Copy Reply
        </ContextMenuItem>
        {voice.available && (
          <ContextMenuItem onSelect={() => (speaking ? voice.stop() : voice.speak(reply, id))}>
            {speaking ? <Square aria-hidden /> : <Volume2 aria-hidden />} {speaking ? 'Stop Reading' : 'Read Aloud'}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The pages a turn previewed, each a card that shows its tab beside the conversation. */
function TurnPreviews({ items }: { items: SessionMessage[] }) {
  const open = useContext(PreviewOpenContext);
  if (!open) return null;
  const previews = previewsOf(items);
  if (previews.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {previews.map((preview) => (
        <button
          key={preview.uri}
          type="button"
          onClick={() => open(preview.uri)}
          title={`Show ${preview.uri}`}
          className="flex w-full max-w-md min-w-0 items-center gap-3 rounded-xl bg-foreground/[0.04] px-3 py-2.5 text-left transition-colors hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {createElement(previewIcon(preview.target), { className: 'size-4.5 shrink-0 text-ink-accent', strokeWidth: 1.75, 'aria-hidden': true })}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{preview.title}</span>
            <span className="block truncate text-xs text-muted-foreground">
              {preview.target.kind === 'server' ? preview.target.url : preview.target.path}
            </span>
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      ))}
    </div>
  );
}

/**
 * Text that's still in progress, a highlight sweeping across it while
 * `active`: a band in the foreground color, showing a copy of the text, so
 * the text itself is drawn once and only the band and copy move (the
 * shimmer-band and shimmer-copy keyframes in src/index.css). It runs as long
 * as an agent works, hours at a time, so it must cost the page no painting.
 */
function Shimmer({
  active,
  className,
  role,
  children,
}: {
  active: boolean;
  className?: string;
  role?: string;
  children: ReactNode;
}) {
  if (!active) return <span className={className} role={role}>{children}</span>;
  return (
    <span className={cn('relative text-muted-foreground', className)} role={role}>
      {children}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 hidden w-2/5 select-none overflow-hidden [mask-image:linear-gradient(90deg,transparent,#000_50%,transparent)] motion-safe:block motion-safe:animate-shimmer-band"
      >
        <span className={cn(className, 'absolute inset-y-0 left-0 w-[250%] whitespace-nowrap text-foreground motion-safe:animate-shimmer-copy')}>
          {children}
        </span>
      </span>
    </span>
  );
}

const TRIGGER =
  'flex min-w-0 items-center gap-1.5 rounded-md text-left text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** A run of steps as one line ("Read 3 files, ran a command") that opens into the list of them. */
function Steps({ steps, live }: { steps: Step[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const tasks = useContext(TasksContext);
  if (steps.length === 1 && steps[0].type === 'reasoning') return <Reasoning step={steps[0]} live={live} />;
  const failed = steps.filter((step) => step.type === 'tool' && step.state.status === 'error').length;
  const leftRunning = live ? 0 : steps.filter((step) => stillRunning(step, tasks)).length;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={cn(TRIGGER, 'max-w-full')}>
        {(live || leftRunning > 0) && <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden />}
        <Shimmer active={live} className="min-w-0 truncate" role={live ? 'status' : undefined}>
          {live ? activeLabel(steps) : doneLabel(steps)}
          {leftRunning > 0 && ` · ${stillRunningLabel(leftRunning)}`}
        </Shimmer>
        {failed > 0 && <span className="shrink-0 text-destructive">· {failed} failed</span>}
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ol className="ml-1.5 mt-2 flex flex-col gap-0.5 border-l border-border/60 pl-2">
          {steps.map((step) => (
            <li key={step.key}>{step.type === 'tool' ? <ToolStep step={step} /> : <ThoughtStep step={step} />}</li>
          ))}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}

function thoughtLabel(step: ReasoningPart, live: boolean): string {
  if (live) return 'Thinking…';
  const seconds = step.time?.completed ? Math.round((step.time.completed - step.time.created) / 1000) : 0;
  return seconds > 0 ? `Thought for ${seconds}s` : 'Thought';
}

function Reasoning({ step, live }: { step: ReasoningPart; live: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={TRIGGER}>
        <Shimmer active={live}>{thoughtLabel(step, live)}</Shimmer>
        <ChevronRight className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} aria-hidden />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Markdown text={step.text} className="mt-2 border-l border-border/60 pl-3 text-sm leading-6 text-muted-foreground" />
      </CollapsibleContent>
    </Collapsible>
  );
}

const ROW =
  'group flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-sm text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

function RowChevron({ open }: { open: boolean }) {
  return (
    <ChevronRight
      className={cn(
        'size-3.5 shrink-0 transition-transform',
        open ? 'rotate-90' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100',
      )}
      aria-hidden
    />
  );
}

function ThoughtStep({ step }: { step: ReasoningPart }) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={ROW}>
        <Lightbulb className="size-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{thoughtLabel(step, false)}</span>
        <RowChevron open={open} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <Markdown text={step.text} className="mb-2 ml-7 mt-1 text-sm leading-6 text-muted-foreground" />
      </CollapsibleContent>
    </Collapsible>
  );
}

function stillRunningLabel(n: number): string {
  return n === 1 ? '1 task still running' : `${n} tasks still running`;
}

function ToolStep({ step }: { step: ToolPart }) {
  const [open, setOpen] = useState(false);
  const background = stillRunning({ ...step, key: step.id }, useContext(TasksContext));
  const { state } = step;
  const kind = toolKind(step.name);
  const target = toolTarget(kind, state);
  const output = toolOutput(state);
  const images = toolImages(state);
  const diff = 'metadata' in state ? state.metadata?.diff : undefined;
  const command = state.status !== 'streaming' && kind.command ? str(state.input.command, false) : undefined;
  const input = state.status === 'streaming' ? state.input : (command ?? JSON.stringify(state.input, null, 2));
  const done = state.status === 'completed' || state.status === 'error';

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={ROW}>
        {createElement(kind.icon, { className: 'size-3.5 shrink-0', 'aria-hidden': true })}
        <span className="min-w-0 flex-1 truncate" title={target?.full}>
          {done && !background ? kind.past(step.name) : kind.active(step.name)}
          {target && <code className="ml-1.5 font-mono text-xs text-foreground/80">{target.short}</code>}
        </span>
        {background && <span className="shrink-0 text-xs">in the background</span>}
        <ToolStatus status={background ? 'running' : state.status} />
        <RowChevron open={open} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mb-2 ml-7 mt-1 space-y-2 rounded-lg bg-muted/50 p-2.5">
          {state.status === 'error' && <ErrorBanner message={state.error.message ?? 'The tool failed'} />}
          {typeof diff === 'string' && diff ? (
            <Diff text={diff} />
          ) : (
            input && <OutputBlock label={command ? 'Command' : 'Input'} text={input} />
          )}
          {output && <OutputBlock label="Output" text={output} />}
          <Pictures files={images} label={output ? undefined : 'Output'} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolStatus({ status }: { status: ToolState['status'] }) {
  if (status === 'completed') return null;
  if (status === 'error') return <X className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />;
  return <Loader2 className="size-3.5 shrink-0 animate-spin" aria-label="Running" />;
}

interface ToolKind {
  icon: LucideIcon;
  /** "Reading", shown while the call runs. */
  active: (name: string) => string;
  /** "Read", once it's done. */
  past: (name: string) => string;
  /** "read 3 files", for a group's summary line. */
  count: (n: number) => string;
  /** What the call acts on, from its input. */
  target?: (input: Record<string, unknown>) => string | undefined;
  /** Count distinct targets rather than calls (the same file read twice is one file). */
  distinct?: boolean;
  /** Its input is a shell command: show that rather than the JSON. */
  command?: boolean;
}

function str(value: unknown, firstLine = true): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return firstLine ? value.trim().split('\n')[0] : value.trim();
}

const filePath = (input: Record<string, unknown>) => str(input.filePath) ?? str(input.path) ?? str(input.file_path);

const counted = (one: string, many: string) => (n: number) => (n === 1 ? one : many.replace('#', String(n)));
const fixed = (text: string) => () => text;

const TOOL_KINDS: [RegExp, ToolKind][] = [
  [/(^|__)preview$/, { icon: AppWindow, active: fixed('Showing'), past: fixed('Showed'), count: counted('showed a preview', 'showed # previews'), target: (input) => str(input.title) ?? str(input.uri), distinct: true }],
  [/^(read|view|cat)$/, { icon: FileText, active: fixed('Reading'), past: fixed('Read'), count: counted('read a file', 'read # files'), target: filePath, distinct: true }],
  [/^(write|edit|patch|multiedit|apply_patch)/, { icon: FilePen, active: fixed('Editing'), past: fixed('Edited'), count: counted('edited a file', 'edited # files'), target: filePath, distinct: true }],
  [/^(execute|code)/, { icon: Braces, active: fixed('Running code'), past: fixed('Ran code'), count: counted('ran code', 'ran code # times'), target: (input) => str(input.description) }],
  [/^(bash|shell|exec|command)/, { icon: SquareTerminal, active: fixed('Running'), past: fixed('Ran'), count: counted('ran a command', 'ran # commands'), target: (input) => str(input.command), command: true }],
  [/^websearch/, { icon: Globe, active: fixed('Searching the web for'), past: fixed('Searched the web for'), count: counted('searched the web', 'searched the web # times'), target: (input) => str(input.query) }],
  [/^(webfetch|fetch|browse)/, { icon: Globe, active: fixed('Opening'), past: fixed('Opened'), count: counted('opened a page', 'opened # pages'), target: (input) => str(input.url), distinct: true }],
  [/^(grep|search)/, { icon: Search, active: fixed('Searching for'), past: fixed('Searched for'), count: counted('searched the code', 'searched the code # times'), target: (input) => str(input.pattern) ?? str(input.query) }],
  [/^(glob|list|ls|find)/, { icon: FolderSearch, active: fixed('Looking for'), past: fixed('Looked for'), count: counted('looked for files', 'looked for files # times'), target: (input) => str(input.pattern) ?? filePath(input) }],
  [/^todo/, { icon: ListTodo, active: fixed('Updating the plan'), past: fixed('Updated the plan'), count: counted('updated the plan', 'updated the plan # times') }],
  [/^(task|subagent|agent)/, { icon: Bot, active: fixed('Delegating'), past: fixed('Delegated'), count: counted('started a subagent', 'started # subagents'), target: (input) => str(input.description) }],
  [/^skill/, { icon: Sparkles, active: fixed('Loading skill'), past: fixed('Loaded skill'), count: counted('loaded a skill', 'loaded # skills'), target: (input) => str(input.id) ?? str(input.name) }],
  [/(^|__)ask_secret$/, { icon: KeyRound, active: fixed('Asking you for'), past: fixed('Asked you for'), count: counted('asked you for a secret', 'asked you for # secrets'), target: (input) => (str(input.name) ? `$${str(input.name)}` : undefined), distinct: true }],
  [/^question/, { icon: MessageCircleQuestion, active: fixed('Asking you'), past: fixed('Asked you'), count: counted('asked you a question', 'asked you # questions') }],
];

const OTHER_TOOL: ToolKind = {
  icon: Wrench,
  active: (name) => `Using ${name}`,
  past: (name) => `Used ${name}`,
  count: counted('used a tool', 'used # tools'),
  target: (input) => {
    for (const key of ['description', 'command', 'path', 'filePath', 'file_path', 'pattern', 'url', 'query', 'prompt']) {
      const value = str(input[key]);
      if (value) return value;
    }
  },
};

function toolKind(name: string): ToolKind {
  return TOOL_KINDS.find(([pattern]) => pattern.test(name.toLowerCase()))?.[1] ?? OTHER_TOOL;
}

/** What a call acts on, short (a file's name, a URL without its scheme) and in full. */
function toolTarget(kind: ToolKind, state: ToolState): { short: string; full: string } | undefined {
  if (state.status === 'streaming') return undefined;
  const full = kind.target?.(state.input);
  if (!full) return undefined;
  if (kind.target === filePath) return { short: full.replace(/\/+$/, '').split('/').pop() || full, full };
  if (/^https?:\/\//.test(full)) return { short: full.replace(/^https?:\/\//, ''), full };
  return { short: full, full };
}

function stepLabel(step: ToolPart, done: boolean): string {
  const kind = toolKind(step.name);
  const target = toolTarget(kind, step.state);
  const verb = done ? kind.past(step.name) : kind.active(step.name);
  return target ? `${verb} ${target.short}` : verb;
}

/** What the group is doing now: the newest step that's still going. */
function activeLabel(steps: Step[]): string {
  const last = steps[steps.length - 1];
  if (last.type === 'reasoning') return 'Thinking…';
  const running = steps.filter((step): step is Step & ToolPart => toolRunning(step));
  return `${stepLabel(running[running.length - 1] ?? last, false)}…`;
}

/** What the group did: "Read 3 files, edited a file, ran 2 commands". */
function doneLabel(steps: Step[]): string {
  const tools = steps.filter((step): step is Step & ToolPart => step.type === 'tool');
  if (tools.length === 0) return 'Thought';
  if (tools.length === 1) return stepLabel(tools[0], true);
  const tallies = new Map<ToolKind, { calls: number; targets: Set<string> }>();
  for (const tool of tools) {
    const kind = toolKind(tool.name);
    const tally = tallies.get(kind) ?? { calls: 0, targets: new Set<string>() };
    tally.calls++;
    const target = toolTarget(kind, tool.state);
    if (target) tally.targets.add(target.full);
    tallies.set(kind, tally);
  }
  const phrases = [...tallies].map(([kind, { calls, targets }]) => kind.count(kind.distinct && targets.size ? targets.size : calls));
  const text = phrases.join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Whether a tool's file is a picture it carries (a picture it read), which shows as one. */
function isPicture(c: ToolContent): boolean {
  return c.type === 'file' && !!c.uri && (c.uri.startsWith('data:image/') || (c.mime?.startsWith('image/') ?? false));
}

function toolOutput(state: ToolState): string {
  if (state.status === 'completed' || state.status === 'error') {
    return (state.content ?? [])
      .filter((c) => !isPicture(c))
      .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.name ?? c.mime ?? 'file'}]`))
      .join('\n');
  }
  return '';
}

/** The pictures a call returned, named for their files (a read's names its path). */
function toolImages(state: ToolState): PictureFile[] {
  if (state.status !== 'completed' && state.status !== 'error') return [];
  return (state.content ?? []).filter(isPicture).map((c) => {
    const path = c.name?.startsWith('/') ? c.name : undefined;
    return { uri: c.uri, mime: c.mime, name: path?.split('/').pop() || c.name || c.mime, path };
  });
}

type PictureFile = { uri?: string; mime?: string; name?: string; path?: string };

/** Pictures a step or notice produced, as thumbnails that open big. */
function Pictures({ files, label }: { files: PictureFile[]; label?: string }) {
  if (files.length === 0) return null;
  return (
    <div>
      {label && <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>}
      <ul className="flex flex-wrap gap-1.5" aria-label="Pictures">
        {files.map((file, index) => (
          <AttachmentItem key={`${file.path ?? ''}:${index}`} file={file} />
        ))}
      </ul>
    </div>
  );
}

/** The pictures an image request saved, from its report ("Saved image: /path/x.png (model)."). */
const SAVED_IMAGE = /(?<=^|[\s:"'(])(\/[^\n]*?\.(?:png|jpe?g|webp|gif|avif))(?=[\s).,;]|$)/gi;

function savedImages(report: string): PictureFile[] {
  const paths = new Set(Array.from(report.matchAll(SAVED_IMAGE), (m) => m[1]));
  return [...paths].map((path) => attachmentOf(path));
}

function OutputBlock({ label, text }: { label: string; text: string }) {
  const clipped = text.length > MAX_OUTPUT_CHARS;
  return (
    <div>
      <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/70 p-2 font-mono text-xs leading-relaxed">
        {clipped ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n…` : text}
      </pre>
    </div>
  );
}

function Diff({ text }: { text: string }) {
  const lines = text.slice(0, MAX_OUTPUT_CHARS).split('\n');
  return (
    <pre className="max-h-80 overflow-auto rounded-md bg-background/70 py-2 font-mono text-xs leading-relaxed">
      {lines.map((line, index) => (
        <div
          key={index}
          className={cn(
            'px-2',
            line.startsWith('+') && !line.startsWith('+++') && 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
            line.startsWith('-') && !line.startsWith('---') && 'bg-red-500/15 text-red-700 dark:text-red-300',
            line.startsWith('@@') && 'text-muted-foreground',
          )}
        >
          {line || ' '}
        </div>
      ))}
    </pre>
  );
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <p role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-foreground">
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
      <span className="min-w-0 break-words">{message}</span>
    </p>
  );
}

function Divider({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <span className="h-px flex-1 bg-border/70" />
      <span className="max-w-[70%] truncate">{children}</span>
      <span className="h-px flex-1 bg-border/70" />
    </div>
  );
}

function AgentSwitched({ agent }: { agent: string }) {
  const color = useAgentColor();
  return (
    <Divider>
      Agent: <span style={{ color: color(agent) }}>{agent}</span>
    </Divider>
  );
}

/** The summary that replaced the conversation so far in the model's context, shown as a reply. */
function Compaction({ message }: { message: Extract<SessionMessage, { type: 'compaction' }> }) {
  const summary = message.summary?.trim();
  if (message.status === 'failed') {
    return (
      <div className="flex flex-col gap-4">
        <Divider>Couldn’t summarize the conversation</Divider>
        {message.error && message.error.type !== 'aborted' && (
          <ErrorBanner message={message.error.message ?? 'The summary failed'} />
        )}
      </div>
    );
  }
  const running = message.status === 'running';
  return (
    <div className="group/turn flex min-w-0 flex-col gap-4">
      <Divider>
        <Shimmer active={running}>{running ? 'Summarizing the conversation…' : 'Conversation summarized'}</Shimmer>
      </Divider>
      {summary && <Markdown text={summary} />}
      {!running && summary && (
        <div className="-ml-2 -mt-2 flex opacity-0 focus-within:opacity-100 group-hover/turn:opacity-100">
          <CopyButton text={summary} label="Copy summary" />
        </div>
      )}
    </div>
  );
}

type SyntheticMessage = Extract<SessionMessage, { type: 'synthetic' | 'system' }>;

/** A command's leading `cd <dir> &&`, which says nothing about what it does. */
const LEADING_CD = /^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/;

/** What finished in the background and how, for its notice's line. */
function backgroundLabel(source: string, state: string | undefined): { icon: LucideIcon; text: string } {
  const how = state === 'error' ? 'failed' : state === 'cancelled' ? 'stopped' : 'finished';
  if (source === 'shell') return { icon: SquareTerminal, text: `Background command ${how}` };
  if (source === 'subagent') return { icon: Bot, text: `Subagent ${how}` };
  if (/image/i.test(source)) return { icon: Sparkles, text: `Image ${how}` };
  return { icon: Clock, text: `Background task ${how}` };
}

/**
 * The notice the session gets when work it left running finishes (a
 * background command, subagent or image): a quiet row like a tool step's,
 * naming it, that opens into what it reported.
 */
function BackgroundDone({ message }: { message: SyntheticMessage }) {
  const [open, setOpen] = useState(false);
  const { source = '', state } = message.metadata ?? {};
  const { icon, text } = backgroundLabel(source, state);
  const full = message.description?.trim() ?? '';
  const short = (source === 'shell' ? full.replace(LEADING_CD, '') : full).split('\n')[0];
  // The report comes wrapped in one element (`<shell id=… command=…>…</shell>`).
  const body = message.text.trim().replace(/^<[a-z_-]+\b[^>]*>\n?/i, '').replace(/\n?<\/[a-z_-]+>$/i, '').trim();
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={cn(ROW, '-ml-1.5 w-[calc(100%+0.75rem)]')}>
        {createElement(icon, { className: 'size-3.5 shrink-0', 'aria-hidden': true })}
        <span className="min-w-0 flex-1 truncate" title={full}>
          {text}
          {short && <code className="ml-1.5 font-mono text-xs text-foreground/80">{short}</code>}
        </span>
        {state === 'error' && <X className="size-3.5 shrink-0 text-destructive" aria-label="Failed" />}
        <RowChevron open={open} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mb-2 ml-5 mt-1 space-y-2 rounded-lg bg-muted/50 p-2.5">
          {source === 'shell' && full && <OutputBlock label="Command" text={full} />}
          {body && <OutputBlock label={source === 'shell' ? 'Output' : 'Result'} text={body} />}
          {/image/i.test(source) && state !== 'error' && <Pictures files={savedImages(body)} />}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Everything else a session records, as a quiet line, or nothing. */
function Note({ message, home }: { message: SessionMessage; home?: string }) {
  switch (message.type) {
    case 'model-switched':
      return <Divider>Model: {message.model.id}</Divider>;
    case 'agent-switched':
      return <AgentSwitched agent={message.agent} />;
    case 'location-switched':
      return <Divider>Working in {tildify(message.location.directory, home)}</Divider>;
    case 'compaction':
      return <Compaction message={message} />;
    case 'skill':
      return <Divider>Using skill: {message.name}</Divider>;
    case 'synthetic':
      if (backgroundNotice(message)) return <BackgroundDone message={message} />;
      return message.description ? <Divider>{message.description}</Divider> : null;
    case 'shell':
      return (
        <div className="rounded-lg bg-muted/50 p-2.5">
          <p className="font-mono text-xs">$ {message.command}</p>
          {message.output?.output && <OutputBlock label="Output" text={message.output.output} />}
        </div>
      );
    case 'idle':
      if (message.outcome === 'interrupted') return <Divider>Stopped</Divider>;
      if (message.outcome === 'failed' && message.error) {
        return <ErrorBanner message={message.error.message ?? 'The assistant stopped with an error'} />;
      }
      return null;
    default:
      return null;
  }
}

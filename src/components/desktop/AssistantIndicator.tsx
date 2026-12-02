import { memo, useState } from 'react';
import { Bot, Loader2, Maximize2, Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { BarPopoverContent } from '@/components/desktop/BarPopoverContent';
import { AssistantUnavailable } from '@/shared/assistant/AssistantUnavailable';
import { AssistantHostContext } from '@/shared/assistant/host';
import { usePickingHost } from '@/components/desktop/assistant/usePickingHost';
import { Composer } from '@/shared/assistant/Composer';
import { ProjectIcon } from '@/shared/assistant/ProjectIcon';
import { FormCard, PasswordCard, PermissionCard } from '@/shared/assistant/RequestCards';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useAppContext } from '@/hooks/useAppContext';
import {
  useAssistantDirectory,
  useAssistantReady,
  useAssistantSessions,
  useAssistantStatus,
  useAssistantWork,
  useDirectoryIcons,
  useHomeDirectory,
  usePendingRequests,
  usePreferredModel,
  useStartConversation,
  workKind,
  commandsUnder,
  type AssistantWork,
} from '@/hooks/useAssistant';
import { WorkIndicator } from '@/shared/assistant/WorkIndicator';
import { useToast } from '@/hooks/useToast';
import {
  cleanAssistantError,
  directoryName,
  getAssistantBridge,
  relativeTime,
  sessionTitle,
  type SessionInfo,
} from '@/lib/assistant';
import { cn } from '@/lib/utils';
import { trayFooter, trayHeader, trayRowClass, trayTitle } from './trayPanel';
import { bundledIconProps } from '@/shared/iconSizes';

const ASSISTANT_APP_ID = 'assistant';

/**
 * The assistant's robot in the menu bar: busy while the agent works, with a
 * dot when it's waiting on the user. Its panel answers what it's waiting on,
 * shows what's running and lately done, and takes a new request. Without
 * OpenCode it's dimmed, and its panel says so and installs it. Renders
 * nothing outside the Electron shell or while the assistant is off.
 */
export const AssistantMenuItem = memo(function AssistantMenuItem() {
  const { config } = useAppContext();
  const ready = useAssistantReady();
  const { data: status } = useAssistantStatus();
  // Conversations working, or still running a command or subagent they started.
  const { roots } = useAssistantWork();
  const pending = usePendingRequests();
  const [open, setOpen] = useState(false);
  // While Din's file picker is open for the composer, the panel stays open
  // (hidden, out of the picker window's way) so what's picked lands in it.
  const { host, picking } = usePickingHost();

  if (!getAssistantBridge() || !config.assistantEnabled) return null;

  const waiting = pending.permissions.length + pending.forms.length + pending.passwords.length;
  const working = ready && roots.size > 0;
  // Its panel says what's missing, and installs it.
  const missing = !!status && !status.binary && !status.installing;
  const label =
    waiting > 0
      ? `Assistant: waiting for you`
      : working
        ? `Assistant: ${roots.size} working`
        : missing
          ? 'Assistant: OpenCode isn’t installed'
          : 'Assistant';

  return (
    <Popover open={open} onOpenChange={(next) => (next || !picking) && setOpen(next)}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          title={label}
          className={cn(
            'relative size-7 rounded-md hover:bg-foreground/10 hover:text-foreground',
            working || waiting > 0 ? 'text-ink-accent' : missing ? 'text-muted-foreground' : 'text-foreground/90',
          )}
        >
          <Bot className={cn('size-4.5', working && waiting === 0 && 'motion-safe:animate-status-pulse')} />
          {waiting > 0 && (
            <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-primary ring-2 ring-background" />
          )}
        </Button>
      </PopoverTrigger>
      <BarPopoverContent
        align="end"
        aria-hidden={picking || undefined}
        className={cn('w-96 p-0', picking && 'invisible pointer-events-none')}
      >
        <AssistantHostContext value={host}>
          <AssistantPanel onDone={() => setOpen(false)} />
        </AssistantHostContext>
      </BarPopoverContent>
    </Popover>
  );
});

function AssistantPanel({ onDone }: { onDone: () => void }) {
  const ready = useAssistantReady();
  const { open } = useWindowActions();
  /** Show a conversation in the Assistant; `spoken` when its message was dictated, for the reply to be read aloud. */
  const show = (sessionID?: string, spoken = false) => {
    const nonce = Date.now();
    open(ASSISTANT_APP_ID, { sessionID, directory: undefined, nonce, speakReply: spoken ? nonce : undefined });
    onDone();
  };

  return (
    <div className="flex max-h-[min(36rem,80vh)] flex-col">
      <div className={cn(trayHeader, 'justify-start gap-2.5')}>
        <img {...bundledIconProps('/icons/apps/assistant.png')} alt="" className="size-6 object-contain" />
        <h2 className={cn(trayTitle, 'flex-1')}>Assistant</h2>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          aria-label="Assistant settings"
          title="Settings"
          onClick={() => {
            open('settings', { section: 'assistant' });
            onDone();
          }}
        >
          <Settings2 className="size-3.5" aria-hidden />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground hover:text-foreground"
          aria-label="Open the Assistant"
          title="Open the Assistant"
          onClick={() => show()}
        >
          <Maximize2 className="size-3.5" aria-hidden />
        </Button>
      </div>
      {ready ? <ReadyPanel onShow={show} onDone={onDone} /> : <AssistantUnavailable compact />}
    </div>
  );
}

function ReadyPanel({ onShow, onDone }: { onShow: (sessionID?: string, spoken?: boolean) => void; onDone: () => void }) {
  const { data: sessions, isLoading } = useAssistantSessions();
  const work = useAssistantWork();
  const { busy } = work;
  const pending = usePendingRequests();
  const home = useHomeDirectory();
  const directory = useAssistantDirectory();
  const { model } = usePreferredModel();
  const start = useStartConversation();
  const { toast } = useToast();

  const all = sessions ?? [];
  const recent = [
    ...all.filter((s) => busy.has(s.id)),
    ...all.filter((s) => !busy.has(s.id) && !s.time.archived).slice(0, 5),
  ];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {(pending.permissions.length > 0 || pending.forms.length > 0 || pending.passwords.length > 0) && (
        <section aria-label="Waiting for you" className="space-y-2 p-3">
          {pending.permissions.map((request) => (
            <PermissionCard key={request.id} request={request} className="p-3" />
          ))}
          {pending.forms.map((form) => (
            <FormCard key={form.id} form={form} className="p-3" />
          ))}
          {pending.passwords.map((request) => (
            <PasswordCard key={request.requestId} request={request} className="p-3" />
          ))}
        </section>
      )}

      <div className="p-3">
        <Composer
          busy={start.isPending}
          secrets
          placeholder="Ask the assistant…"
          className="rounded-xl"
          onSubmit={(text, files, { spoken }) =>
            start.mutateAsync(
              { text, files, model, directory },
              {
                onSuccess: (session) => onShow(session.id, spoken),
                onError: (error) =>
                  toast({ title: 'Couldn’t ask the assistant', description: cleanAssistantError(error), variant: 'destructive' }),
              },
            )
          }
        />
        <p className="mt-1.5 px-1 text-xs text-muted-foreground">Super+A asks from anywhere.</p>
      </div>

      {isLoading ? (
        <p className="flex items-center gap-2 px-4 pb-4 text-sm text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden /> Loading conversations…
        </p>
      ) : (
        recent.length > 0 && (
          <SessionSection title="Recent" sessions={recent} work={work} home={home} onShow={(id) => onShow(id)} />
        )
      )}
      <div className={trayFooter}>
        <button
          type="button"
          onClick={() => {
            onShow();
            onDone();
          }}
          className={cn(trayRowClass(), 'font-medium text-ink-accent')}
        >
          All conversations
        </button>
      </div>
    </div>
  );
}

function SessionSection({
  title,
  sessions,
  work,
  home,
  onShow,
}: {
  title: string;
  sessions: SessionInfo[];
  work: AssistantWork;
  home?: string;
  onShow: (sessionID: string) => void;
}) {
  const icons = useDirectoryIcons([...new Set(sessions.map((s) => s.location.directory))]);
  return (
    <section aria-label={title} className="pb-2">
      <h3 className="px-4 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      <ul>
        {sessions.map((session) => {
          const kind = workKind(work, session.id);
          return (
          <li key={session.id}>
            <button
              type="button"
              onClick={() => onShow(session.id)}
              className="flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            >
              {kind ? (
                <WorkIndicator kind={kind} commands={commandsUnder(work, session.id).length} className="text-ink-accent" />
              ) : (
                <ProjectIcon
                  src={icons.get(session.location.directory)}
                  fallback={<Bot className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                />
              )}
              <span className="min-w-0 flex-1 truncate text-sm">{sessionTitle(session)}</span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {directoryName(session.location.directory, home)} · {relativeTime(session.time.updated)}
              </span>
            </button>
          </li>
          );
        })}
      </ul>
    </section>
  );
}

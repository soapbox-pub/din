import { Sparkles } from 'lucide-react';
import { getAgentBrowserBridge, useAssistantInTab } from '@/lib/agentBrowser';
import { PillButton } from '@/shared/appChrome';

/**
 * Over a browser tab's page while the Assistant works in it, with Stop,
 * which keeps it out of the tab a while; or while it's left something there
 * to the user (signing in, a code, paying), saying what, with Done. Its
 * parent is the page's positioned frame.
 */
export function AssistantTabNotice({ wcId }: { wcId: number | null }) {
  const state = useAssistantInTab(wcId);
  const bridge = getAgentBrowserBridge();
  if (!state || !bridge || wcId === null || (!state.working && !state.handoff)) return null;
  const handoff = state.handoff;
  return (
    <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center px-3">
      <div
        role="status"
        className="pointer-events-auto flex max-w-xl min-w-0 items-center gap-3 rounded-full glass-surface py-1.5 pr-1.5 pl-4 text-sm text-popover-foreground shadow-lg"
      >
        <Sparkles className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} aria-hidden />
        <span className="min-w-0 truncate" title={handoff?.reason}>
          {handoff ? handoff.reason : 'The Assistant is using this tab'}
        </span>
        <PillButton
          size="sm"
          variant={handoff ? 'primary' : 'outline'}
          onClick={() => void (handoff ? bridge.done(wcId) : bridge.stop(wcId)).catch(() => {})}
        >
          {handoff ? 'Done' : 'Stop'}
        </PillButton>
      </div>
    </div>
  );
}

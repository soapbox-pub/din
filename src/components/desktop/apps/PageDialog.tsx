import { useEffect, useId, useRef, useState } from 'react';
import { getBrowserBridge, type PageDialog as PageDialogInfo } from '@/lib/browser';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { glassPanel } from '@/shared/appChromeStyles';
import { cn } from '@/lib/utils';

/** The alert(), confirm() or prompt() a guest is showing (electron/page-dialogs.mts), or null. */
function usePageDialog(wcId: number | null): PageDialogInfo | null {
  const [state, setState] = useState<{ wcId: number | null; dialog: PageDialogInfo | null }>({ wcId, dialog: null });

  useEffect(() => {
    const bridge = getBrowserBridge();
    if (!bridge || wcId === null) return;
    let live = true;
    let heard = false;
    const unsubscribe = bridge.onPageDialog((update) => {
      if (update.wcId !== wcId) return;
      heard = true;
      setState({ wcId, dialog: update.dialog });
    });
    bridge.pageDialogOf(wcId).then((dialog) => {
      if (live && !heard) setState({ wcId, dialog });
    }).catch(() => {});
    return () => {
      live = false;
      unsubscribe();
    };
  }, [wcId]);

  return state.wcId === wcId ? state.dialog : null;
}

/** Who's speaking: the frame's host, or "This page" for an address with none (data:, file:). */
function speaker(dialog: PageDialogInfo): string {
  let host = '';
  try {
    const url = new URL(dialog.url);
    if (/^(https?|nsite):$/.test(url.protocol)) host = url.host;
  } catch {
    // Not an address: say no more than "this page".
  }
  if (!host) return dialog.embedded ? 'An embedded page on this page says' : 'This page says';
  return dialog.embedded ? `An embedded page at ${host} says` : `${host} says`;
}

/**
 * A page's alert(), confirm() or prompt(), over the tab or web app window it
 * came from and nothing else, as Chrome draws its own over the page: the page
 * waits for the answer, but the user can switch tabs, close this one or go
 * elsewhere (which answers Cancel). Renders nothing while nothing is asking.
 */
export function PageDialog({ wcId, active = true, onDone }: {
  /** The guest it covers, or null before it attaches. */
  wcId: number | null;
  /** Whether the tab is showing; a background tab's dialog takes no focus. */
  active?: boolean;
  /** Called once the user has answered, to give the page the keyboard back. */
  onDone?: () => void;
}) {
  const dialog = usePageDialog(wcId);
  if (!dialog) return null;
  return <PageDialogCard key={dialog.id} dialog={dialog} active={active} onDone={onDone} />;
}

function PageDialogCard({ dialog, active, onDone }: { dialog: PageDialogInfo; active: boolean; onDone?: () => void }) {
  const id = useId();
  const [value, setValue] = useState(dialog.defaultValue);
  const [suppress, setSuppress] = useState(false);
  const [answered, setAnswered] = useState(false);
  const okRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Take the keyboard when the tab shows, never from behind.
  useEffect(() => {
    if (!active) return;
    if (dialog.type === 'prompt') {
      inputRef.current?.focus();
      inputRef.current?.select();
    } else {
      okRef.current?.focus();
    }
  }, [active, dialog.type]);

  const answer = (ok: boolean) => {
    const bridge = getBrowserBridge();
    if (!bridge || answered) return;
    setAnswered(true);
    // The dialog comes down when main says it's settled; a failure to deliver
    // means it's gone already (the page left), so there's nothing to retry.
    bridge.answerPageDialog(dialog.id, ok, dialog.type === 'prompt' && ok ? value : null, suppress).catch(() => {});
    onDone?.();
  };

  const hasCancel = dialog.type !== 'alert';

  return (
    <div
      className="absolute inset-0 z-30 flex justify-center overflow-auto bg-black/25 px-4 pt-12 pb-6 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        // Escape is Cancel; an alert has only OK.
        answer(!hasCancel);
      }}
    >
      <form
        role="alertdialog"
        aria-labelledby={`${id}-title`}
        aria-describedby={dialog.message ? `${id}-message` : undefined}
        className={cn(
          glassPanel,
          'h-fit w-full max-w-md p-6 shadow-xl motion-safe:animate-in motion-safe:slide-in-from-top-2 motion-safe:duration-200',
        )}
        onSubmit={(e) => {
          e.preventDefault();
          answer(true);
        }}
      >
        <h2 id={`${id}-title`} className="text-base font-semibold text-foreground break-words">
          {speaker(dialog)}
        </h2>
        {dialog.message && (
          <p
            id={`${id}-message`}
            className="mt-2 max-h-[50vh] overflow-auto text-base leading-relaxed whitespace-pre-wrap break-words text-foreground/90 select-text"
          >
            {dialog.message}
          </p>
        )}
        {dialog.type === 'prompt' && (
          <Input
            ref={inputRef}
            aria-label={dialog.message || 'Answer'}
            className="mt-4 h-10"
            value={value}
            disabled={answered}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setValue(e.target.value)}
          />
        )}
        {dialog.canSuppress && (
          <div className="mt-4 flex items-center gap-2">
            <Checkbox
              id={`${id}-suppress`}
              checked={suppress}
              disabled={answered}
              onCheckedChange={(checked) => setSuppress(checked === true)}
            />
            <Label htmlFor={`${id}-suppress`} className="text-sm font-normal text-muted-foreground">
              Don't let this page show more dialogs
            </Label>
          </div>
        )}
        <div className="mt-6 flex justify-end gap-2">
          {hasCancel && (
            <Button type="button" variant="outline" disabled={answered} onClick={() => answer(false)}>
              Cancel
            </Button>
          )}
          <Button ref={okRef} type="submit" disabled={answered}>
            OK
          </Button>
        </div>
      </form>
    </div>
  );
}

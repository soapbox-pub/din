import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, TriangleAlert } from 'lucide-react';

import { AnkhAuth } from '@/components/auth/AnkhAuth';
import { AnkhPersonRow } from '@/components/auth/AnkhPerson';
import type { AnkhPromptItem } from '@/components/desktop/AnkhBridgeHost';
import { Artwork, Message, Person, ReplacementWarning } from '@/components/desktop/SignerPrompt';
import { EmbeddedEvent } from '@/components/EmbeddedEvent';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { useAnkhAccounts } from '@/hooks/useAnkh';
import { useSiteIdentity } from '@/hooks/useSiteIdentity';
import { describeRule, headingOf, isBroad, warningOf, warningsOf } from '@/lib/ankhSigner/labels';
import { getNostrAccount, nostrPubkeyOf } from '@/lib/ankhSigner/nostrKey';
import type { AnkhDecision, AnkhQuestion, ConnectAnswer } from '@/lib/ankhSigner/protocol';
import { parseDraftEvent } from '@/lib/draftEvent';
import { cn } from '@/lib/utils';
import { chosenClass, focusRing } from '@/shared/appChromeStyles';

/** A page can time a question to land under a click it invited, so its buttons wait this long. */
const ARM_MS = 500;

/** The question that window.ankh asks right now, as a Din-level dialog: SignerPrompt, for Ankh. */
export default function AnkhPrompt({
  item,
  onDismiss,
  onConnect,
  onDecide,
}: {
  item: AnkhPromptItem;
  /** Closed without an answer, which is a no. */
  onDismiss: () => void;
  onConnect: (answer: ConnectAnswer) => void;
  onDecide: (decision: AnkhDecision) => void;
}) {
  const armed = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => (armed.current = true), ARM_MS);
    return () => clearTimeout(timer);
  }, []);
  const once = <T,>(answer: (given: T) => void) => (given: T) => {
    if (armed.current) answer(given);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onDismiss()}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-sm"
        // Nothing focused to answer with: a page that asks while the user is
        // typing mustn't have their Enter press Allow.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        {item.type === 'connect' ? <Connect item={item} onAnswer={once(onConnect)} /> : <Ask item={item} onAnswer={once(onDecide)} />}
      </DialogContent>
    </Dialog>
  );
}

function Header({ item, title, detail }: { item: AnkhPromptItem; title: string; detail?: string }) {
  const identity = useSiteIdentity(item.request.origin);
  return (
    <DialogHeader className="items-center gap-0 px-6 pt-6 text-center sm:text-center">
      <span aria-hidden>
        <Artwork request={item.request} identity={identity} />
      </span>
      <DialogTitle className="mt-4 text-base leading-snug text-balance break-words">{title}</DialogTitle>
      <DialogDescription className={detail ? 'mt-1 text-balance break-words' : 'sr-only'}>{detail ?? item.request.origin}</DialogDescription>
    </DialogHeader>
  );
}

const Body = ({ children }: { children: ReactNode }) => <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pt-4">{children}</div>;
const Footer = ({ children }: { children: ReactNode }) => <DialogFooter className="flex-col gap-2 p-6 sm:flex-col">{children}</DialogFooter>;

// ---------------------------------------------------------------------------
// Connecting

interface ConnectProps {
  item: AnkhPromptItem & { type: 'connect' };
  onAnswer: (answer: ConnectAnswer) => void;
}

function Connect(props: ConnectProps) {
  const { isLoading } = useAnkhAccounts();
  return isLoading ? <Header item={props.item} title="Connect to Ankh?" /> : <ConnectAs {...props} />;
}

function ConnectAs({ item, onAnswer }: ConnectProps) {
  const { permissions, held, claimed } = item.question;
  const { accounts, current } = useAnkhAccounts();
  const usable = accounts.filter((a) => !a.ended);
  const site = useSiteIdentity(item.request.origin);
  const who = `“${site.name}”`;
  const id = useId();
  const [chosen, setChosen] = useState<string>();
  /** Until the user is done with it: making an account goes on, to its profile, once there is one. */
  const [adding, setAdding] = useState(usable.length === 0);
  const [onPermissions, setOnPermissions] = useState(false);
  const [switches, setSwitches] = useState<Record<number, boolean>>({});

  // The one signed in first, unless the site has it already.
  const account =
    usable.find((a) => a.identity === chosen) ??
    [...(current ? [current] : []), ...usable].find((a) => !a.ended && !held.includes(a.identity)) ??
    usable[0];

  if (adding || !account) {
    return (
      <>
        <Header item={item} title={`Use Ankh on ${who}?`} detail="It wants to use an Ankh account, and there’s none on this computer yet." />
        <Body>
          <AnkhAuth signup onDone={() => setAdding(false)} />
        </Body>
        <Footer>
          <Button variant="secondary" onClick={() => onAnswer('refuse')}>
            Not now
          </Button>
        </Footer>
      </>
    );
  }

  const offered = permissions
    .map((permission, i) => ({ ...permission, i }))
    .filter(({ rule }) => (rule.method === 'derive' ? account.whole : !rule.method.startsWith('nostr-') || nostrPubkeyOf(account) !== null));
  const nostrAccount = offered.some(({ rule }) => rule.method.startsWith('nostr-')) ? getNostrAccount(account.identity) : null;
  const isOn = (i: number) => switches[i] ?? !isBroad(permissions[i].rule);
  const allow = () => onAnswer({ identity: account.identity, allowed: offered.filter(({ i }) => isOn(i)).map(({ rule }) => rule) });
  const another = held.length > 0;
  const connectLabel = another ? 'Sign in' : 'Connect';

  if (onPermissions) {
    return (
      <>
        <Header
          item={item}
          title={`Let ${who} do these without asking?`}
          detail="Turn off anything you’d rather be asked about each time. You can change this later in Settings, under Connected apps."
        />
        <Body>
          <ul className="rounded-xl bg-muted/50">
            {offered.map(({ rule, kind, i }, n) => {
              const warning = warningOf(rule, kind);
              return (
                <li key={i} className="px-3">
                  <div className={cn('flex min-h-12 items-center gap-3 py-2', n > 0 && 'border-t border-border/60')}>
                    <label htmlFor={`${id}-${i}`} className="min-w-0 flex-1 cursor-pointer text-sm">
                      <span className="block break-words">{describeRule(rule)}</span>
                      {warning && <span className="block text-xs text-destructive">{warning}</span>}
                    </label>
                    <Switch id={`${id}-${i}`} checked={isOn(i)} onCheckedChange={(on) => setSwitches((before) => ({ ...before, [i]: on }))} />
                  </div>
                </li>
              );
            })}
          </ul>
          {nostrAccount && <Person label="On Nostr, as" pubkey={nostrAccount} />}
        </Body>
        <Footer>
          <Button onClick={allow}>{connectLabel}</Button>
          <Button variant="secondary" onClick={() => setOnPermissions(false)}>
            Back
          </Button>
          <Button variant="ghost" onClick={() => onAnswer('refuse')}>
            Not now
          </Button>
        </Footer>
      </>
    );
  }

  return (
    <>
      <Header
        item={item}
        title={another ? `Sign in to ${who} with another account?` : `Connect ${who} to Ankh?`}
        detail="It will see who you are on Ankh, and has to ask before it does anything that you don’t allow."
      />
      <Body>
        {claimed && claimed !== site.name && <p className="text-center text-xs break-words text-muted-foreground">It calls itself “{claimed.slice(0, 100)}”, which anyone could.</p>}
        <div role="radiogroup" aria-label="Account" className="-mx-2 space-y-0.5">
          {usable.map(({ identity }) => (
            <button
              key={identity}
              type="button"
              role="radio"
              aria-checked={identity === account.identity}
              onClick={() => setChosen(identity)}
              className={cn(
                'flex h-12 w-full shrink-0 items-center gap-3 rounded-xl px-3 text-left transition-colors',
                focusRing,
                identity === account.identity ? chosenClass : 'hover:bg-foreground/5',
              )}
            >
              <AnkhPersonRow identity={identity} note={held.includes(identity) ? 'Already signed in here' : undefined} />
              {identity === account.identity && <Check className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} aria-hidden />}
            </button>
          ))}
        </div>
      </Body>
      <Footer>
        <Button onClick={() => (offered.length > 0 ? setOnPermissions(true) : allow())}>{offered.length > 0 ? 'Continue' : connectLabel}</Button>
        <Button variant="secondary" onClick={() => onAnswer('refuse')}>
          Not now
        </Button>
        {!another && (
          <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => onAnswer('block')}>
            Block this site
          </Button>
        )}
      </Footer>
    </>
  );
}

// ---------------------------------------------------------------------------
// Asking for one thing

function Ask({ item, onAnswer }: { item: AnkhPromptItem & { type: 'ask' }; onAnswer: (decision: AnkhDecision) => void }) {
  const { question, identity } = item;
  const { accounts } = useAnkhAccounts();
  const site = useSiteIdentity(item.request.origin);
  const { title, detail } = headingOf(question, `“${site.name}”`);
  const nuke = question.ask === 'nostr-sign' && question.replacement?.severity === 'nuke';
  return (
    <>
      <Header item={item} title={title} detail={detail} />
      <Body>
        {warningsOf(question).map((warning) => (
          <div key={warning} role="note" className="flex gap-2 rounded-xl bg-destructive/10 px-3 py-2.5 text-sm">
            <TriangleAlert className="mt-0.5 size-4.5 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden />
            <p className="min-w-0 break-words">{warning}</p>
          </div>
        ))}
        {'pubkey' in question && getNostrAccount(identity) && <Person label="As" pubkey={question.pubkey} />}
        <Details question={question} />
        {accounts.length > 1 && (
          <div className="flex items-center gap-3 rounded-xl bg-muted/50 px-3 py-2">
            <AnkhPersonRow identity={identity} />
          </div>
        )}
        {question.always && (
          <p className="text-xs break-words text-muted-foreground">“Always allow” is for: {question.always.map(describeRule).join('; ')}.</p>
        )}
      </Body>
      <Footer>
        {nuke ? (
          // Keeping what's there is the easy answer.
          <>
            <Button onClick={() => onAnswer('refuse')}>Don’t replace</Button>
            <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => onAnswer('once')}>
              Replace anyway
            </Button>
          </>
        ) : (
          <>
            <Button onClick={() => onAnswer('once')}>Allow</Button>
            {question.always && (
              <Button variant="secondary" onClick={() => onAnswer('always')}>
                Always allow
              </Button>
            )}
            <Button variant="ghost" onClick={() => onAnswer('refuse')}>
              Don’t allow
            </Button>
            {question.always && (
              <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => onAnswer('refuse-always')}>
                Never allow
              </Button>
            )}
          </>
        )}
      </Footer>
    </>
  );
}

function Raw({ value }: { value: unknown }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
        <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" aria-hidden />
        Details
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="mt-2 max-h-48 overflow-auto rounded-xl bg-muted/50 p-3 font-mono text-xs break-all whitespace-pre-wrap">{JSON.stringify(value, null, 2)}</pre>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** What's asked for, in full, with what a person would read of it first. */
function Details({ question: q }: { question: AnkhQuestion }) {
  switch (q.ask) {
    case 'sign': {
      const { content } = q.record.body;
      return (
        <>
          {typeof content === 'string' && content && <Message>{content}</Message>}
          <Raw value={{ ...q.record, sig: undefined }} />
        </>
      );
    }
    case 'decrypt':
      return null;
    case 'derive':
      return <p className="text-center text-sm break-words text-muted-foreground">For “{q.info}”</p>;
    case 'nostr-key':
      return <p className="font-mono text-xs break-all text-muted-foreground">{q.pubkey}</p>;
    case 'nostr-sign': {
      const draft = parseDraftEvent(q.event);
      return (
        <>
          {draft && <EmbeddedEvent event={draft} pubkey={q.pubkey} />}
          {q.replacement && <ReplacementWarning judgement={q.replacement} />}
          <Raw value={q.event} />
        </>
      );
    }
    case 'nostr-encrypt':
      return (
        <>
          <Person label="To" pubkey={q.peer} />
          <Message>{q.text}</Message>
        </>
      );
    case 'nostr-decrypt':
      return (
        <>
          <Person label="With" pubkey={q.peer} />
          {/* A secret is better kept off the screen. */}
          {!q.guard && q.text && <Message>{q.text}</Message>}
        </>
      );
  }
}

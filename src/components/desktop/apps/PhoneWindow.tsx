import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type FormEvent, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ArrowUp, Bot, Copy, Grid3x3, Headphones, Lock, Mic, MicOff, Monitor, Pause, Phone, Play, Smartphone, X } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { NativeSelect } from '@/components/ui/native-select';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAppContext } from '@/hooks/useAppContext';
import { usePhoneState } from '@/hooks/usePhone';
import { useSpeech } from '@/hooks/useSpeech';
import type { AppComponentProps } from '@/lib/apps';
import { getPhoneDesktopBridge, type PhoneBridge, type PhoneCall, type PhoneCallAgent, type PhoneCallLine } from '@/lib/phone';
import { useAssistantIntegrations } from '@/hooks/useAssistant';
import { callName, describeCall, isAssistants, isNumber, isOngoing, matchPeople, notRealtime, realtimeProblem, recentPeople, REALTIME_VOICE, speaker, usePhoneCalls, useSeconds, type CallablePerson } from '@/lib/phoneCalls';
import { callVoice, hasMyVoice } from '@/lib/speech';
import { cn } from '@/lib/utils';
import { SearchField, ToolButton } from '@/shared/appChrome';
import { focusRing, toolIcon } from '@/shared/appChromeStyles';
import { MY_VOICE } from '@/shared/myVoice';
import { PanelError, PanelHero, PanelWindow } from '@/shared/panelWindow';
import { PersonAvatar } from '@/shared/PersonAvatar';
import { cleanPhoneError, formatAddress, phoneDigits } from '@/shared/phone';

/**
 * Phone: someone to call, or the call going on, laid out as a phone's is. A
 * call of the user's own is who it's with over big round buttons; one the
 * Assistant makes is a conversation, as in Messages, with a field to tell it
 * something the other side can't hear, and buttons to listen in and to take
 * the call over.
 * It stays open on how a call went. Closing it doesn't end a call.
 */
export function PhoneWindow({ windowId, params }: AppComponentProps) {
  useWindowTitle('Phone');
  useOwnWindowHeader();
  const phone = getPhoneDesktopBridge();
  const calls = usePhoneCalls();
  const { close } = useWindowActions();
  const at = String(params?.at ?? '');
  // The call last seen here stays up once it's over, until something else is asked for.
  const [shown, setShown] = useState<{ id: string; at: string } | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const ongoing = calls.find((c) => isOngoing(c) && c.state !== 'incoming') ?? calls.find(isOngoing);
  if (ongoing && (shown?.id !== ongoing.id || shown.at !== at)) setShown({ id: ongoing.id, at });
  const call = ongoing ?? (shown && shown.at === at ? calls.find((c) => c.id === shown.id) : undefined);

  if (!phone) {
    return (
      <Frame>
        <Empty title="Not available here" subtitle="Calls need the Din desktop shell; they aren’t available in a plain browser." />
      </Frame>
    );
  }
  if (call) {
    const leave = () => {
      setShown(null);
      setFresh(at);
    };
    const props = { phone, call, onNew: leave, onClose: () => close(windowId) };
    return <Frame>{call.agent ? <AssistantCall key={call.id} {...props} agent={call.agent} /> : <OwnCall key={call.id} {...props} />}</Frame>;
  }
  // After a call, the window starts over rather than going back to who it was opened to call.
  const asked = fresh !== at;
  return (
    <Dialer
      key={`${at}:${asked}`}
      phone={phone}
      calls={calls}
      to={asked && typeof params?.to === 'string' ? params.to : ''}
      phoneId={typeof params?.phoneId === 'string' ? params.phoneId : null}
      callNow={asked && params?.call === true}
    />
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <PanelWindow title="Phone" icon={<Phone className="size-5" strokeWidth={1.75} aria-hidden />} region={WindowDragRegion} controls={<WindowControls />} bare>
      {children}
    </PanelWindow>
  );
}

function Empty({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <div className="grid min-h-0 flex-1 place-items-center p-6">
      <PanelHero icon={<Smartphone className="text-ink-accent" strokeWidth={1.5} />} title={title} subtitle={subtitle} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

type Glyph = ComponentType<{ className?: string; strokeWidth?: number }>;

/** The handset, solid, as it is on a call button; and put down, on the one that ends a call. */
const Handset: Glyph = ({ className }) => <Phone className={cn(className, 'fill-current')} strokeWidth={0.5} />;
const HandsetDown: Glyph = ({ className }) => <Phone className={cn(className, 'rotate-[135deg] fill-current')} strokeWidth={0.5} />;

type Tone = 'neutral' | 'on' | 'call' | 'end' | 'accent';

const TONES: Record<Tone, string> = {
  neutral: 'bg-foreground/10 text-foreground clay group-hover:bg-foreground/15',
  // Turned on (muted, held, the keypad out): the inverse, as a phone's are.
  on: 'bg-foreground text-background',
  call: 'bg-success text-background clay group-hover:brightness-110',
  end: 'bg-destructive text-white clay group-hover:brightness-110',
  accent: 'bg-pigment text-primary-foreground clay-pigment group-hover:brightness-110',
};

/** A big round button with its name under it: every one the same size, whatever it does. */
function RoundButton({
  icon: Icon,
  label,
  tone = 'neutral',
  className,
  ...props
}: ComponentProps<'button'> & { icon: Glyph; label: string; tone?: Tone }) {
  return (
    <button
      type="button"
      {...props}
      className={cn('group flex w-20 flex-col items-center gap-2 rounded-2xl text-xs whitespace-nowrap text-foreground outline-none disabled:pointer-events-none disabled:opacity-40', className)}
    >
      <span
        aria-hidden
        className={cn(
          'grid size-14 place-items-center rounded-full transition-[background-color,color,filter,transform] group-focus-visible:ring-2 group-focus-visible:ring-ring/60 group-active:scale-95 motion-reduce:transition-none',
          TONES[tone],
        )}
      >
        <Icon className="size-6" strokeWidth={1.75} />
      </span>
      {label}
    </button>
  );
}

/** A capsule that shares its row evenly with the ones beside it. */
function WideButton({ tone = 'neutral', className, ...props }: ComponentProps<'button'> & { tone?: Tone }) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        'group flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-full px-4 text-[15px] font-medium transition-[background-color,filter] motion-reduce:transition-none',
        'disabled:pointer-events-none disabled:opacity-40',
        TONES[tone],
        tone === 'neutral' ? 'hover:bg-foreground/15' : 'hover:brightness-110',
        focusRing,
        className,
      )}
    />
  );
}

/** Who it is, large: their picture, their name and a line or two under it. */
function Who({ name, number, children }: { name: string; number: string; children?: ReactNode }) {
  return (
    <header className="flex max-w-full flex-col items-center px-6 text-center">
      <PersonAvatar people={[{ name, address: number }]} className="size-24 text-4xl" />
      <h1 className="mt-4 max-w-full font-[family-name:var(--font-title)] text-2xl font-semibold break-words">{formatAddress(name)}</h1>
      <div className="mt-1 flex flex-col gap-0.5 text-[15px] text-muted-foreground tabular-nums">{children}</div>
    </header>
  );
}

const KEYS: [string, string][] = [
  ['1', ''], ['2', 'ABC'], ['3', 'DEF'], ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'], ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'], ['*', ''], ['0', '+'], ['#', ''],
];

function Keypad({ onKey }: { onKey: (key: string) => void }) {
  return (
    <div className="grid grid-cols-3 gap-x-5 gap-y-3" role="group" aria-label="Keypad">
      {KEYS.map(([key, letters]) => (
        <button
          key={key}
          type="button"
          aria-label={key}
          onClick={() => onKey(key)}
          className={cn('flex size-16 flex-col items-center justify-center rounded-full bg-foreground/[0.08] clay hover:bg-foreground/[0.13] active:bg-foreground/20', focusRing)}
        >
          <span className="text-2xl leading-7 tabular-nums">{key}</span>
          {letters && <span className="text-[10px] leading-3 font-medium tracking-widest text-muted-foreground">{letters}</span>}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Calling someone
// ---------------------------------------------------------------------------

/** A `tel:` link's number, or whatever was given. */
function numberOf(to: string): string {
  if (!/^tel:/i.test(to)) return to;
  try {
    return decodeURIComponent(to.slice(4).split(';')[0]);
  } catch {
    return to.slice(4);
  }
}

function Dialer({ phone, calls, to, phoneId, callNow }: { phone: PhoneBridge; calls: PhoneCall[]; to: string; phoneId: string | null; callNow: boolean }) {
  const state = usePhoneState();
  const { config } = useAppContext();
  const phones = useMemo(() => state.data?.phones ?? [], [state.data]);
  const [picked, setPicked] = useState<string | null>(phoneId);
  const from = phones.find((p) => p.id === picked) ?? phones.find((p) => p.calls) ?? phones.find((p) => p.status === 'connected') ?? phones[0];
  const contacts = useQuery({ queryKey: ['phone', 'contacts', from?.id], queryFn: () => phone.contacts(from!.id), enabled: !!from, staleTime: 60_000 });
  const conversations = useQuery({ queryKey: ['phone', 'conversations', from?.id], queryFn: () => phone.conversations(from!.id), enabled: !!from, staleTime: 60_000 });

  const [typed, setTyped] = useState(() => formatAddress(numberOf(to)));
  const [keypad, setKeypad] = useState(false);
  const [chosen, setChosen] = useState<CallablePerson | null>(null);
  const [back, setBack] = useState(false);
  const [assistant, setAssistant] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const known = useMemo(() => matchPeople(typed, contacts.data ?? [], conversations.data ?? []), [typed, contacts.data, conversations.data]);
  const recent = useMemo(() => recentPeople(calls, conversations.data ?? []).slice(0, 12), [calls, conversations.data]);
  const typedNumber = isNumber(typed) ? typed.trim() : null;
  /** Who a number is, when a phone knows. */
  const personFor = useCallback(
    (number: string): CallablePerson => known.find((p) => phoneDigits(p.number) === phoneDigits(number)) ?? { name: number, number },
    [known],
  );
  // Opened with someone to call: straight to them. A link never dials.
  const given = !back && to ? (typedNumber ? personFor(typedNumber) : known.length === 1 ? known[0] : null) : null;
  const person = chosen ?? given;

  const dial = useCallback(
    async (number: string, goal?: string, voice?: string) => {
      if (!from) return;
      setBusy(true);
      setError(null);
      try {
        const realtime = voice === REALTIME_VOICE;
        await phone.dial(from.id, number, goal ? { goal, voice: realtime || !voice ? callVoice(config) : voice, realtime, listen: config.phoneAssistantListen } : undefined);
      } catch (e) {
        setError(cleanPhoneError(e));
        setBusy(false);
      }
    },
    [phone, from, config],
  );

  // Messages' and Contacts' Call: pressed there already.
  const calledFor = useRef(false);
  const givenNumber = given?.number;
  useEffect(() => {
    if (!callNow || calledFor.current || !from || !givenNumber) return;
    calledFor.current = true;
    void dial(givenNumber);
  }, [callNow, from, givenNumber, dial]);

  if (state.isSuccess && phones.length === 0) {
    return (
      <Frame>
        <Empty title="No phone yet" subtitle="Add your phone in Settings → Phone to make calls from here." />
      </Frame>
    );
  }

  const problem = error ?? from?.callsError;
  const choose = (p: CallablePerson, withAssistant = false) => {
    setError(null);
    setAssistant(withAssistant);
    setChosen(p);
  };

  if (person) {
    return (
      <Frame>
        <Person
          person={person}
          assistant={assistant}
          busy={busy}
          error={problem ?? null}
          onAssistant={setAssistant}
          onBack={() => {
            setChosen(null);
            setBack(true);
            setAssistant(false);
            setError(null);
            if (chosen === null) setTyped('');
          }}
          onCall={(goal, voice) => void dial(person.number, goal, voice)}
        />
      </Frame>
    );
  }

  const listed = typed.trim() ? known.slice(0, 20) : recent;
  const first = typedNumber ? personFor(typedNumber) : listed[0];
  return (
    <Frame>
      <form
        className="flex min-h-0 flex-1 flex-col"
        onSubmit={(e) => {
          e.preventDefault();
          if (typed.trim() && first) choose(first);
        }}
      >
        <div className="flex shrink-0 items-center gap-2 p-3">
          <SearchField value={typed} onValueChange={setTyped} size="sm" className="flex-1" autoFocus autoComplete="off" placeholder="Name or number" aria-label="Name or number" />
          <ToolButton label="Keypad" pressed={keypad} onClick={() => setKeypad((k) => !k)}>
            <Grid3x3 {...toolIcon} aria-hidden />
          </ToolButton>
        </div>
        {phones.length > 1 && (
          <label className="flex shrink-0 items-center gap-3 px-4 pb-3 text-sm">
            <span className="flex-1 text-muted-foreground">Call from</span>
            <NativeSelect value={from?.id ?? ''} onChange={(e) => setPicked(e.target.value)}>
              {phones.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </NativeSelect>
          </label>
        )}
        {problem && <div className="shrink-0 px-3 pb-3"><PanelError>{problem}</PanelError></div>}
        {keypad ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 overflow-y-auto pb-4">
            <Keypad onKey={(key) => setTyped((t) => t + key)} />
            <RoundButton icon={Handset} label={busy ? 'Calling…' : 'Call'} tone="call" disabled={!typedNumber || !from || busy} onClick={() => typedNumber && void dial(typedNumber)} />
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {typedNumber && !listed.some((p) => phoneDigits(p.number) === phoneDigits(typedNumber)) && (
              <PersonRow person={{ name: typedNumber, number: typedNumber }} detail="Call this number" onChoose={choose} />
            )}
            {!typed.trim() && listed.length > 0 && <h2 className="px-2 pt-1 pb-1.5 text-xs font-semibold text-muted-foreground">Recent</h2>}
            <ul className="flex flex-col gap-0.5">
              {listed.map((p) => (
                <li key={p.number}>
                  <PersonRow person={p} detail={p.name === p.number ? undefined : formatAddress(p.number)} onChoose={choose} />
                </li>
              ))}
            </ul>
            {listed.length === 0 && !typedNumber && (
              <p className="px-6 py-16 text-center text-sm text-muted-foreground">
                {typed.trim() ? `Nobody called “${typed.trim()}” on ${from?.name ?? 'your phone'}.` : 'Type a name or a number to call.'}
              </p>
            )}
          </div>
        )}
      </form>
    </Frame>
  );
}

function PersonRow({ person, detail, onChoose }: { person: CallablePerson; detail?: string; onChoose: (person: CallablePerson, assistant?: boolean) => void }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button type="button" onClick={() => onChoose(person)} className={cn('flex h-14 w-full items-center gap-3 rounded-xl px-2 text-left hover:bg-foreground/5', focusRing)}>
          <PersonAvatar people={[{ name: person.name, address: person.number }]} className="size-10 text-sm" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[15px]">{formatAddress(person.name)}</span>
            {detail && <span className="block truncate text-xs text-muted-foreground tabular-nums">{detail}</span>}
          </span>
        </button>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onChoose(person)}>
          <Phone aria-hidden />
          Call…
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => onChoose(person, true)}>
          <Bot aria-hidden />
          Have the Assistant Call…
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => void navigator.clipboard.writeText(person.number)}>
          <Copy aria-hidden />
          Copy Number
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Someone chosen: call them, or have the Assistant do it. */
function Person({
  person,
  assistant,
  busy,
  error,
  onAssistant,
  onBack,
  onCall,
}: {
  person: CallablePerson;
  assistant: boolean;
  busy: boolean;
  error: string | null;
  onAssistant: (on: boolean) => void;
  onBack: () => void;
  onCall: (goal?: string, voice?: string) => void;
}) {
  const id = useId();
  const { config } = useAppContext();
  const { voices } = useSpeech();
  const { data: integrations, isLoading } = useAssistantIntegrations();
  const problem = config.phoneAssistantRealtime && !isLoading ? realtimeProblem(integrations) : null;
  const realtime = config.phoneAssistantRealtime && !isLoading && !problem;
  // Settings' voice, unless another is chosen for this call.
  const [voice, setVoice] = useState<string | null>(null);
  const usual = realtime ? REALTIME_VOICE : callVoice(config);
  const [goal, setGoal] = useState('');
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="shrink-0 p-2">
        <ToolButton label="Back" onClick={assistant ? () => onAssistant(false) : onBack}>
          <ArrowLeft {...toolIcon} aria-hidden />
        </ToolButton>
      </div>
      <div className="flex shrink-0 grow flex-col items-center justify-center gap-8 pb-6">
        <Who name={person.name} number={person.number}>
          {person.name !== person.number && <span>{formatAddress(person.number)}</span>}
          {busy && <span role="status">Calling…</span>}
        </Who>
        {error && <div className="w-full px-4"><PanelError>{error}</PanelError></div>}
        {assistant ? (
          <form
            className="flex w-full flex-col gap-3 px-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (goal.trim() && !busy && !isLoading) onCall(goal.trim(), voice ?? usual);
            }}
          >
            <label htmlFor={id} className="px-1 text-sm font-medium">What should the Assistant do?</label>
            <textarea
              id={id}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              rows={4}
              autoFocus
              placeholder="Book a table for four on Saturday at 7. Anything from 6:30 to 8 is fine."
              className={cn('w-full resize-none rounded-2xl bg-foreground/[0.06] px-4 py-3 text-[15px] leading-snug placeholder:text-muted-foreground', focusRing)}
            />
            <p className="px-1 text-xs text-muted-foreground">It calls for you. You can follow along, listen in, tell it things, and take over.</p>
            {problem && <p className="px-1 text-xs text-muted-foreground" role="status">{notRealtime(problem)}</p>}
            {(voices.length > 0 || realtime) && (
              <label className="flex items-center gap-3 px-1 text-sm">
                <span className="flex-1 text-muted-foreground">Voice</span>
                <NativeSelect value={voice ?? usual} onChange={(e) => setVoice(e.target.value)}>
                  {realtime && <option value={REALTIME_VOICE}>Real time (OpenAI)</option>}
                  {hasMyVoice() && <option value={MY_VOICE}>My voice</option>}
                  {voices.map((v) => (
                    <option key={v.id} value={v.id}>{v.name}</option>
                  ))}
                </NativeSelect>
              </label>
            )}
            <div className="flex pt-1">
              <WideButton type="submit" tone="call" disabled={!goal.trim() || busy || isLoading}>
                <Handset className="size-4.5" />
                {busy ? 'Calling…' : 'Have It Call'}
              </WideButton>
            </div>
          </form>
        ) : (
          <div className="flex justify-center gap-8">
            <RoundButton icon={Bot} label="Assistant" title="Have the Assistant call for you" disabled={busy} onClick={() => onAssistant(true)} />
            <RoundButton icon={Handset} label="Call" tone="call" autoFocus disabled={busy} onClick={() => onCall()} />
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// A call
// ---------------------------------------------------------------------------

interface CallProps {
  phone: PhoneBridge;
  call: PhoneCall;
  onNew: () => void;
  onClose: () => void;
}

/** What goes wrong with a call's buttons, and a clock while it's going. */
function useCall(call: PhoneCall) {
  const [error, setError] = useState<string | null>(null);
  const [, setNow] = useState(0);
  useSeconds(call.state === 'active', useCallback(() => setNow((n) => n + 1), []));
  const run = (action: Promise<unknown>) => {
    setError(null);
    action.catch((e: unknown) => setError(cleanPhoneError(e)));
  };
  return { run, error: error ?? call.error };
}

function OwnCall({ phone, call, onNew, onClose }: CallProps) {
  const { run, error } = useCall(call);
  const [keypad, setKeypad] = useState(false);
  const [pressed, setPressed] = useState('');
  const over = call.state === 'ended';
  const incoming = call.state === 'incoming';
  const talking = call.state === 'active' || call.state === 'held';
  const keys = keypad && talking;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex shrink-0 grow flex-col items-center justify-evenly gap-6 py-6">
        {keys ? (
          <div className="flex w-full flex-col items-center gap-4">
            <header className="flex max-w-full items-baseline gap-2 px-6 text-sm">
              <h1 className="truncate font-semibold">{callName(call)}</h1>
              <span className="shrink-0 text-muted-foreground tabular-nums" role="status">{describeCall(call)}</span>
            </header>
            <output className="h-8 max-w-full truncate px-6 text-2xl tabular-nums" aria-label="Keys pressed">{pressed.slice(-16)}</output>
            <Keypad
              onKey={(key) => {
                setPressed((p) => p + key);
                run(phone.sendTones(call.id, key));
              }}
            />
          </div>
        ) : (
          <Who name={call.name} number={call.number}>
            {call.number && call.name !== call.number && <span>{formatAddress(call.number)}</span>}
            <span role="status">{describeCall(call)}</span>
            {!over && call.audio === 'phone' && !incoming && <span>On {call.phoneName}</span>}
          </Who>
        )}
        {error && <div className="w-full px-4"><PanelError>{error}</PanelError></div>}
        {incoming ? (
          <div className="flex justify-center gap-16">
            <RoundButton icon={HandsetDown} label="Decline" tone="end" onClick={() => run(phone.hangUp(call.id))} />
            <RoundButton icon={Handset} label="Answer" tone="call" onClick={() => run(phone.answer(call.id))} />
          </div>
        ) : over ? (
          <div className="flex justify-center gap-8">
            <RoundButton icon={X} label="Close" onClick={onClose} />
            <RoundButton icon={Grid3x3} label="New Call" onClick={onNew} />
            {call.number && <RoundButton icon={Handset} label="Call Again" tone="call" onClick={() => run(phone.dial(call.phoneId, call.number))} />}
          </div>
        ) : (
          <div className="flex flex-col items-center gap-6">
            <div className="flex justify-center gap-2">
              <RoundButton icon={call.muted ? MicOff : Mic} label={call.muted ? 'Unmute' : 'Mute'} tone={call.muted ? 'on' : 'neutral'} disabled={call.audio !== 'computer'} onClick={() => run(phone.setMuted(call.id, !call.muted))} />
              <RoundButton icon={Grid3x3} label="Keypad" tone={keys ? 'on' : 'neutral'} aria-expanded={keys} disabled={!talking} onClick={() => setKeypad((k) => !k)} />
              <RoundButton icon={call.state === 'held' ? Play : Pause} label={call.state === 'held' ? 'Resume' : 'Hold'} tone={call.state === 'held' ? 'on' : 'neutral'} disabled={!talking} onClick={() => run(phone.hold(call.id))} />
              {call.audio === 'phone' ? (
                <RoundButton icon={Monitor} label="Use Computer" title="Talk on this computer" onClick={() => run(phone.moveCall(call.id, 'computer'))} />
              ) : (
                <RoundButton icon={Smartphone} label="Use Phone" title={`Talk on ${call.phoneName}`} disabled={call.audio === 'moving'} onClick={() => run(phone.moveCall(call.id, 'phone'))} />
              )}
            </div>
            <RoundButton icon={HandsetDown} label="Hang Up" tone="end" onClick={() => run(phone.hangUp(call.id))} />
          </div>
        )}
      </div>
    </div>
  );
}

const DOING: Record<PhoneCallAgent['status'], string> = {
  waiting: '',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Talking',
  done: '',
};

function AssistantCall({ phone, call, agent, onNew, onClose }: CallProps & { agent: PhoneCallAgent }) {
  const { run, error } = useCall(call);
  const over = call.state === 'ended';
  const assistants = isAssistants(call);
  const doing = over || !assistants ? '' : DOING[agent.status];
  const title = agent.takenOver && !over ? 'You’re talking' : doing;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-3 border-b border-border/60 px-4 py-3">
        <PersonAvatar people={[{ name: call.name, address: call.number }]} className="size-10 text-sm" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[15px] font-semibold">{callName(call)}</h1>
          <p className="truncate text-xs text-muted-foreground tabular-nums" role="status">
            {describeCall(call)}
            {title && ` · ${title}`}
          </p>
        </div>
        {assistants && !over && (
          <ToolButton label="Listen to the call (they can’t hear you)" pressed={call.listening} onClick={() => run(phone.setListening(call.id, !call.listening))}>
            <Headphones {...toolIcon} aria-hidden />
          </ToolButton>
        )}
      </header>
      <Conversation call={call} agent={agent} />
      {error && <div className="shrink-0 px-4 pt-3"><PanelError>{error}</PanelError></div>}
      {agent.status !== 'done' && <Tell agent={agent} onTell={(text) => phone.guide(call.id, text)} />}
      <div className="flex shrink-0 gap-3 px-4 pt-3 pb-4">
        {over ? (
          <>
            <WideButton onClick={onNew}>New Call</WideButton>
            <WideButton tone="accent" onClick={onClose}>Done</WideButton>
          </>
        ) : (
          <>
            {assistants ? (
              <WideButton onClick={() => run(phone.takeOver(call.id))}>Take Over</WideButton>
            ) : (
              <WideButton tone={call.muted ? 'on' : 'neutral'} disabled={call.audio !== 'computer'} onClick={() => run(phone.setMuted(call.id, !call.muted))}>{call.muted ? 'Unmute' : 'Mute'}</WideButton>
            )}
            <WideButton tone="end" onClick={() => run(phone.hangUp(call.id))}>Hang Up</WideButton>
          </>
        )}
      </div>
    </div>
  );
}

/** What's said, as in Messages: them on the left, the Assistant (and the user, to it) on the right. */
function Conversation({ call, agent }: { call: PhoneCall; agent: PhoneCallAgent }) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const said = `${agent.lines.length}:${agent.lines.at(-1)?.text.length ?? 0}:${agent.status}:${agent.outcome ? 1 : 0}`;
  useLayoutEffect(() => {
    if (list.current && pinned.current) list.current.scrollTop = list.current.scrollHeight;
  }, [said]);

  return (
    <div
      ref={list}
      role="log"
      aria-live="polite"
      aria-label="What’s said"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      }}
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-3 text-[15px] leading-snug [&>*]:shrink-0"
    >
      <p className="mx-auto max-w-[85%] pb-2 text-center text-xs text-pretty text-muted-foreground select-text">
        <span className="font-semibold">Asked to</span> {agent.goal}
        {!agent.realtime && <span className="block pt-1">Made on this computer, not in real time</span>}
      </p>
      {agent.lines.map((line, i) => (
        <Line key={i} line={line} call={call} starts={agent.lines[i - 1]?.who !== line.who} ends={agent.lines[i + 1]?.who !== line.who} />
      ))}
      {agent.status === 'thinking' && (
        <div className="mt-2 flex gap-1 self-end rounded-[20px] rounded-br-md bg-pigment px-4 py-3.5 clay-pigment" aria-hidden>
          {[0, 150, 300].map((delay) => (
            <span key={delay} className="size-1.5 rounded-full bg-primary-foreground/80 motion-safe:animate-pulse" style={{ animationDelay: `${delay}ms` }} />
          ))}
        </div>
      )}
      {agent.outcome && (
        <section className="mt-4 rounded-2xl bg-selected px-4 py-3 select-text">
          <h2 className="pb-1 text-xs font-semibold text-ink-accent">How it went</h2>
          <p className="text-sm">{agent.outcome}</p>
        </section>
      )}
    </div>
  );
}

function Line({ line, call, starts, ends }: { line: PhoneCallLine; call: PhoneCall; starts: boolean; ends: boolean }) {
  if (line.who === 'note') return <p className="my-2 text-center text-xs text-muted-foreground">{line.text}</p>;
  const them = line.who === 'them';
  return (
    <div className={cn('flex flex-col', them ? 'items-start' : 'items-end', starts ? 'mt-2.5' : 'mt-0.5')}>
      {line.who === 'user' && starts && (
        <span className="mr-2 mb-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
          <Lock className="size-3" aria-hidden />
          You, to the Assistant
        </span>
      )}
      <p
        className={cn(
          'max-w-[80%] rounded-[20px] px-3.5 py-2 break-words whitespace-pre-wrap select-text',
          them && 'bg-foreground/[0.08]',
          line.who === 'assistant' && 'bg-pigment text-primary-foreground clay-pigment',
          line.who === 'user' && 'border border-dashed border-foreground/30',
          ends && (them ? 'rounded-bl-md' : 'rounded-br-md'),
        )}
      >
        {line.who !== 'user' && <span className="sr-only">{speaker(line, call)}: </span>}
        {line.text}
      </p>
    </div>
  );
}

/** Tell the Assistant something the other side can't hear, or answer what it asks. */
function Tell({ agent, onTell }: { agent: PhoneCallAgent; onTell: (text: string) => Promise<void> }) {
  const id = useId();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const label = agent.question ? 'Answer the Assistant' : 'Tell the Assistant something';
  const tell = (e: FormEvent) => {
    e.preventDefault();
    const message = text.trim();
    if (!message) return;
    setError(null);
    // Gone at once, as a text is, and back if it didn't get there.
    setText('');
    onTell(message).catch((reason: unknown) => {
      setText((now) => now || message);
      setError(cleanPhoneError(reason));
    });
  };
  return (
    <form onSubmit={tell} className="flex shrink-0 flex-col gap-2 border-t border-border/60 px-4 pt-3">
      {agent.question && (
        <label htmlFor={id} className="rounded-2xl bg-selected px-4 py-2.5 text-sm" role="alert">
          <span className="block text-xs font-semibold text-ink-accent">The Assistant is asking you</span>
          {agent.question}
        </label>
      )}
      {error && <PanelError>{error}</PanelError>}
      <div className="relative">
        <input
          id={id}
          value={text}
          onChange={(e) => setText(e.target.value)}
          autoComplete="off"
          placeholder={label}
          aria-label={`${label}. They can’t hear it.`}
          className={cn('h-11 w-full rounded-full bg-foreground/[0.06] pr-12 pl-4 text-[15px] placeholder:text-muted-foreground', focusRing)}
        />
        <button
          type="submit"
          aria-label="Tell the Assistant"
          disabled={!text.trim()}
          className={cn('absolute top-1.5 right-1.5 grid size-8 place-items-center rounded-full bg-pigment text-primary-foreground clay-pigment disabled:pointer-events-none disabled:opacity-30', focusRing)}
        >
          <ArrowUp className="size-4.5" strokeWidth={2.5} aria-hidden />
        </button>
      </div>
    </form>
  );
}

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bot, Grid3x3, Mic, MicOff, Monitor, Pause, Phone, PhoneOff, Play, SendHorizontal, Smartphone, UserRound } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useAuthor } from '@/hooks/useAuthor';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { usePhoneState } from '@/hooks/usePhone';
import type { AppComponentProps } from '@/lib/apps';
import { getPhoneDesktopBridge, type PhoneBridge, type PhoneCall, type PhoneCallAgent } from '@/lib/phone';
import { callName, describeCall, isAssistants, isNumber, isOngoing, matchPeople, speaker, usePhoneCalls, useSeconds } from '@/lib/phoneCalls';
import { defaultSpeechVoice } from '@/lib/speech';
import { cn } from '@/lib/utils';
import { focusRing } from '@/shared/appChromeStyles';
import { PanelAction, PanelActions, PanelButton, PanelError, PanelField, PanelGroup, PanelHero, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { cleanPhoneError, formatAddress } from '@/shared/phone';

/**
 * Phone: the call going on, on one of the user's phones (its sound here or
 * there), or a number to call. A call the Assistant makes shows what's said
 * as it's said, with a field to tell it something the other side can't hear,
 * and a button to take the call over. It stays open on how a call went.
 * Closing it doesn't end a call.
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
  const ongoing = calls.find((c) => isOngoing(c) && c.state !== 'incoming') ?? calls.find(isOngoing);
  if (ongoing && (shown?.id !== ongoing.id || shown.at !== at)) setShown({ id: ongoing.id, at });
  const call = ongoing ?? (shown && shown.at === at ? calls.find((c) => c.id === shown.id) : undefined);

  if (!phone) {
    return (
      <Frame>
        <PanelNote>Calls need the Din desktop shell; they aren’t available in a plain browser.</PanelNote>
      </Frame>
    );
  }
  if (call) return <CallPanel key={call.id} phone={phone} call={call} onNew={() => setShown(null)} onClose={() => close(windowId)} />;
  return (
    <Dialer
      key={at}
      phone={phone}
      to={typeof params?.to === 'string' ? params.to : ''}
      phoneId={typeof params?.phoneId === 'string' ? params.phoneId : null}
      callNow={params?.call === true}
      onClose={() => close(windowId)}
    />
  );
}

function Frame({ footer, children }: { footer?: React.ReactNode; children: React.ReactNode }) {
  return (
    <PanelWindow
      title="Phone"
      icon={<Phone className="size-5" strokeWidth={1.75} aria-hidden />}
      region={WindowDragRegion}
      controls={<WindowControls />}
      footer={footer}
    >
      {children}
    </PanelWindow>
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

function Dialer({ phone, to, phoneId, callNow, onClose }: { phone: PhoneBridge; to: string; phoneId: string | null; callNow: boolean; onClose: () => void }) {
  const id = useId();
  const state = usePhoneState();
  const { config } = useAppContext();
  const { user } = useCurrentUser();
  const author = useAuthor(user?.pubkey);
  const phones = useMemo(() => state.data?.phones ?? [], [state.data]);
  const [picked, setPicked] = useState<string | null>(phoneId);
  const from = phones.find((p) => p.id === picked) ?? phones.find((p) => p.calls) ?? phones.find((p) => p.status === 'connected') ?? phones[0];
  const contacts = useQuery({ queryKey: ['phone', 'contacts', from?.id], queryFn: () => phone.contacts(from!.id), enabled: !!from, staleTime: 60_000 });
  const conversations = useQuery({ queryKey: ['phone', 'conversations', from?.id], queryFn: () => phone.conversations(from!.id), enabled: !!from, staleTime: 60_000 });

  const [typed, setTyped] = useState(() => formatAddress(numberOf(to)));
  const [chosen, setChosen] = useState<{ name: string; number: string } | null>(null);
  const [assistant, setAssistant] = useState(false);
  const [goal, setGoal] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const people = useMemo(
    () => (chosen ? [] : matchPeople(typed, contacts.data ?? [], conversations.data ?? []).slice(0, 5)),
    [chosen, typed, contacts.data, conversations.data],
  );
  const number = chosen?.number ?? (isNumber(typed) ? typed : people.length === 1 ? people[0].number : null);
  const ready = !!from && !!number && !busy && (!assistant || !!goal.trim());

  const dial = useCallback(async () => {
    if (!from || !number) return;
    setBusy(true);
    setError(null);
    try {
      await phone.dial(from.id, number, assistant
        ? { goal, onBehalfOf: author.data?.metadata?.display_name || author.data?.metadata?.name, voice: config.speechVoice || defaultSpeechVoice() }
        : undefined);
    } catch (e) {
      setError(cleanPhoneError(e));
      setBusy(false);
    }
  }, [phone, from, number, assistant, goal, author.data, config.speechVoice]);

  // Messages' and Contacts' Call: pressed there already.
  const calledFor = useRef(false);
  useEffect(() => {
    if (!callNow || calledFor.current || !from || !number) return;
    calledFor.current = true;
    void dial();
  }, [callNow, from, number, dial]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ready) void dial();
  };

  if (state.isSuccess && phones.length === 0) {
    return (
      <Frame>
        <PanelHero icon={<Smartphone className="text-ink-accent" strokeWidth={1.5} />} title="No phone yet" subtitle="Add your phone in Settings → Phone to make calls from here." />
      </Frame>
    );
  }

  return (
    <Frame
      footer={
        <>
          <PanelButton onClick={onClose}>Cancel</PanelButton>
          <PanelButton variant="primary" type="submit" form={id} disabled={!ready}>
            {busy ? 'Calling…' : assistant ? 'Have It Call' : 'Call'}
          </PanelButton>
        </>
      }
    >
      <form id={id} onSubmit={submit} className="contents">
        <PanelGroup label="Who to call">
          <PanelField id={`${id}-to`} label="Name or number">
            <Input
              id={`${id}-to`}
              value={chosen ? chosen.name : typed}
              autoFocus
              autoComplete="off"
              onChange={(e) => {
                setChosen(null);
                setTyped(e.target.value);
              }}
            />
            {chosen && <p className="text-xs text-muted-foreground">{formatAddress(chosen.number)}</p>}
            {people.length > 0 && (
              <ul className="flex flex-col gap-0.5" aria-label="People">
                {people.map((p) => (
                  <li key={p.number}>
                    <button
                      type="button"
                      onClick={() => setChosen(p)}
                      className={cn('flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-foreground/5', focusRing)}
                    >
                      <UserRound className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{formatAddress(p.name)}</span>
                      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatAddress(p.number)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </PanelField>
          {phones.length > 1 && (
            <PanelRow label="From" htmlFor={`${id}-from`}>
              <NativeSelect id={`${id}-from`} value={from?.id ?? ''} onChange={(e) => setPicked(e.target.value)}>
                {phones.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </NativeSelect>
            </PanelRow>
          )}
        </PanelGroup>
        <PanelGroup
          label="Assistant"
          note={assistant ? 'It says it’s an AI assistant calling for you, and asks you here when it needs to know something. You can read what’s said, and take over.' : undefined}
        >
          <PanelRow icon={Bot} label="Have the Assistant call" detail="It talks for you: booking, asking, waiting on hold." htmlFor={`${id}-assistant`}>
            <Switch id={`${id}-assistant`} checked={assistant} onCheckedChange={setAssistant} />
          </PanelRow>
          {assistant && (
            <PanelField id={`${id}-goal`} label="What should it do?">
              <Textarea
                id={`${id}-goal`}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                rows={4}
                autoFocus
                placeholder="Book a table for four on Saturday at 7. Anything from 6:30 to 8 is fine."
              />
            </PanelField>
          )}
        </PanelGroup>
        {(error ?? from?.callsError) && <PanelError>{error ?? from?.callsError}</PanelError>}
      </form>
    </Frame>
  );
}

// ---------------------------------------------------------------------------
// A call
// ---------------------------------------------------------------------------

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];

function CallPanel({ phone, call, onNew, onClose }: { phone: PhoneBridge; call: PhoneCall; onNew: () => void; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [keypad, setKeypad] = useState(false);
  const [, setNow] = useState(0);
  useSeconds(call.state === 'active', useCallback(() => setNow((n) => n + 1), []));
  const run = (action: Promise<unknown>) => {
    setError(null);
    action.catch((e: unknown) => setError(cleanPhoneError(e)));
  };
  const over = call.state === 'ended';
  const assistants = isAssistants(call);
  const talking = call.state === 'active' || call.state === 'held';

  const footer = over ? (
    <>
      <PanelButton onClick={onNew}>New Call</PanelButton>
      <PanelButton variant="primary" onClick={onClose}>Done</PanelButton>
    </>
  ) : call.state === 'incoming' ? (
    <>
      <PanelButton variant="destructive" onClick={() => run(phone.hangUp(call.id))}>Decline</PanelButton>
      <PanelButton variant="primary" onClick={() => run(phone.answer(call.id))}>Answer</PanelButton>
    </>
  ) : (
    <>
      {assistants && <PanelButton onClick={() => run(phone.takeOver(call.id))}>Take Over</PanelButton>}
      <PanelButton variant="destructive" onClick={() => run(phone.hangUp(call.id))}>
        <PhoneOff className="size-4.5" strokeWidth={1.75} aria-hidden />
        Hang Up
      </PanelButton>
    </>
  );

  return (
    <Frame footer={footer}>
      <PanelHero
        title={callName(call)}
        subtitle={
          <>
            {call.number && call.name !== call.number && <span className="block">{formatAddress(call.number)}</span>}
            <span className="tabular-nums" role="status">{describeCall(call)}</span>
          </>
        }
      />
      {(error ?? call.error) && <PanelError>{error ?? call.error}</PanelError>}
      {call.agent && <AgentPanel phone={phone} call={call} agent={call.agent} onError={setError} />}
      {!over && call.state !== 'incoming' && !assistants && (
        <PanelActions>
          <PanelAction icon={call.muted ? MicOff : Mic} label={call.muted ? 'Unmute' : 'Mute'} disabled={call.audio !== 'computer'} onClick={() => run(phone.setMuted(call.id, !call.muted))} />
          <PanelAction icon={Grid3x3} label="Keypad" disabled={!talking} onClick={() => setKeypad((k) => !k)} />
          <PanelAction icon={call.state === 'held' ? Play : Pause} label={call.state === 'held' ? 'Resume' : 'Hold'} disabled={!talking} onClick={() => run(phone.hold(call.id))} />
          {call.audio === 'phone' ? (
            <PanelAction icon={Monitor} label="Use Computer" onClick={() => run(phone.moveCall(call.id, 'computer'))} />
          ) : (
            <PanelAction icon={Smartphone} label="Use Phone" disabled={call.audio === 'moving'} onClick={() => run(phone.moveCall(call.id, 'phone'))} />
          )}
        </PanelActions>
      )}
      {!over && keypad && talking && !assistants && (
        <div className="mx-auto grid w-52 grid-cols-3 gap-2" role="group" aria-label="Keypad">
          {KEYS.map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => run(phone.sendTones(call.id, k))}
              className={cn('h-11 rounded-full bg-foreground/[0.06] text-lg tabular-nums hover:bg-foreground/[0.1] active:bg-foreground/[0.14]', focusRing)}
            >
              {k}
            </button>
          ))}
        </div>
      )}
      {!over && call.audio === 'phone' && call.state !== 'incoming' && <PanelNote className="text-center">You’re talking on {call.phoneName}.</PanelNote>}
    </Frame>
  );
}

const DOING: Record<PhoneCallAgent['status'], string> = {
  waiting: 'Waiting for them to answer',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Talking',
  done: '',
};

function AgentPanel({ phone, call, agent, onError }: { phone: PhoneBridge; call: PhoneCall; agent: PhoneCallAgent; onError: (message: string | null) => void }) {
  const id = useId();
  const [text, setText] = useState('');
  const list = useRef<HTMLOListElement>(null);
  const said = agent.lines.length + (agent.lines.at(-1)?.text.length ?? 0);
  useLayoutEffect(() => {
    // The transcript alone, not the panel with it.
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [said]);

  const tell = (e: FormEvent) => {
    e.preventDefault();
    const message = text.trim();
    if (!message) return;
    onError(null);
    phone.guide(call.id, message).then(() => setText(''), (error: unknown) => onError(cleanPhoneError(error)));
  };

  return (
    <>
      {agent.outcome && (
        <PanelGroup heading="How it went">
          <p className="px-4 py-3 text-sm select-text">{agent.outcome}</p>
        </PanelGroup>
      )}
      {agent.status !== 'done' && (
        <form onSubmit={tell} className="flex flex-col gap-2">
          {agent.question && (
            <label htmlFor={id} className="rounded-xl bg-selected px-4 py-2.5 text-sm" role="alert">
              <span className="block text-xs font-semibold text-ink-accent">The Assistant is asking you</span>
              {agent.question}
            </label>
          )}
          <div className="flex items-center gap-2">
            <Input
              id={id}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={agent.question ? 'Answer it' : 'Tell the Assistant something'}
              aria-label={agent.question ? 'Answer the Assistant' : 'Tell the Assistant something'}
            />
            <PanelButton type="submit" aria-label="Tell the Assistant" disabled={!text.trim()}>
              <SendHorizontal className="size-4.5" strokeWidth={1.75} aria-hidden />
            </PanelButton>
          </div>
          <PanelNote>Only the Assistant sees this.</PanelNote>
        </form>
      )}
      <PanelGroup
        heading={
          <span className="flex items-baseline justify-between gap-3">
            {agent.takenOver ? 'Before you took over' : 'The Assistant’s call'}
            {call.state !== 'ended' && <span className="text-xs font-normal text-muted-foreground">{DOING[agent.status]}</span>}
          </span>
        }
        note={agent.goal}
      >
        {agent.lines.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">What’s said shows up here.</p>
        ) : (
          <ol ref={list} className="flex max-h-72 flex-col gap-2.5 overflow-y-auto px-4 py-3 text-sm select-text" aria-live="polite">
            {agent.lines.map((line, i) =>
              line.who === 'note' ? (
                <li key={i} className="text-center text-xs text-muted-foreground">{line.text}</li>
              ) : (
                <li key={i}>
                  <span className={cn('block text-xs font-semibold', line.who === 'assistant' ? 'text-ink-accent' : 'text-muted-foreground')}>{speaker(line, call)}</span>
                  {line.text}
                </li>
              ),
            )}
          </ol>
        )}
      </PanelGroup>
    </>
  );
}

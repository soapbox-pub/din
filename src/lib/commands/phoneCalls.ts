import { getPhoneDesktopBridge, LIVE_VOICES, type PhoneCall, type PhoneDevice } from '@/lib/phone';
import { callName, callTranscript, describeCall, getCalls, isAssistants, isNumber, isOngoing, matchPeople, notRealtime, subscribeCalls, whyNotRealtime } from '@/lib/phoneCalls';
import { callVoice, getSpeechState, hasMyVoice, refreshSpeech, removeMyVoice, setMyVoice, speak } from '@/lib/speech';
import { CALL_VOICE_SAMPLE, MY_VOICE } from '@/shared/myVoice';
import { formatAddress, phoneDigits } from '@/shared/phone';
import { resolvePath } from './parse';
import { CommandError, type Command, type CommandContext, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din phone`'s calls (electron/phone-calls.mts): making one, by the user or
 * by the Assistant for them, and what the Phone window's buttons do. Calling
 * asks on screen first, as sending a text does; the Assistant's call shows
 * what it's for there, and the command waits for it to be over and answers
 * with how it went and what was said.
 */

/** Whose `din phone voice --play` is. */
const SAMPLE = { name: 'din phone voice' };

const phone = () => need(getPhoneDesktopBridge(), 'Phones');

/** The call going on, or a ringing one. */
async function going(want: (c: PhoneCall) => boolean = isOngoing, none = 'There’s no call going on'): Promise<PhoneCall> {
  const found = (await call(phone().calls())).find(want);
  if (!found) throw new CommandError(none);
  return found;
}

async function whoTo(to: string, p: PhoneDevice): Promise<{ name: string; number: string }> {
  const [contacts, conversations] = await Promise.all([call(phone().contacts(p.id)), call(phone().conversations(p.id))]);
  if (isNumber(to)) {
    const known = contacts.find((c) => c.numbers.some((n) => phoneDigits(n) === phoneDigits(to)));
    return { name: known?.name ?? formatAddress(to), number: to };
  }
  const people = matchPeople(to, contacts, conversations);
  const exact = people.filter((x) => x.name.toLowerCase() === to.trim().toLowerCase());
  const found = exact.length ? exact : people;
  if (found.length === 0) throw new CommandError(`Nobody on ${p.name} is called “${to}”; give a number`);
  if (found.length > 1) throw new CommandError(`“${to}” could be ${found.slice(0, 8).map((x) => `${x.name} ${formatAddress(x.number)}`).join(', ')}; give the number`);
  return found[0];
}

/** Wait for a call to be over, and the Assistant's word on it if it made it. */
function finished(id: string, ctx: CommandContext): Promise<PhoneCall> {
  return new Promise((resolve, reject) => {
    let said = -1;
    let summing: ReturnType<typeof setTimeout> | null = null;
    let off = () => {};
    const done = (c: PhoneCall) => {
      if (summing) clearTimeout(summing);
      off();
      resolve(c);
    };
    const look = () => {
      const c = getCalls().find((x) => x.id === id);
      if (!c) return;
      const lines = c.agent?.lines ?? [];
      if (lines.length !== said) {
        said = lines.length;
        const last = lines.at(-1);
        ctx.progress?.({ text: last ? `${last.who === 'them' ? callName(c) : last.who === 'assistant' ? 'Assistant' : last.who === 'user' ? 'You' : 'Call'}: ${last.text}` : describeCall(c) });
      }
      if (isOngoing(c)) return;
      const summary = c.agent && !c.agent.takenOver && lines.some((l) => l.who === 'them');
      if (!summary || c.agent?.outcome) return done(c);
      summing ??= setTimeout(() => done(getCalls().find((x) => x.id === id) ?? c), 20_000);
    };
    off = subscribeCalls(look);
    if (getCalls().length === 0) call(phone().calls()).then(look, reject);
    look();
  });
}

function summary(c: PhoneCall) {
  return {
    id: c.id, name: callName(c), number: c.number, phone: c.phoneName, state: c.state, outgoing: c.outgoing, audio: c.audio, muted: c.muted, listening: c.listening,
    startedAt: c.startedAt, answeredAt: c.answeredAt, endedAt: c.endedAt, error: c.error,
    ...(c.agent ? { assistant: { goal: c.agent.goal, realtime: c.agent.realtime, outcome: c.agent.outcome, question: c.agent.question, takenOver: c.agent.takenOver, transcript: callTranscript(c) } } : {}),
  };
}

/** The user's own voice is ready to call in, or why not. */
function needMyVoice(): void {
  if (hasMyVoice()) return;
  throw new CommandError(getSpeechState().myVoice.available
    ? 'There’s no recording of your voice yet: din phone voice --recording <file>'
    : 'Your own voice needs the Speech feature, up to date: din features install speech');
}

export function callCommands(device: (query: string | undefined) => Promise<PhoneDevice>, PHONE: Param): Command[] {
  return [
    command('phone', 'call', 'Call someone (asks on screen first). With --goal the Assistant makes the call and talks for the user; the command waits, then says how it went', [
      { name: 'to', type: 'string', positional: true, help: 'A contact’s name or a number' },
      { name: 'goal', type: 'string', optional: true, help: 'Have the Assistant call, for this: what to get done, everything it may need to say (names, dates, what’s flexible), and what it mustn’t agree to. It asks the user on screen for what’s missing' },
      { name: 'model', type: 'string', optional: true, help: 'With --goal, the model it talks with, as provider/model (default: a fast one)' },
      { name: 'voice', type: 'string', optional: true, help: `With --goal, the voice for this call: one of GPT-Live’s (${LIVE_VOICES.join(', ')}; real time, needs OpenAI connected), or din, mine (the user’s own) or one of Din’s by name, such as santa (din speak voices lists them), made on this computer (default: real time in ${LIVE_VOICES[0]} if din settings phone.assistant-realtime is on and OpenAI is connected, else as din phone voice says)` },
      { name: 'realtime', type: 'boolean', optional: true, help: 'With --goal, talk through OpenAI’s GPT-Live, which answers at once and stops when talked over (needs OpenAI connected with an API key; default: din settings phone.assistant-realtime); --no-realtime to make it on this computer' },
      { name: 'listen', type: 'boolean', optional: true, help: 'With --goal, play both sides of the call on this computer from the start; the other side can’t hear the user (default: din settings phone.assistant-listen)' },
      { name: 'wait', type: 'boolean', optional: true, help: 'Wait for the call to be over (default: with --goal; --no-wait not to)' },
      PHONE,
    ], async (args, ctx) => {
      const p = await device(args.optString('phone'));
      const { name, number } = await whoTo(args.string('to'), p);
      const goal = args.optString('goal')?.trim();
      const chosen = args.optString('voice')?.trim().toLowerCase();
      const liveVoice = LIVE_VOICES.find((v) => v === chosen);
      // A voice of this computer's says where it's made; one of GPT-Live's, or none, leaves it to the setting.
      const wanted = goal ? (args.optBool('realtime') ?? (liveVoice ? true : !chosen && ctx.config.phoneAssistantRealtime)) : false;
      if (wanted && chosen && !liveVoice) throw new CommandError(`A call in real time speaks in one of GPT-Live’s voices: ${LIVE_VOICES.join(', ')}`);
      const problem = wanted ? await whyNotRealtime() : null;
      const realtime = wanted && !problem;
      const instead = problem && notRealtime(problem);
      if (problem && (liveVoice || args.optBool('realtime'))) {
        throw new CommandError(`${problem}, which calls in real time need: Settings → Assistant → AI providers`);
      }
      await refreshSpeech();
      if (goal && !realtime && chosen === 'mine') needMyVoice();
      const { voices } = getSpeechState();
      const voice =
        realtime || !chosen ? callVoice(ctx.config)
        : chosen === 'din' || chosen === 'mine' ? callVoice({ ...ctx.config, phoneAssistantVoice: chosen })
        : pick(voices, chosen, (v) => [v.id, v.name], 'voice').id;
      const named = realtime ? (liveVoice ?? LIVE_VOICES[0]).replace(/^./, (c) => c.toUpperCase()) : chosen && chosen !== 'din' ? voices.find((v) => v.id === voice)?.name : undefined;
      const shown = name === formatAddress(number) ? name : `${name} (${formatAddress(number)})`;
      const how = realtime ? ` in real time through OpenAI, in the voice “${named}”` : voice === MY_VOICE ? ' in your voice' : named ? ` in the voice “${named}”` : '';
      const ok = await ctx.confirm({
        title: goal ? `Have the Assistant call ${shown}?` : `Call ${shown}?`,
        description: goal
          ? `The Assistant calls${how}, from ${p.name}. What it’s for: “${goal.length > 600 ? `${goal.slice(0, 600)}…` : goal}”${instead ? `. ${instead}` : ''}`
          : `From ${p.name}, with the sound on this computer.`,
        action: 'Call',
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const id = await call(phone().dial(p.id, number, goal ? { goal, voice, model: args.optString('model'), realtime, liveVoice, listen: args.optBool('listen') ?? ctx.config.phoneAssistantListen } : undefined));
      if (!(args.optBool('wait') ?? !!goal)) return { data: { id, ...(goal ? { realtime } : {}) }, text: `Calling ${name}${instead ? `. ${instead}` : goal && realtime ? ' in real time' : ''}` };
      const c = await finished(id, ctx);
      const transcript = callTranscript(c);
      return {
        data: summary(c),
        text: [
          `${describeCall(c)}${c.error ? `. ${c.error}` : ''}`,
          instead ?? (c.agent && (c.agent.realtime ? 'In real time, through OpenAI.' : 'Made on this computer, not in real time.')),
          c.agent?.takenOver ? 'The user took the call over; what was said after that isn’t here.' : c.agent?.outcome,
          transcript && `\n${transcript}`,
        ].filter(Boolean).join('\n'),
      };
    }),
    command('phone', 'voice', 'The voice the Assistant makes calls in: Din’s, or the user’s own, copied from a recording of them kept only on this computer', [
      { name: 'voice', type: 'string', positional: true, optional: true, choices: ['din', 'mine'], help: 'Change it' },
      { name: 'recording', type: 'path', optional: true, help: 'Copy the user’s own voice from this audio or video file, and call in it: 20 seconds of them alone, talking as they do on the phone, is best' },
      { name: 'play', type: 'boolean', optional: true, help: 'Say something in it, to hear it' },
      { name: 'remove', type: 'boolean', optional: true, help: 'Delete the recording, and call in Din’s voice' },
    ], async (args, ctx) => {
      await refreshSpeech();
      const file = args.optString('recording');
      let choice = args.optString('voice') as 'din' | 'mine' | undefined;
      if (args.optBool('remove')) {
        if (file || choice === 'mine') throw new CommandError('--remove deletes the recording, so it can’t be used too', 'usage');
        await call(removeMyVoice());
        choice = 'din';
      } else if (file) {
        if (!getSpeechState().myVoice.available) needMyVoice();
        await call(setMyVoice(resolvePath(file, ctx.cwd)));
        choice ??= 'mine';
      }
      if (choice === 'mine') needMyVoice();
      if (choice) ctx.updateConfig((current) => ({ ...current, phoneAssistantVoice: choice }));
      const mine = (choice ?? ctx.config.phoneAssistantVoice) === 'mine' && hasMyVoice();
      if (args.optBool('play')) {
        await new Promise<void>((resolve, reject) =>
          speak({
            text: CALL_VOICE_SAMPLE,
            mine,
            owner: SAMPLE,
            onEnd: resolve,
            onError: (error, message) => (error === 'canceled' || error === 'interrupted' ? resolve() : reject(new CommandError(message))),
          }),
        );
      }
      const { seconds } = getSpeechState().myVoice;
      return {
        data: { voice: mine ? 'mine' : 'din', recordingSeconds: seconds },
        text: `The Assistant calls in ${mine ? 'your own' : 'Din’s'} voice${seconds === null ? '. There’s no recording of yours' : ''}`,
      };
    }),
    command('phone', 'calls', 'The call going on and the last ones, with what was said on the Assistant’s', [], async () => {
      const list = await call(phone().calls());
      return {
        data: list.map(summary),
        text: list.length
          ? list.map((c) => `${callName(c)}  ${describeCall(c)}${c.agent ? `  (the Assistant’s, ${c.agent.realtime ? 'in real time' : 'made on this computer'})` : ''}${c.agent?.outcome ? `\n  ${c.agent.outcome}` : ''}${c.agent?.question ? `\n  Asking you: ${c.agent.question}` : ''}`).join('\n')
          : 'No calls since Din started',
      };
    }),
    command('phone', 'answer', 'Answer the call that’s ringing, on this computer', [], async () => {
      const c = await going((x) => x.state === 'incoming', 'Nobody is calling');
      await call(phone().answer(c.id));
      return { text: `Answered ${callName(c)}` };
    }),
    command('phone', 'hang-up', 'End the call, or decline the one that’s ringing', [], async () => {
      const c = await going();
      await call(phone().hangUp(c.id));
      return { text: `Hung up on ${callName(c)}` };
    }),
    command('phone', 'hold', 'Put the call on hold, or take it off', [], async () => {
      await call(phone().hold((await going((x) => x.state === 'active' || x.state === 'held')).id));
    }),
    command('phone', 'mute', 'Mute the user’s microphone in the call, or unmute it', [
      { name: 'state', type: 'string', positional: true, optional: true, choices: ['on', 'off'], help: 'on (muted, the default) or off' },
    ], async (args) => {
      await call(phone().setMuted((await going()).id, args.optString('state') !== 'off'));
    }),
    command('phone', 'listen', 'Listen in on the Assistant’s call: both sides play on this computer, and the other side can’t hear the user', [
      { name: 'state', type: 'string', positional: true, optional: true, choices: ['on', 'off'], help: 'on (the default) or off' },
    ], async (args) => {
      const on = args.optString('state') !== 'off';
      await call(phone().setListening((await going((x) => isAssistants(x) && isOngoing(x), 'The Assistant isn’t on a call')).id, on));
      return { text: on ? 'Listening to the Assistant’s call' : 'Stopped listening' };
    }),
    command('phone', 'press', 'Press keys in the call, for a phone menu', [
      { name: 'keys', type: 'string', positional: true, help: 'Digits, * and #' },
    ], async (args) => {
      await call(phone().sendTones((await going((x) => x.state === 'active')).id, args.string('keys')));
    }),
    command('phone', 'move', 'Move the call’s sound to the phone, or to this computer', [
      { name: 'to', type: 'string', positional: true, choices: ['phone', 'computer'], help: 'phone or computer' },
    ], async (args) => {
      await call(phone().moveCall((await going()).id, args.string('to') === 'phone' ? 'phone' : 'computer'));
    }),
    command('phone', 'take-over', 'Take the call over from the Assistant: it stops, and the user talks', [], async () => {
      await call(phone().takeOver((await going((x) => !!x.agent && isOngoing(x), 'The Assistant isn’t on a call')).id));
    }),
    command('phone', 'tell', 'Tell the Assistant something during its call that the other side can’t hear, or answer its question', [
      { name: 'text', type: 'string', positional: true, rest: true, help: 'What to tell it' },
    ], async (args) => {
      await call(phone().guide((await going((x) => !!x.agent && isOngoing(x), 'The Assistant isn’t on a call')).id, args.list('text').join(' ')));
    }),
  ];
}

// The Assistant on a phone call, for the user (phone-calls.mts): it listens,
// thinks and talks in real time until what it's calling about is done.
//
// The caller's voice comes from a virtual device (phone-audio.mts) as
// 16 kHz samples, 20 ms at a time. Silero VAD and the level of whoever holds
// the phone tell their speech from quiet, noise and other people talking
// behind them (phone-listen.mts), so a busy room neither keeps their turn
// from ending nor talks over the Assistant. At a short pause what was said
// is transcribed (whisper, dictation.mts) and a reply is already asked for;
// if they go on talking that reply is dropped, and if the pause lasts it's
// spoken (Kokoro, or the user's own voice, speech.mts), a sentence at a
// time, the next made while one plays. Someone talking over it stops it, as
// a person would stop.
//
// The thinking is OpenCode's one-shot text generation: no session, and no
// tools. That matters: whoever is on the line can say anything, and the most
// they can bring about is what this call can do itself (talk, press keys,
// hang up, ask the user). It knows only the goal it was given and what's
// been said.
//
// Nothing is recorded: samples are dropped once they're text, and the text
// stays in the call (PhoneCallAgent) until Din closes.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { spawn, type ChildProcess } from 'node:child_process';
import { askOpenCode } from './assistant.mts';
import { canTranscribe, prepareTranscriber, transcribePcm } from './dictation.mts';
import { AGENT_LISTEN, AGENT_SPEAK } from './phone-audio.mts';
import { Listener, SpeechDetector } from './phone-listen.mts';
import { canSpeak, prepareVoice, speakPcm } from './speech.mts';
import type { PhoneCallAgent, PhoneCallLine } from '../src/lib/phone.ts';

const RATE = 16_000;
const FRAME_MS = 20;
const FRAME = (RATE * FRAME_MS) / 1000;
/** Of the quiet before speech, this much is kept, so its first sound isn't lost. */
const LEAD_FRAMES = 300 / FRAME_MS;
/** This much voice in a row starts their turn. */
const START_FRAMES = 60 / FRAME_MS;
/** And this much stops the Assistant while it talks: more than a cough or an "mm-hm". */
const INTERRUPT_FRAMES = 360 / FRAME_MS;
/** A pause this long and a reply is asked for… */
const THINK_AFTER_MS = 240;
/** …and this long, and it's said. */
const REPLY_AFTER_MS = 640;
/** Speech is cut for transcribing at the first gap past this: whisper hears 30 s at a time. */
const LONG_MS = 20_000;
const MAX_PIECE_MS = 27_000;
/** Less voice than this is a click on the line. */
const MIN_VOICE_MS = 160;
/** Someone who picks up and says nothing is spoken to after this. */
const HELLO_AFTER_MS = 2500;
/** With nothing said by anyone for this long, it's asked what to do; twice as long each time after. */
const QUIET_MS = 10_000;
const MAX_QUIET_MS = 80_000;
const THINK_TIMEOUT_MS = 15_000;
/** A model slower than this is asked again, and whichever answers first is taken. */
const SECOND_TRY_MS = 1800;
const MAX_FAILURES = 3;

export interface AgentOptions {
  goal: string;
  /** Who it's calling, as the user knows them. */
  callee: string;
  voice?: string;
  /** provider/model; a fast one is picked otherwise. */
  model?: string;
}

export interface AgentHooks {
  changed(): void;
  press(keys: string): Promise<void>;
  hangUp(): void;
}

interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/** Something it does in its reply, in order. */
export type AgentStep = { do: 'say'; text: string } | { do: 'press'; keys: string } | { do: 'ask'; question: string } | { do: 'go on' } | { do: 'hang up' };

/** What the other side is saying now: heard so far, and still to be transcribed. */
interface Turn {
  frames: Int16Array[];
  voicedMs: number;
  /** Bumped by voice: a transcript or reply from before it is out of date. */
  version: number;
  /** The version last sent to be transcribed. */
  asked: number;
  line: PhoneCallLine | null;
  /** It began by talking over the Assistant, which stopped. */
  cutIn: boolean;
  work: Promise<void>;
}

/** Whether the Assistant can call from this computer, or why not. */
export function agentMissing(): string | null {
  const parts = [!canTranscribe() && 'Dictation & transcripts', !canSpeak() && 'Speech'].filter(Boolean);
  return parts.length ? `The Assistant needs ${parts.join(' and ')} to talk on the phone. Install ${parts.length > 1 ? 'them' : 'it'} in Settings → Optional Features.` : null;
}

/** Words out of whisper's notes: "[BLANK_AUDIO]" and "(music)" aren't any. */
function words(text: string): string {
  const cleaned = text.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪/g, ' ').replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
}

/** A reply taken apart: its words to say, and the [markers] among them. */
export function parseReply(reply: string): AgentStep[] {
  const steps: AgentStep[] = [];
  const say = (text: string) => {
    const spoken = text.replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim().replace(/^["“](.*)["”]$/, '$1').trim();
    if (/[\p{L}\p{N}]/u.test(spoken)) steps.push({ do: 'say', text: spoken });
  };
  const text = reply.replace(/^\s*(assistant|you|ai)\s*:\s*/i, '');
  let at = 0;
  for (const match of text.matchAll(/\[([^\]]*)\]/g)) {
    say(text.slice(at, match.index));
    at = match.index + match[0].length;
    const [, name, rest] = /^\s*(press|ask|hang\s*up|go\s*on|wait)\b\s*:?\s*([\s\S]*)$/i.exec(match[1]) ?? [];
    if (!name) continue;
    const what = name.toLowerCase().replace(/\s+/g, ' ');
    if (what === 'press') {
      const keys = rest.replace(/[^\d*#]/g, '').slice(0, 32);
      if (keys) steps.push({ do: 'press', keys });
    } else if (what === 'ask' && rest.trim()) steps.push({ do: 'ask', question: rest.trim() });
    else if (/^go ?on$/.test(what)) steps.push({ do: 'go on' });
    else if (/^hang ?up$/.test(what)) steps.push({ do: 'hang up' });
  }
  say(text.slice(at));
  return steps;
}

/** A full stop that doesn't end a sentence: "nine p.m. today", "Dr. Lee". */
const ABBREVIATION = /(?:\b(?:mr|mrs|ms|dr|st|no|vs|ext|apt)|\b[a-z]\.[a-z])\.$/i;

/**
 * Text cut into pieces to say one after another: its sentences, short ones
 * kept with the next, and a long first one cut at a comma, as making speech
 * takes half as long as saying it and nothing is heard until a piece is made.
 */
export function spokenPieces(text: string): string[] {
  const out: string[] = [];
  for (const part of text.trim().split(/(?<=[.!?…])\s+/)) {
    const last = out.at(-1);
    if (last !== undefined && (last.length < 16 || ABBREVIATION.test(last))) out[out.length - 1] = `${last} ${part}`;
    else out.push(part);
  }
  const first = out[0] ?? '';
  if (first.length > 40) {
    const cut = /^.{8,70}?[,;:](?=\s)/.exec(first)?.[0];
    if (cut && first.length - cut.length > 8) out.splice(0, 1, cut, first.slice(cut.length).trim());
  }
  return out.filter(Boolean);
}

let picked: { model: ModelRef | null; at: number } | null = null;

/**
 * A model quick enough to talk with, thinking as little as it can: the one
 * OpenCode titles conversations with when it's set, a small one from the
 * same provider as the default, or the default.
 */
async function quickModel(): Promise<ModelRef | null> {
  if (picked && Date.now() - picked.at < 10 * 60_000) return picked.model;
  type Listed = { id?: unknown; providerID?: unknown; type?: unknown; variants?: { id?: unknown }[] };
  const data = async (apiPath: string): Promise<unknown> => {
    const reply = await askOpenCode('GET', apiPath);
    return reply.ok ? (reply.data as { data?: unknown } | null)?.data : null;
  };
  const [agents, fallback, models] = await Promise.all([data('/api/agent'), data('/api/model/default'), data('/api/model')]);
  const ref = (m: Listed | null | undefined): ModelRef | null =>
    typeof m?.id === 'string' && typeof m.providerID === 'string' ? { providerID: m.providerID, id: m.id } : null;
  const titles = Array.isArray(agents) ? (agents as { id?: unknown; name?: unknown; model?: Listed }[]).find((a) => (a.id ?? a.name) === 'title')?.model : null;
  const base = fallback as Listed | null;
  const listed = Array.isArray(models) ? (models as Listed[]) : [];
  const small = listed.find((m) => m.providerID === base?.providerID && (m.type ?? 'chat') === 'chat' && /haiku|flash|mini\b/i.test(String(m.id)));
  const model = ref(titles) ?? ref(small) ?? ref(base);
  if (model) {
    const variants = (listed.find((m) => m.providerID === model.providerID && m.id === model.id) ?? base)?.variants ?? [];
    const quickest = ['low', 'minimal', 'none'].find((id) => variants.some((v) => v.id === id));
    if (quickest) model.variant = quickest;
  }
  picked = { model, at: Date.now() };
  return model;
}

/**
 * One-shot text from OpenCode (no session, no tools), with `model`
 * (provider/model) or a quick one: asked again if it's slow, whichever
 * answers first taken.
 */
export async function generateText(prompt: string, modelName?: string): Promise<string> {
  const [providerID, ...rest] = (modelName ?? '').split('/');
  const model = rest.length ? { providerID, id: rest.join('/') } : await quickModel();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The model took too long')), THINK_TIMEOUT_MS);
  });
  const once = async () => {
    const reply = await askOpenCode('POST', '/api/experimental/generate/text', { prompt, ...(model ? { model } : {}) });
    if (!reply.ok) throw new Error(reply.message);
    const text = (reply.data as { data?: { text?: unknown } } | null)?.data?.text;
    if (typeof text !== 'string') throw new Error('The model said nothing');
    return text;
  };
  let answered = false;
  let second: NodeJS.Timeout | undefined;
  const again = new Promise<string>((resolve, reject) => {
    second = setTimeout(() => (answered ? reject(new Error('Not needed')) : resolve(once())), SECOND_TRY_MS);
  });
  try {
    return await Promise.race([Promise.any([once(), again]), late]);
  } finally {
    answered = true;
    clearTimeout(timer);
    clearTimeout(second);
  }
}

/** A call's lines as a model reads them. */
export function transcriptOf(lines: PhoneCallLine[]): string {
  const who = { them: 'THEM', assistant: 'YOU', user: 'USER (private guidance; the other side cannot hear it)', note: 'NOTE' };
  return lines.map((l) => `${who[l.who]}: ${l.text}`).join('\n') || '(nothing yet)';
}

/** How a call went, in a sentence or two for the user, into its state's outcome. */
export async function sumUpCall(state: PhoneCallAgent, options: Pick<AgentOptions, 'callee' | 'goal' | 'model'>, hooks: Pick<AgentHooks, 'changed'>): Promise<void> {
  if (!state.lines.some((l) => l.who === 'them')) return;
  const prompt = `Summarize this phone call with ${options.callee} for the user. Its goal was:\n\n${options.goal}\n\nThe call (THEM is speech-to-text and may have errors):\n\n${transcriptOf(state.lines)}\n\nSay how it went in one to three plain sentences: whether the goal was accomplished, and any time, price, name or confirmation number worth keeping, exactly as said. If it wasn't accomplished or isn't clear, say so. Report only what the transcript says was said: don't guess at what anyone did, felt or meant beyond it. Write only those sentences.`;
  try {
    state.outcome = (await generateText(prompt, options.model)).trim() || null;
  } catch (error) {
    console.error('phone: summing up the call failed', error);
  }
  hooks.changed();
}

/** What phone-calls.mts drives: the Assistant on a call, whichever way it hears and talks. */
export interface CallAgent {
  readonly state: PhoneCallAgent;
  /** The call's sound is here, before it's answered: to be listening by the first "hello". */
  ready?(): void;
  /** The call was answered and its sound is here. */
  start(): void;
  /** The user says something to it, unheard by the other side. */
  guide(text: string): void;
  /** The call is over, or the user has it now. */
  stop(takenOver?: boolean): void;
  sumUp(): Promise<void>;
}

export class PhoneAgent implements CallAgent {
  readonly state: PhoneCallAgent;
  private options: AgentOptions;
  private hooks: AgentHooks;

  /** It has made at least one decision since the call was answered. */
  private decided = false;
  private recorder: ChildProcess | null = null;
  private player: ChildProcess | null = null;
  private stopped = false;
  private failures = 0;

  private rest: Buffer = Buffer.alloc(0);
  private clock = 0;
  private listener = new Listener();
  private detector: SpeechDetector | null = null;
  private run = 0;
  private lastVoice = 0;
  private lead: Int16Array[] = [];
  private turn: Turn | null = null;
  /** Bumped to stop what it's saying. */
  private performance = 0;
  private performing = false;
  private lastExchange = 0;
  private quiet = QUIET_MS;
  private nudging = false;
  private guided = false;

  constructor(options: AgentOptions, hooks: AgentHooks) {
    this.options = options;
    this.hooks = hooks;
    this.state = { goal: options.goal, realtime: false, status: 'waiting', question: null, lines: [], outcome: null, takenOver: false };
    void prepareTranscriber().catch((error: unknown) => console.error('phone: the transcriber didn’t start', error));
    void prepareVoice(options.voice);
  }

  /** The call was answered and its sound is here. */
  start(): void {
    if (this.stopped || this.recorder) return;
    this.setStatus('listening');
    this.detector = new SpeechDetector();
    const child = spawn('pw-cat', ['-r', '--raw', '--rate', String(RATE), '--channels', '1', '--format', 's16', '--latency', '20ms', '--target', AGENT_LISTEN, '-'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    this.recorder = child;
    child.stdout.on('data', (chunk: Buffer) => this.hear(chunk));
    child.on('error', () => this.fail('Couldn’t listen to the call.'));
    child.on('exit', () => {
      if (!this.stopped) this.fail('Couldn’t listen to the call.');
    });
  }

  /** The user says something to it, unheard by the other side. */
  guide(text: string): void {
    if (this.stopped) return;
    this.note('user', text);
    this.state.question = null;
    this.guided = true;
    this.hooks.changed();
    this.followGuidance();
  }

  /** The call is over, or the user has it now. */
  stop(takenOver = false): void {
    if (this.stopped) return;
    this.stopped = true;
    this.performance++;
    this.player?.kill('SIGKILL');
    this.recorder?.kill('SIGTERM');
    this.detector?.stop();
    this.turn = null;
    this.state.question = null;
    this.state.takenOver = takenOver;
    this.setStatus('done');
  }

  /** How it went, in a sentence or two for the user. */
  async sumUp(): Promise<void> {
    await sumUpCall(this.state, this.options, this.hooks);
  }

  // -------------------------------------------------------------------------
  // Listening
  // -------------------------------------------------------------------------

  private hear(chunk: Buffer): void {
    this.detector?.write(chunk);
    this.rest = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let at = 0;
    for (; this.rest.length - at >= FRAME * 2; at += FRAME * 2) {
      const samples = new Int16Array(FRAME);
      for (let i = 0; i < FRAME; i++) samples[i] = this.rest.readInt16LE(at + i * 2);
      this.frame(samples);
      if (this.stopped) return;
    }
    this.rest = this.rest.subarray(at);
  }

  private frame(samples: Int16Array): void {
    this.clock += FRAME_MS;
    let sum = 0;
    for (const s of samples) sum += s * s;
    const level = Math.sqrt(sum / samples.length) / 32768;
    const voiced = this.listener.hear(level, this.detector?.speech ?? null);
    this.run = voiced ? this.run + 1 : 0;

    if (!this.turn) {
      this.lead.push(samples);
      const needed = this.performing ? INTERRUPT_FRAMES : START_FRAMES;
      if (this.lead.length > LEAD_FRAMES + needed) this.lead.shift();
      if (this.run < needed) {
        this.whenQuiet();
        return;
      }
      const cutIn = this.performing;
      if (cutIn) this.interrupt();
      this.turn = { frames: this.lead, voicedMs: this.run * FRAME_MS, version: 1, asked: 0, line: null, cutIn, work: Promise.resolve() };
      this.lead = [];
      this.lastVoice = this.clock;
      this.setStatus('listening');
      return;
    }

    const turn = this.turn;
    turn.frames.push(samples);
    if (voiced) {
      turn.voicedMs += FRAME_MS;
      this.lastVoice = this.clock;
      // More than a click: what was heard before isn't all of it.
      if (this.run >= START_FRAMES && turn.version === turn.asked) turn.version++;
    }
    const gap = this.clock - this.lastVoice;
    const length = turn.frames.length * FRAME_MS;
    if (gap >= THINK_AFTER_MS && turn.asked !== turn.version) this.consider(turn);
    else if (length > MAX_PIECE_MS || (length > LONG_MS && gap >= 100)) this.transcribe(turn);
  }

  /** Transcribe what this turn has gathered, after what it had before. */
  private transcribe(turn: Turn): void {
    const { frames, voicedMs } = turn;
    turn.frames = [];
    turn.voicedMs = 0;
    if (voicedMs < MIN_VOICE_MS) return;
    turn.work = turn.work.then(async () => {
      const samples = new Int16Array(frames.length * FRAME);
      frames.forEach((f, i) => samples.set(f, i * FRAME));
      const text = words(await transcribePcm(samples, this.state.lines.slice(-4).map((l) => l.text).join(' '), { quick: true }));
      if (!text || this.stopped) return;
      if (turn.line) turn.line.text += ` ${text}`;
      else turn.line = this.note('them', text);
      this.lastExchange = this.clock;
      this.quiet = QUIET_MS;
      this.hooks.changed();
    });
    turn.work.catch(() => {});
  }

  /** They've paused: get what they said, and a reply to it, and say it if they don't go on. */
  private consider(turn: Turn): void {
    const version = turn.version;
    turn.asked = version;
    this.transcribe(turn);
    const current = () => !this.stopped && this.turn === turn && turn.version === version;
    void (async () => {
      try {
        await turn.work;
        if (!current()) return;
        if (!turn.line) {
          // A noise, or music: nothing to answer.
          this.turn = null;
          if (this.guided) this.followGuidance();
          // An interruption with no words is still an event for the model.
          else if (turn.cutIn) void this.goOn('Your speech was interrupted by a sound with no transcribed words.');
          return;
        }
        this.setStatus('thinking');
        const steps = parseReply(await this.think());
        if (!current()) return;
        const wait = REPLY_AFTER_MS - (this.clock - this.lastVoice);
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        if (!current()) return;
        this.turn = null;
        await this.perform(steps);
      } catch (error) {
        if (!current()) return;
        this.turn = null;
        this.stumble(error);
      }
    })();
  }

  /** Nobody is talking: the answer or the silence is an event for the model. */
  private whenQuiet(): void {
    if (this.performing || this.nudging) return;
    if (!this.decided) {
      if (this.clock >= HELLO_AFTER_MS && this.lastExchange === 0) void this.goOn('The call was answered. Nobody has spoken yet.');
      return;
    }
    const quiet = this.state.question ? Math.max(25_000, this.quiet) : this.quiet;
    if (this.clock - this.lastExchange < quiet) return;
    const seconds = Math.round((this.clock - this.lastExchange) / 1000);
    this.quiet = Math.min(MAX_QUIET_MS, this.quiet * 2);
    void this.goOn(`Nobody has spoken for ${seconds} seconds.${this.state.question ? ' The user has not answered your private question.' : ''}`);
  }

  /** The user told it something: it decides what to do once nobody is talking. */
  private followGuidance(): void {
    if (!this.guided || this.turn || this.performing || this.nudging || !this.recorder) return;
    void this.goOn('The user added private guidance (the last line).');
  }

  /** Think and act without them having said anything. */
  private async goOn(why: string): Promise<void> {
    if (this.nudging || this.stopped) return;
    this.nudging = true;
    try {
      const steps = parseReply(await this.think(why));
      this.nudging = false;
      if (!this.turn && !this.performing && !this.stopped) await this.perform(steps);
    } catch (error) {
      this.nudging = false;
      if (!this.stopped) this.stumble(error);
    }
  }

  // -------------------------------------------------------------------------
  // Talking
  // -------------------------------------------------------------------------

  /** Do a reply's steps in order, until it's talked over. */
  private async perform(steps: AgentStep[]): Promise<void> {
    const mine = ++this.performance;
    const going = () => !this.stopped && this.performance === mine;
    this.performing = true;
    this.guided = false;
    this.decided = true;
    this.lead = [];
    this.failures = 0;
    let more = false;
    try {
      for (const step of steps) {
        if (!going()) return;
        if (step.do === 'say') {
          const parts = spokenPieces(step.text);
          let line: PhoneCallLine | null = null;
          const make = (i: number) => {
            const audio = speakPcm(parts[i], this.options.voice, going);
            audio.catch(() => {});
            return audio;
          };
          let audio: Promise<{ pcm: Buffer; rate: number }> | null = make(0);
          for (let i = 0; audio && i < parts.length; i++) {
            const { pcm, rate } = await audio;
            if (!going()) return;
            audio = i + 1 < parts.length ? make(i + 1) : null;
            line = await this.play(parts[i], pcm, rate, line);
            if (!going()) return;
          }
        } else if (step.do === 'press') {
          this.note('note', `Pressed ${step.keys}`);
          await this.hooks.press(step.keys);
        } else if (step.do === 'ask') {
          this.state.question = step.question;
          this.hooks.changed();
        } else if (step.do === 'go on') {
          more = true;
        } else {
          this.hooks.hangUp();
          return;
        }
      }
    } finally {
      if (this.performance === mine) {
        this.performing = false;
        this.lastExchange = this.clock;
        if (!this.stopped) {
          this.setStatus('listening');
          if (more && !this.guided) void this.goOn('You chose [go on]: this is your immediate next turn.');
          else this.followGuidance();
        }
      }
    }
  }

  /** Say one piece, written on after `line`'s; resolves when it's been said, or cut off. */
  private play(text: string, pcm: Buffer, rate: number, before: PhoneCallLine | null): Promise<PhoneCallLine> {
    this.setStatus('speaking');
    const said = before ? `${before.text} ` : '';
    const line = before ?? this.note('assistant', text);
    line.text = said + text;
    this.hooks.changed();
    return new Promise((resolve) => {
      const started = Date.now();
      const child = spawn('pw-cat', ['-p', '--raw', '--rate', String(rate), '--channels', '1', '--format', 's16', '--latency', '20ms', '--target', AGENT_SPEAK, '-'], {
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      this.player = child;
      const length = (pcm.length / 2 / rate) * 1000;
      // Never waits on a device that's gone.
      const timer = setTimeout(() => child.kill('SIGKILL'), length + 3000);
      const done = () => {
        clearTimeout(timer);
        if (this.player === child) this.player = null;
        const part = (Date.now() - started) / length;
        if (part < 0.9) {
          const kept = text.split(' ');
          line.text = `${said}${kept.slice(0, Math.max(1, Math.floor(kept.length * part))).join(' ')}…`;
        }
        resolve(line);
      };
      child.on('error', done);
      child.on('exit', done);
      child.stdin.on('error', () => {});
      child.stdin.end(pcm);
    });
  }

  /** They talked over it. */
  private interrupt(): void {
    this.performance++;
    this.performing = false;
    this.player?.kill('SIGKILL');
  }

  // -------------------------------------------------------------------------
  // Thinking
  // -------------------------------------------------------------------------

  private transcript(): string {
    return transcriptOf(this.state.lines);
  }

  private think(why?: string): Promise<string> {
    const { goal, callee } = this.options;
    const now = new Date().toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    return this.generate(`You control one side of a live phone call. You called ${callee}. It's ${now}.

The user gave you this goal and context:
<goal>
${goal}
</goal>

Your output is spoken aloud word for word, except for these actions in square brackets:
- [press 2] sends phone keys.
- [wait] says nothing and waits for another event.
- [ask: question] asks the user something privately. Their answer appears as USER in the transcript and is not heard by the other side.
- [go on] gives you another turn immediately, without waiting for the other side.
- [hang up] ends the call.

In the transcript, THEM is automatic speech-to-text and may contain errors, or words from someone in the background who isn't talking to you, YOU is what you said, USER is private guidance, and NOTE is a call event.
${this.state.question ? `\nYou asked the user privately: "${this.state.question}". They have not answered yet.\n` : ''}${why ? `\nNew event: ${why}\n` : ''}
<call>
${this.transcript()}
</call>

Decide what to say or do next.`);
  }

  private generate(prompt: string): Promise<string> {
    return generateText(prompt, this.options.model);
  }

  /** Thinking or speaking failed: show the error, never put words in its mouth. */
  private stumble(error: unknown): void {
    console.error('phone: the Assistant stumbled in a call', error);
    this.failures++;
    this.decided = true;
    this.lastExchange = this.clock;
    this.note('note', `Something went wrong: ${error instanceof Error ? error.message : String(error)}`);
    if (this.failures >= MAX_FAILURES) this.hooks.hangUp();
    else this.setStatus('listening');
  }

  private fail(message: string): void {
    this.note('note', message);
    this.hooks.hangUp();
  }

  private note(who: PhoneCallLine['who'], text: string): PhoneCallLine {
    const line: PhoneCallLine = { who, text, time: Date.now() };
    this.state.lines.push(line);
    this.hooks.changed();
    return line;
  }

  private setStatus(status: PhoneCallAgent['status']): void {
    if (this.state.status === status) return;
    this.state.status = status;
    this.hooks.changed();
  }
}

// Who's talking on a call, for the Assistant (phone-agent.mts): a 20 ms frame
// at a time, whether the person on the other end is speaking, as opposed to
// the line's hiss, a television or a room's chatter behind them.
//
// Speech is told from other sound by Silero VAD (din-vad, os/din-vad.c) when
// it's there, or else by a level well over the line's own noise. Of the
// speech, the voice that counts is the one closest to the phone: the loudest,
// by far, as whoever holds a phone is to its microphone. Its level is
// followed as the call goes, and speech much quieter than it is someone in
// the background, which neither starts a turn nor keeps one from ending.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';

/** din-vad, the Speech feature's sherpa-onnx library it opens, and the model (os/configuration.nix). */
const HELPER = process.env.DIN_VAD_HELPER;
const LIBRARY = process.env.DIN_TTS_LIB;
const MODEL = process.env.DIN_VAD_MODEL;

/** The least that counts as voice, however quiet the line (of 1). */
const MIN_LEVEL = 0.008;
/** Over the line's noise by this much, without a VAD, is voice. */
const OVER_NOISE = 3.5;
/** Speech this much quieter than the speaker's, 14 dB, is someone else's. */
const FOCUS = 10 ** (-14 / 20);
/** How fast the speaker's level rises to louder speech, a frame at a time. */
const SPEAKER_RISE = 0.05;
/** And falls when they're quieter: half in about 45 s of speech. */
const SPEAKER_FALL = 0.99969;

export class Listener {
  /** The line's level with nobody talking. */
  noise = 0.002;
  /** The level of whoever is on the phone, 0 until they've spoken. */
  speaker = 0;
  /** The frame's level, smoothed over about 60 ms. */
  private loud = 0;

  /**
   * Whether this frame is the person on the phone talking. `level` is its
   * RMS (of 1); `speech` is the VAD's say, or null without one.
   */
  hear(level: number, speech: boolean | null): boolean {
    this.loud += (level - this.loud) * 0.3;
    // The noise follows the quiet quickly, and sound that isn't speech slowly.
    if (speech !== true) this.noise += (level - this.noise) * (level < this.noise ? 0.2 : 0.001);
    const sound = level > Math.max(MIN_LEVEL, this.noise * OVER_NOISE);
    if (!sound || speech === false) return false;
    if (this.loud > this.speaker) this.speaker += (this.loud - this.speaker) * SPEAKER_RISE;
    else this.speaker *= SPEAKER_FALL;
    return this.loud >= this.speaker * FOCUS;
  }
}

/**
 * Silero VAD over a call's sound: fed the same 16 kHz samples the call is
 * heard in, it says whether there's speech, 32 ms behind. Null while it
 * loads, and for good if it isn't installed or stops, when the level alone
 * has to do.
 */
export class SpeechDetector {
  speech: boolean | null = null;
  private child: ChildProcess | null = null;
  private ready = false;

  constructor() {
    if (!HELPER || !LIBRARY || !MODEL || ![HELPER, LIBRARY, MODEL].every((p) => fs.existsSync(p))) return;
    const child = spawn(HELPER, [LIBRARY, MODEL], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      let text = chunk.toString('latin1');
      if (!this.ready) {
        const at = text.indexOf('DVAD');
        if (at < 0) return;
        this.ready = true;
        text = text.slice(at + 4);
      }
      const last = text.at(-1);
      if (last === '1' || last === '0') this.speech = last === '1';
    });
    child.stdin?.on('error', () => {});
    child.on('error', () => this.gone());
    child.on('exit', (code, signal) => {
      if (this.child === child && signal !== 'SIGTERM') console.error(`[phone] din-vad exited (${signal ?? code}):\n${stderr.trim()}`);
      this.gone();
    });
  }

  /** The call's samples, as they come. */
  write(chunk: Buffer): void {
    if (this.ready && this.child?.stdin?.writable) this.child.stdin.write(chunk);
  }

  stop(): void {
    const child = this.child;
    this.gone();
    child?.kill('SIGTERM');
  }

  private gone(): void {
    this.child = null;
    this.ready = false;
    this.speech = null;
  }
}

// Sound Chromium can't decode, made into sound it can, for the din-file:
// URLs players load (serveLocalFile in files.mts).
//
// Chromium decodes AAC, MP3, Opus, Vorbis, FLAC and PCM, but on Linux not
// Dolby's AC-3 and E-AC-3, DTS or TrueHD, which most films and series come
// with. Given a video whose sound it can't decode, a <video> plays the
// picture in silence and says nothing. So a player asks first (<url>?media):
// FFmpeg's ffprobe says what the file holds, and whether its sound needs
// converting. If it does, the player loads <url>?transcode=<seconds>
// instead: FFmpeg reads the file from there, copies its picture as it is
// and turns its first soundtrack into stereo Opus, streamed as Matroska as
// it goes, its timestamps the file's own (-copyts), so the element's clock
// is the file's. A stream can't seek: the player seeks by loading the URL
// again at another time.
//
// FFmpeg parses a stranger's file, so it runs in the archive tools' sandbox
// (files.mts: no network, and nothing of home but that file, read-only),
// at low priority with its memory capped, and is killed when what loads it
// stops reading.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { memoryLimitKiB, sandboxPrefix } from './files.mts';
import { runCommand, which } from './system.mts';

/** Audio codecs (ffprobe's names) Electron's Chromium decodes itself. */
const DECODABLE_AUDIO = new Set([
  'aac', 'mp3', 'opus', 'vorbis', 'flac',
  'pcm_u8', 'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_alaw', 'pcm_mulaw',
]);

/** Video codecs it shows, so a copy of the picture plays. */
const SHOWN_VIDEO = new Set(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'theora']);

const PROBE_TIMEOUT_MS = 20_000;
/** Conversions running at once; starting another stops the oldest. */
const MAX_STREAMS = 4;
/** The furthest into a file a stream may start, in seconds (a week). */
const MAX_START = 7 * 24 * 3600;

export interface AudioTrack {
  /** Its place among the file's soundtracks (FFmpeg's 0:a:<index>). */
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
  channels: number | null;
}

export interface SubtitleTrack {
  /** `s:<n>`, the file's own nth subtitle stream, or `f:<name>`, a file of them beside it. */
  id: string;
  language: string | null;
  title: string | null;
  forced: boolean;
  default: boolean;
}

export interface MediaInfo {
  /** Whether its first soundtrack has to be converted to be heard. */
  transcode: boolean;
  /** Its length in seconds, when the container says. */
  duration: number | null;
  /** Whether it has a picture (not just a cover). */
  video: boolean;
  /** Its soundtracks, in order. */
  audio: AudioTrack[];
  /** Its subtitles that are text (pictures of text, as Blu-rays' are, can't be shown), and those in files beside it. */
  subtitles: SubtitleTrack[];
}

/** Subtitle codecs FFmpeg turns into WebVTT: text, not pictures. */
const TEXT_SUBTITLES = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'subviewer', 'microdvd']);
/** Files of subtitles found beside a video with its name: Film.srt, Film.en.srt, Film.English.forced.ass. */
const SUBTITLE_FILE = /\.(?:srt|vtt|ass|ssa)$/i;
/** The most a converted subtitle track may be. */
const MAX_SUBTITLE_BYTES = 16 * 1024 * 1024;
const SUBTITLE_TIMEOUT_MS = 120_000;

function ffmpeg(): string | null {
  const named = process.env.DIN_FFMPEG;
  if (named) return fs.existsSync(named) ? named : null;
  return which('ffmpeg');
}

/** ffprobe: beside DinOS's FFmpeg, else on PATH. */
function ffprobe(): string | null {
  const named = process.env.DIN_FFMPEG;
  if (named) {
    const beside = path.join(path.dirname(named), 'ffprobe');
    if (fs.existsSync(beside)) return beside;
  }
  return which('ffprobe');
}

/** Run a command sandboxed with only `files` to read, its memory capped, at low priority. */
async function confined(command: string, args: string[], files: string[]): Promise<[string, string[]]> {
  const script = 'limit=$1; shift; ulimit -v "$limit"; exec nice -n 10 "$@" </dev/null';
  return ['sh', ['-c', script, 'sh', String(memoryLimitKiB()), ...(await sandboxPrefix(files)), command, ...args]];
}

/** An argument naming the file that can't be taken for an option. */
const fileArg = (file: string) => (file.startsWith('-') ? `./${file}` : file);

const infoCache = new Map<string, Promise<MediaInfo>>();

interface ProbedStream {
  codec_type?: unknown;
  duration?: unknown;
  codec_name?: unknown;
  channels?: unknown;
  disposition?: { attached_pic?: unknown; default?: unknown; forced?: unknown };
  tags?: { language?: unknown; title?: unknown; DURATION?: unknown };
}

interface Probed {
  streams?: ProbedStream[];
  format?: { duration?: unknown };
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() && value !== 'und' ? value.trim().slice(0, 200) : null);

/**
 * What a file holds, whether its sound needs converting, and the subtitles
 * it has and has beside it (its own cached by its size and time).
 */
export async function mediaInfo(file: string, stats: fs.Stats): Promise<MediaInfo> {
  const key = `${file}\0${stats.size}\0${stats.mtimeMs}`;
  let info = infoCache.get(key);
  if (!info) {
    info = probe(file);
    infoCache.set(key, info);
    info.catch(() => infoCache.delete(key));
    if (infoCache.size > 64) infoCache.delete(infoCache.keys().next().value!);
  }
  const own = await info;
  if (!own.video) return own;
  return { ...own, subtitles: [...own.subtitles, ...(await subtitleFiles(file))] };
}

async function probe(file: string): Promise<MediaInfo> {
  const tool = ffprobe();
  if (!tool || !ffmpeg()) return { transcode: false, duration: null, video: false, audio: [], subtitles: [] };
  const [command, args] = await confined(tool, [
    '-v', 'error',
    '-show_entries', 'format=duration:stream=codec_type,codec_name,channels,duration:stream_disposition=attached_pic,default,forced:stream_tags=language,title,DURATION',
    '-of', 'json', fileArg(file),
  ], [file]);
  const { stdout } = await runCommand(command, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const probed = JSON.parse(stdout) as Probed;
  const streams = probed.streams ?? [];
  const videos = streams.filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio: AudioTrack[] = streams.filter((s) => s.codec_type === 'audio').map((s, index) => ({
    index,
    codec: String(s.codec_name ?? ''),
    language: text(s.tags?.language),
    title: text(s.tags?.title),
    channels: typeof s.channels === 'number' ? s.channels : null,
  }));
  const subtitles: SubtitleTrack[] = [];
  streams.filter((s) => s.codec_type === 'subtitle').forEach((s, n) => {
    if (!TEXT_SUBTITLES.has(String(s.codec_name))) return;
    subtitles.push({
      id: `s:${n}`,
      language: text(s.tags?.language),
      title: text(s.tags?.title),
      forced: s.disposition?.forced === 1,
      default: s.disposition?.default === 1,
    });
  });
  // How long the picture and sound last (Matroska says so in a tag), not the
  // container, whose subtitles may run on past them.
  const lengths = [...videos, ...streams.filter((s) => s.codec_type === 'audio')].map(streamLength).filter((n) => n > 0);
  const duration = lengths.length > 0 ? Math.max(...lengths) : Number(probed.format?.duration);
  const pictureShows = videos.length === 0 || SHOWN_VIDEO.has(String(videos[0].codec_name));
  return {
    transcode: audio.length > 0 && !DECODABLE_AUDIO.has(audio[0].codec) && pictureShows,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    video: videos.length > 0,
    audio,
    subtitles,
  };
}

/** A stream's length in seconds, from ffprobe or its DURATION tag (hh:mm:ss.nnn); 0 if neither says. */
function streamLength(stream: ProbedStream): number {
  const own = Number(stream.duration);
  if (Number.isFinite(own) && own > 0) return own;
  const tag = typeof stream.tags?.DURATION === 'string' ? /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(stream.tags.DURATION) : null;
  return tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) : 0;
}

/** Whether `audio` names one of its soundtracks. */
export function hasSoundtrack(info: MediaInfo, audio: number): boolean {
  return Number.isInteger(audio) && audio >= 0 && audio < info.audio.length;
}

/** The subtitle files beside a video that carry its name. */
async function subtitleFiles(file: string): Promise<SubtitleTrack[]> {
  const dir = path.dirname(file);
  const stem = path.basename(file).replace(/\.[^.]+$/, '');
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => SUBTITLE_FILE.test(name) && name.startsWith(stem) && (name.length === stem.length + 4 || name[stem.length] === '.'))
    .sort()
    .slice(0, 50)
    .map((name) => {
      // What's between the video's name and the extension: "en", "English.forced".
      const parts = name.slice(stem.length, -4).split('.').filter(Boolean);
      const forced = parts.some((p) => /^forced$/i.test(p));
      const rest = parts.filter((p) => !/^(?:forced|default|sdh|cc)$/i.test(p));
      return {
        id: `f:${name}`,
        language: rest.find((p) => /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(p)) ?? null,
        title: rest.join(' ') || name,
        forced,
        default: false,
      };
    });
}

const subtitleCache = new Map<string, Promise<string>>();

/**
 * A subtitle track as WebVTT: one of the file's own (`s:<n>`) or a file of
 * them beside it (`f:<name>`, one `mediaInfo` lists). Null for one it
 * doesn't have.
 */
export async function subtitleVtt(file: string, stats: fs.Stats, id: string): Promise<string | null> {
  const info = await mediaInfo(file, stats);
  if (!info.subtitles.some((s) => s.id === id)) return null;
  const tool = ffmpeg();
  if (!tool) return null;
  let source = file;
  if (id.startsWith('f:')) source = path.join(path.dirname(file), id.slice(2));
  const sourceStats = source === file ? stats : await fs.promises.stat(source);
  const key = `${source}\0${sourceStats.size}\0${sourceStats.mtimeMs}\0${id}`;
  let vtt = subtitleCache.get(key);
  if (!vtt) {
    vtt = convertSubtitle(tool, file, source, id);
    subtitleCache.set(key, vtt);
    vtt.catch(() => subtitleCache.delete(key));
    if (subtitleCache.size > 16) subtitleCache.delete(subtitleCache.keys().next().value!);
  }
  return vtt;
}

async function convertSubtitle(tool: string, file: string, source: string, id: string): Promise<string> {
  const input: string[] = [];
  if (source !== file) {
    // FFmpeg takes a file of subtitles to be UTF-8; most others are Windows' Western encoding.
    const bytes = await fs.promises.readFile(source);
    if (bytes.length > MAX_SUBTITLE_BYTES) throw new Error('Too big');
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      input.push('-sub_charenc', 'CP1252');
    }
  }
  const [command, args] = await confined(tool, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    ...input, '-i', fileArg(source),
    '-map', source === file ? `0:s:${Number(id.slice(2))}` : '0:s:0',
    '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1',
  ], [source]);
  const { stdout } = await runCommand(command, args, { timeout: SUBTITLE_TIMEOUT_MS, maxBuffer: MAX_SUBTITLE_BYTES });
  return stdout;
}

const running = new Set<ChildProcess>();

/**
 * The file from `start` seconds, its picture copied and its soundtrack
 * `audio` as stereo Opus, as a streamed Response; `null` when FFmpeg isn't
 * here.
 */
export async function transcodedResponse(file: string, info: MediaInfo, start: number, audio: number, headers: Record<string, string>): Promise<Response | null> {
  const tool = ffmpeg();
  if (!tool) return null;
  const at = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), MAX_START);
  const [command, args] = await confined(tool, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-ss', at.toFixed(3), '-i', fileArg(file),
    ...(info.video ? ['-map', '0:V:0', '-c:v', 'copy'] : ['-vn']),
    '-map', `0:a:${audio}`, '-c:a', 'libopus', '-b:a', '192k', '-ac', '2',
    '-sn', '-dn', '-copyts',
    ...(info.video ? ['-f', 'matroska', '-live', '1'] : ['-f', 'webm']),
    'pipe:1',
  ], [file]);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  running.add(child);
  child.once('exit', () => running.delete(child));
  child.once('error', () => running.delete(child));
  if (running.size > MAX_STREAMS) {
    const oldest = running.values().next().value;
    oldest?.kill('SIGKILL');
    if (oldest) running.delete(oldest);
  }
  const out = child.stdout!;
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      out.on('data', (chunk: Buffer) => {
        if (done) return;
        controller.enqueue(new Uint8Array(chunk));
        // Read no further ahead than the player: FFmpeg waits on the pipe.
        if ((controller.desiredSize ?? 0) <= 0) out.pause();
      });
      out.once('end', () => {
        if (!done) controller.close();
        done = true;
      });
      out.once('error', (error) => {
        if (!done) controller.error(error);
        done = true;
      });
    },
    pull() {
      out.resume();
    },
    cancel() {
      done = true;
      child.kill('SIGKILL');
    },
  }, { highWaterMark: 32 });
  return new Response(body, {
    status: 200,
    headers: { ...headers, 'content-type': info.video ? 'video/x-matroska' : 'audio/webm', 'cache-control': 'no-store', 'accept-ranges': 'none' },
  });
}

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

export interface MediaInfo {
  /** Whether its sound has to be converted to be heard. */
  transcode: boolean;
  /** Its length in seconds, when the container says. */
  duration: number | null;
  /** Whether it has a picture (not just a cover). */
  video: boolean;
}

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

/** Run a command sandboxed with only `file` to read, its memory capped, at low priority. */
async function confined(command: string, args: string[], file: string): Promise<[string, string[]]> {
  const script = 'limit=$1; shift; ulimit -v "$limit"; exec nice -n 10 "$@" </dev/null';
  return ['sh', ['-c', script, 'sh', String(memoryLimitKiB()), ...(await sandboxPrefix([file])), command, ...args]];
}

/** An argument naming the file that can't be taken for an option. */
const fileArg = (file: string) => (file.startsWith('-') ? `./${file}` : file);

const infoCache = new Map<string, Promise<MediaInfo>>();

interface Probed {
  streams?: { codec_type?: unknown; codec_name?: unknown; disposition?: { attached_pic?: unknown } }[];
  format?: { duration?: unknown };
}

/** What a file holds, and whether its sound needs converting (cached by its size and time). */
export function mediaInfo(file: string, stats: fs.Stats): Promise<MediaInfo> {
  const key = `${file}\0${stats.size}\0${stats.mtimeMs}`;
  let info = infoCache.get(key);
  if (!info) {
    info = probe(file);
    infoCache.set(key, info);
    info.catch(() => infoCache.delete(key));
    if (infoCache.size > 64) infoCache.delete(infoCache.keys().next().value!);
  }
  return info;
}

async function probe(file: string): Promise<MediaInfo> {
  const tool = ffprobe();
  if (!tool || !ffmpeg()) return { transcode: false, duration: null, video: false };
  const [command, args] = await confined(tool, [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name:stream_disposition=attached_pic', '-of', 'json', fileArg(file),
  ], file);
  const { stdout } = await runCommand(command, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const probed = JSON.parse(stdout) as Probed;
  const streams = probed.streams ?? [];
  const videos = streams.filter((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const audio = streams.find((s) => s.codec_type === 'audio');
  const duration = Number(probed.format?.duration);
  const pictureShows = videos.length === 0 || SHOWN_VIDEO.has(String(videos[0].codec_name));
  return {
    transcode: !!audio && !DECODABLE_AUDIO.has(String(audio.codec_name)) && pictureShows,
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    video: videos.length > 0,
  };
}

const running = new Set<ChildProcess>();

/**
 * The file from `start` seconds, its picture copied and its sound as stereo
 * Opus, as a streamed Response; `null` when FFmpeg isn't here.
 */
export async function transcodedResponse(file: string, info: MediaInfo, start: number, headers: Record<string, string>): Promise<Response | null> {
  const tool = ffmpeg();
  if (!tool) return null;
  const at = Math.min(Math.max(0, Number.isFinite(start) ? start : 0), MAX_START);
  const [command, args] = await confined(tool, [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-ss', at.toFixed(3), '-i', fileArg(file),
    ...(info.video ? ['-map', '0:V:0', '-c:v', 'copy'] : ['-vn']),
    '-map', '0:a:0', '-c:a', 'libopus', '-b:a', '192k', '-ac', '2',
    '-sn', '-dn', '-copyts',
    ...(info.video ? ['-f', 'matroska', '-live', '1'] : ['-f', 'webm']),
    'pipe:1',
  ], file);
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
    headers: { ...headers, 'content-type': info.video ? 'video/x-matroska' : 'audio/webm', 'cache-control': 'no-store' },
  });
}

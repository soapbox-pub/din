// The image decoder's sandbox: a hidden window that turns pictures and
// videos from anywhere (a file's thumbnail, a sender's picture, an MMS, a
// web page's notification icon, a program's icon) into plain pixels.
//
// Image decoders are written in C++ and fed strangers' bytes, which is where
// a bug turns into an exploit. Decoded in the main process (nativeImage's
// createFromBuffer), one would have had everything Din has; decoded in the
// desktop's or an app's renderer, everything that renderer reaches through
// its bridges. So none of it happens there. The window is sandboxed, has no
// Node, and lives in an in-memory session of its own where every request but
// its own data: page and the files of the jobs it's been given is cancelled
// and every permission is refused. Its page is an opaque-origin data: URL
// whose CSP allows nothing but blob: images and those files as media; it
// can't navigate or open windows. What it sends back is only a width, a
// height and that many pixels, checked here, which main makes a NativeImage
// of (createFromBitmap reads no format): encoding them again (toPNG, toJPEG)
// parses nothing of the stranger's.
//
// It starts with the first job and is closed once it's been idle a while. A
// job that takes too long fails and closes it, and a crash closes it; either
// way the other jobs it had go to a new one, once each, so a file that kills
// it every time fails without taking every thumbnail with it.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BrowserWindow, nativeImage, session, type NativeImage } from 'electron';
import { serveLocalFile } from './files.mts';

/** The scheme the decoder loads a video it takes a frame from (din-decode://<token>/). */
export const DECODE_SCHEME = 'din-decode';

const PARTITION = 'din-image-decoder';
const PRELOAD = path.join(import.meta.dirname, 'image-decoder-preload.cjs');

/** Pictures bigger than this, in bytes, aren't decoded. */
export const MAX_DECODE_BYTES = 64 * 1024 * 1024;
/** The longest side asked for is at most this. */
const MAX_SIDE = 4096;
const IMAGE_TIMEOUT_MS = 15_000;
const VIDEO_TIMEOUT_MS = 20_000;
/** Closed after this long with nothing to do. */
const IDLE_MS = 30_000;
/** Jobs the page works on at once; the rest wait. */
const CONCURRENCY = 4;

const PAGE =
  '<!doctype html><meta charset="utf-8">' +
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src blob:; media-src ${DECODE_SCHEME}:">` +
  '<title>Image decoder</title>';

/**
 * The page's script, run once it's loaded: each job's bytes (or a video's
 * URL) drawn at the size asked for, read back, and sent as premultiplied
 * BGRA, the bitmap createFromBitmap takes.
 */
const SCRIPT = `(() => {
  const host = window.imageDecoderHost;
  const size = (w, h, max, square) => {
    if (square) { const side = Math.min(w, h); const out = Math.max(1, Math.min(side, max)); return { sx: (w - side) / 2, sy: (h - side) / 2, sw: side, sh: side, w: out, h: out }; }
    const scale = Math.min(1, max / Math.max(w, h));
    return { sx: 0, sy: 0, sw: w, sh: h, w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
  };
  const pixels = (source, w, h, max, square) => {
    if (!w || !h) throw new Error('No picture');
    const r = size(w, h, max, square);
    const canvas = new OffscreenCanvas(r.w, r.h);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, r.sx, r.sy, r.sw, r.sh, 0, 0, r.w, r.h);
    const data = ctx.getImageData(0, 0, r.w, r.h).data;
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      out[i] = (data[i + 2] * a + 127) / 255;
      out[i + 1] = (data[i + 1] * a + 127) / 255;
      out[i + 2] = (data[i] * a + 127) / 255;
      out[i + 3] = a;
    }
    return { width: r.w, height: r.h, pixels: out };
  };
  const image = async (job) => {
    const blob = new Blob([job.bytes]);
    try {
      const bitmap = await createImageBitmap(blob);
      try { return pixels(bitmap, bitmap.width, bitmap.height, job.max, job.square); } finally { bitmap.close(); }
    } catch {
      // What createImageBitmap won't take from a blob (SVG) an <img> may,
      // which runs no script in one.
      const url = URL.createObjectURL(new Blob([job.bytes], { type: job.type || '' }));
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        return pixels(img, img.naturalWidth || 300, img.naturalHeight || 150, job.max, job.square);
      } finally { URL.revokeObjectURL(url); }
    }
  };
  const video = (job) => new Promise((resolve, reject) => {
    const el = document.createElement('video');
    const finish = (fn) => { el.onseeked = el.onerror = el.onloadedmetadata = null; try { fn(); } finally { el.removeAttribute('src'); el.load(); } };
    el.muted = true;
    el.preload = 'auto';
    el.crossOrigin = 'anonymous';
    el.onloadedmetadata = () => {
      const d = Number.isFinite(el.duration) ? el.duration : 0;
      el.currentTime = Math.min(d * 0.1, 30);
    };
    el.onseeked = () => finish(() => { try { resolve(pixels(el, el.videoWidth, el.videoHeight, job.max, false)); } catch (e) { reject(e); } });
    el.onerror = () => finish(() => reject(new Error('Not a video this can play')));
    el.src = job.url;
  });
  host.onJob(async (job) => {
    try {
      const out = job.kind === 'video' ? await video(job) : await image(job);
      host.done({ id: job.id, ...out });
    } catch (e) {
      host.done({ id: job.id, error: String(e && e.message || e) });
    }
  });
})();`;

type Job =
  | { id: string; kind: 'image'; bytes: Uint8Array; type: string; max: number; square: boolean }
  | { id: string; kind: 'video'; url: string; max: number };

interface Pending {
  job: Job;
  resolve: (image: NativeImage) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  /** The video file's token, served while the job runs. */
  token?: string;
  /** The decoder it was given to, while it runs. */
  decoder?: Decoder;
  /** Whether it was given to a decoder that died, and so goes again only once. */
  retried?: boolean;
}

/** Video files being read, by the token in their din-decode:// URL. */
const videoFiles = new Map<string, string>();

let prepared: Electron.Session | null = null;

function decoderSession(): Electron.Session {
  if (prepared) return prepared;
  const ses = session.fromPartition(PARTITION);
  ses.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !/^(data|blob):/.test(details.url) && !details.url.startsWith(`${DECODE_SCHEME}://`) });
  });
  ses.protocol.handle(DECODE_SCHEME, (request) => {
    let file: string | undefined;
    try {
      file = videoFiles.get(new URL(request.url).hostname);
    } catch {
      // Not a URL: nothing.
    }
    if (!file) return new Response(null, { status: 404 });
    return serveLocalFile(request, file, { 'access-control-allow-origin': '*' });
  });
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
  prepared = ses;
  return ses;
}

interface Decoder {
  win: BrowserWindow;
  ready: Promise<void>;
}

let decoder: Decoder | null = null;
const queue: Pending[] = [];
const running = new Map<string, Pending>();
let idleTimer: NodeJS.Timeout | undefined;

function startDecoder(): Decoder {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      webgl: false,
      spellcheck: false,
      enableWebSQL: false,
      navigateOnDragDrop: false,
      backgroundThrottling: false,
      session: decoderSession(),
      preload: PRELOAD,
    },
  });
  const contents = win.webContents;
  contents.setAudioMuted(true);
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-frame-navigate', (event) => {
    if (!event.isMainFrame) event.preventDefault();
  });
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const self: Decoder = {
    win,
    ready: (async () => {
      await contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
      await contents.executeJavaScript(SCRIPT);
    })(),
  };
  contents.ipc.on('image-decoder:done', (_event, outcome: unknown) => finished(self, outcome));
  let dead = false;
  const gone = () => {
    if (dead) return;
    dead = true;
    if (decoder === self) decoder = null;
    requeue(self);
  };
  contents.once('render-process-gone', () => {
    gone();
    if (!win.isDestroyed()) win.destroy();
  });
  win.once('closed', gone);
  return self;
}

function stopDecoder(): void {
  const d = decoder;
  decoder = null;
  if (d && !d.win.isDestroyed()) d.win.destroy();
}

/**
 * A decoder died (crashed, or closed for a job that hung): its other jobs
 * go to the next one, each only once, so a file that kills it every time
 * fails rather than taking the next decoder down too.
 */
function requeue(dead: Decoder): void {
  const again: Pending[] = [];
  for (const [id, p] of running) {
    if (p.decoder !== dead) continue;
    running.delete(id);
    clearTimeout(p.timer);
    p.decoder = undefined;
    if (p.retried) {
      settle(p, () => p.reject(new Error('The image decoder stopped.')));
    } else {
      p.retried = true;
      again.push(p);
    }
  }
  queue.unshift(...again);
  pump();
}

function settle(p: Pending, fn: () => void): void {
  clearTimeout(p.timer);
  if (p.token) videoFiles.delete(p.token);
  fn();
}

/** What a decoder's page sent back for one of its jobs: its pixels, checked. */
function finished(from: Decoder, outcome: unknown): void {
  const o = (outcome ?? {}) as { id?: unknown; width?: unknown; height?: unknown; pixels?: unknown; error?: unknown };
  if (typeof o.id !== 'string') return;
  const p = running.get(o.id);
  if (!p || p.decoder !== from) return;
  running.delete(o.id);
  const { width, height, pixels } = o;
  const ok =
    typeof width === 'number' && typeof height === 'number' &&
    Number.isInteger(width) && Number.isInteger(height) &&
    width >= 1 && height >= 1 && width <= p.job.max && height <= p.job.max &&
    pixels instanceof Uint8Array && pixels.length === width * height * 4;
  settle(p, () => {
    if (!ok) p.reject(new Error(typeof o.error === 'string' ? o.error.slice(0, 200) : 'Not a picture'));
    else p.resolve(nativeImage.createFromBitmap(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.length), { width, height }));
  });
  pump();
}

function pump(): void {
  clearTimeout(idleTimer);
  while (running.size < CONCURRENCY && queue.length > 0) {
    const p = queue.shift()!;
    decoder ??= startDecoder();
    const d = decoder;
    p.decoder = d;
    running.set(p.job.id, p);
    p.timer = setTimeout(() => {
      // Wedged, or worse: this job fails, and the decoder goes (its other
      // jobs to the next one).
      running.delete(p.job.id);
      settle(p, () => p.reject(new Error('Decoding took too long.')));
      if (decoder === d) decoder = null;
      if (!d.win.isDestroyed()) d.win.destroy();
    }, p.job.kind === 'video' ? VIDEO_TIMEOUT_MS : IMAGE_TIMEOUT_MS);
    d.ready.then(
      () => {
        if (running.get(p.job.id) === p && !d.win.isDestroyed()) d.win.webContents.send('image-decoder:job', p.job);
      },
      () => {
        if (running.get(p.job.id) !== p) return;
        running.delete(p.job.id);
        settle(p, () => p.reject(new Error('The image decoder didn’t start.')));
        pump();
      },
    );
  }
  if (running.size === 0 && queue.length === 0 && decoder) idleTimer = setTimeout(stopDecoder, IDLE_MS);
}

function run(job: Job, token?: string): Promise<NativeImage> {
  return new Promise((resolve, reject) => {
    queue.push({ job, resolve, reject, token });
    pump();
  });
}

function side(max: number): number {
  return Math.max(1, Math.min(MAX_SIDE, Math.round(max)));
}

/**
 * A picture's pixels, no more than `max` on its longest side (or, with
 * `square`, its middle square, `max` on a side), decoded in the sandbox.
 * Rejects what isn't a picture it can read.
 */
export function decodeImage(bytes: Uint8Array, { max, square = false, type = '' }: { max: number; square?: boolean; type?: string }): Promise<NativeImage> {
  if (bytes.byteLength === 0) return Promise.reject(new Error('Not a picture'));
  if (bytes.byteLength > MAX_DECODE_BYTES) return Promise.reject(new Error('The picture is too big'));
  return run({ id: randomUUID(), kind: 'image', bytes: new Uint8Array(bytes), type: type.slice(0, 100), max: side(max), square });
}

/** A frame from early in a video file, no more than `max` on its longest side, decoded in the sandbox. */
export function videoFrame(file: string, { max }: { max: number }): Promise<NativeImage> {
  const token = randomUUID();
  videoFiles.set(token, file);
  return run({ id: randomUUID(), kind: 'video', url: `${DECODE_SCHEME}://${token}/${encodeURIComponent(path.basename(file))}`, max: side(max) }, token);
}

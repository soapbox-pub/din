import { useEffect, useRef, useState } from 'react';
import type { ThemeSnapshot } from '@/sdk/din';
import { cn } from '@/lib/utils';

/**
 * A picture, a video, a song, a PDF or a 3D model shown in the file
 * viewer's frame (src/frames/file-viewer): a page of Din's own build,
 * loaded from the app's origin with `sandbox="allow-scripts"`, which makes
 * it an opaque origin Chromium gives a process of its own. Everything that
 * decodes the file (image and video decoders, fonts and pictures in a PDF,
 * a model's textures) runs there, where none of the app's bridges are, so
 * a file built to break a decoder gets nothing (docs/security-model.md).
 *
 * The frame can't fetch the app's din-file: URLs (they answer only the
 * app's origin), so a picture, video or song streams from its URL as an
 * element's source, and a PDF's or a model's bytes are read here and handed
 * over. A video's tracks come the same way: what main says it holds
 * (`?media`: its soundtracks, its subtitles, whether its sound must be
 * converted), read here before it's shown, and a subtitle track's WebVTT
 * (`?subtitle=<id>`) when the frame asks for it. The theme goes with them.
 * Keys the frame doesn't use come back here,
 * dispatched on the frame's element, so the app's own keys (Preview's
 * arrows, Quick Look's Space) still work while it has the focus; a
 * picture's zoom keys go the other way.
 */

export type IsolatedKind = 'image' | 'video' | 'audio' | 'pdf' | 'model';

/** What the app tells the frame to show. */
export interface ViewerShow {
  type: 'din-viewer-show';
  kind: IsolatedKind;
  name: string;
  /** Changes when the view should start over (another file). */
  key: string;
  /** A picture's, a video's or a song's din-file: URL. */
  url?: string;
  /** A PDF's or a model's bytes. */
  bytes?: ArrayBuffer;
  /** What a video holds, when main could say (electron/media-transcode.mts). */
  media?: ViewerMedia | null;
}

export interface ViewerAudioTrack {
  index: number;
  codec: string;
  language: string | null;
  title: string | null;
  channels: number | null;
}

export interface ViewerSubtitleTrack {
  id: string;
  language: string | null;
  title: string | null;
  forced: boolean;
  default: boolean;
}

/** What main's `?media` says of a video. */
export interface ViewerMedia {
  /** Whether its first soundtrack has to be converted (`?transcode`) to be heard. */
  transcode: boolean;
  duration: number | null;
  audio: ViewerAudioTrack[];
  subtitles: ViewerSubtitleTrack[];
}

/** A subtitle track's WebVTT, as the frame asked (null: it couldn't be read). */
export interface ViewerSubtitle {
  type: 'din-viewer-subtitle';
  id: string;
  vtt: string | null;
}

export interface ViewerTheme {
  type: 'din-viewer-theme';
  theme: ThemeSnapshot;
}

/** A key pressed in the app, for the picture's zoom (+, - and 0). */
export interface ViewerZoomKey {
  type: 'din-viewer-key';
  key: string;
}

export type ToViewer = ViewerShow | ViewerTheme | ViewerZoomKey | ViewerSubtitle;

/** A key the frame left alone, for the app. */
export interface ViewerKey {
  type: 'din-viewer-key';
  key: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat: boolean;
}

/** The frame asking for a subtitle track's WebVTT. */
export interface ViewerSubtitleRequest {
  type: 'din-viewer-subtitle-request';
  id: string;
}

export type FromViewer = { type: 'din-viewer-ready' } | ViewerKey | ViewerSubtitleRequest;

/** The frame's page, from the app's own origin. */
function frameUrl(): string {
  return new URL('/src/frames/file-viewer/index.html', location.href).href;
}

/** PDFs and models bigger than this aren't shown. */
const MAX_BYTES = 512 * 1024 * 1024;
/** Subtitle tracks bigger than this aren't shown. */
const MAX_SUBTITLE_CHARS = 16 * 1024 * 1024;
/** How long a video waits on what main says it holds before it's shown without. */
const MEDIA_WAIT_MS = 4000;

/** A din-file: URL with a query of main's (`media`, `subtitle=<id>`) added to it. */
function withQuery(url: string, name: string, value = ''): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'din-file:') return null;
    u.searchParams.set(name, value);
    return u.href;
  } catch {
    return null;
  }
}

/** What main says a video holds, or null (not a din-file: URL, no FFmpeg, too slow). */
async function videoMedia(url: string, signal: AbortSignal): Promise<ViewerMedia | null> {
  const ask = withQuery(url, 'media');
  if (!ask) return null;
  const timeout = AbortSignal.timeout(MEDIA_WAIT_MS);
  try {
    const response = await fetch(ask, { signal: AbortSignal.any([signal, timeout]) });
    if (!response.ok) return null;
    const info = (await response.json()) as Partial<ViewerMedia>;
    return {
      transcode: info.transcode === true,
      duration: typeof info.duration === 'number' ? info.duration : null,
      audio: Array.isArray(info.audio) ? info.audio : [],
      subtitles: Array.isArray(info.subtitles) ? info.subtitles : [],
    };
  } catch {
    return null;
  }
}

const ZOOM_KEYS = new Set(['+', '=', '-', '_', '0']);

export function IsolatedFileView({ kind, url, name, viewKey, className }: { kind: IsolatedKind; url: string; name: string; viewKey: string; className?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // The file's URL, for the frame's requests for its subtitles.
  const urlRef = useRef(url);
  useEffect(() => {
    urlRef.current = url;
  }, [url]);

  // The frame's own messages: that it's ready, and keys for the app.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const el = frame.current;
      if (!el || e.source !== el.contentWindow) return;
      const data = (e.data ?? {}) as Partial<FromViewer>;
      if (data.type === 'din-viewer-ready') setReady(true);
      else if (data.type === 'din-viewer-subtitle-request' && typeof data.id === 'string') {
        const id = data.id.slice(0, 1024);
        const ask = withQuery(urlRef.current, 'subtitle', id);
        void (async () => {
          let vtt: string | null = null;
          try {
            const response = ask ? await fetch(ask) : null;
            if (response?.ok) vtt = await response.text();
            if (vtt && vtt.length > MAX_SUBTITLE_CHARS) vtt = null;
          } catch {
            vtt = null;
          }
          el.contentWindow?.postMessage({ type: 'din-viewer-subtitle', id, vtt } satisfies ViewerSubtitle, '*');
        })();
      } else if (data.type === 'din-viewer-key' && typeof data.key === 'string') {
        const k = data as ViewerKey;
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: k.key.slice(0, 32),
          code: String(k.code).slice(0, 32),
          ctrlKey: k.ctrlKey === true,
          shiftKey: k.shiftKey === true,
          altKey: k.altKey === true,
          metaKey: k.metaKey === true,
          repeat: k.repeat === true,
          bubbles: true,
          cancelable: true,
        }));
      }
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);

  // The theme, now and as it changes.
  useEffect(() => {
    const din = window.din;
    const el = frame.current;
    if (!ready || !din || !el?.contentWindow) return;
    const send = (theme: ThemeSnapshot) => el.contentWindow?.postMessage({ type: 'din-viewer-theme', theme } satisfies ViewerTheme, '*');
    send(din.theme.current);
    return din.theme.onChange(send);
  }, [ready]);

  // What to show: a URL to stream, or a PDF's or a model's bytes.
  useEffect(() => {
    const target = frame.current?.contentWindow;
    if (!ready || !target) return;
    if (kind === 'image' || kind === 'audio') {
      target.postMessage({ type: 'din-viewer-show', kind, name, key: viewKey, url } satisfies ViewerShow, '*');
      return;
    }
    const aborted = new AbortController();
    if (kind === 'video') {
      void videoMedia(url, aborted.signal).then((media) => {
        if (!aborted.signal.aborted) target.postMessage({ type: 'din-viewer-show', kind, name, key: viewKey, url, media } satisfies ViewerShow, '*');
      });
      return () => aborted.abort();
    }
    void (async () => {
      const response = await fetch(url, { signal: aborted.signal });
      if (!response.ok) throw new Error('This file can’t be read.');
      if (Number(response.headers.get('content-length') ?? 0) > MAX_BYTES) throw new Error('This file is too big to show.');
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength > MAX_BYTES) throw new Error('This file is too big to show.');
      if (aborted.signal.aborted) return;
      setFailed(null);
      target.postMessage({ type: 'din-viewer-show', kind, name, key: viewKey, bytes } satisfies ViewerShow, '*', [bytes]);
    })().catch((error: unknown) => {
      if (!aborted.signal.aborted) setFailed(error instanceof Error ? error.message : String(error));
    });
    return () => aborted.abort();
  }, [ready, kind, url, name, viewKey]);

  // A picture's zoom keys, pressed while the focus is out here (Preview keeps it on its root).
  useEffect(() => {
    if (kind !== 'image') return;
    const onKeyDown = (e: KeyboardEvent) => {
      const el = frame.current;
      const target = e.target;
      if (!el || !(target instanceof Element) || e.altKey || e.metaKey || e.ctrlKey || !ZOOM_KEYS.has(e.key)) return;
      if (!target.contains(el)) return;
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      el.contentWindow?.postMessage({ type: 'din-viewer-key', key: e.key } satisfies ViewerZoomKey, '*');
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [kind]);

  if (failed) return <p className="grid h-full place-items-center p-6 text-sm text-muted-foreground">{failed}</p>;
  return (
    <iframe
      ref={frame}
      title={name}
      src={frameUrl()}
      sandbox="allow-scripts"
      allow="fullscreen; autoplay"
      allowFullScreen
      referrerPolicy="no-referrer"
      className={cn('block size-full border-0 bg-transparent', className)}
    />
  );
}

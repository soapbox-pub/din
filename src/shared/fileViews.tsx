import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';

/**
 * The views of what a file holds that decode it: the picture (with its
 * zoom) and the video or song. They run only in the file viewer's
 * sandboxed frame (src/frames/file-viewer), never in an app or the desktop,
 * so a file built to break a decoder reaches a process with none of their
 * powers (IsolatedFileView in FileViewerBody.tsx frames them).
 */

/** Each press of + or - zooms by this factor. */
const ZOOM_STEP = 1.25;
const MIN_ZOOM = 0.05;
const MAX_ZOOM = 32;
/** Padding around the picture when fit to the window (Tailwind p-4). */
const FIT_PADDING = 16;

export function ImageView({ url, name }: { url: string; name: string }) {
  // Fit to the window (null), or a scale of the picture's own size. Click
  // switches between fit and actual size; + and - zoom in and out, 0 fits.
  const [zoom, setZoom] = useState<number | null>(null);
  // A version that fails (caught half-written) is replaced by the next.
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = failedUrl === url;
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The point of the picture at the middle of the view, as fractions of the
  // scrolled area, kept there across a zoom.
  const anchor = useRef<{ x: number; y: number } | null>(null);

  const zoomTo = useCallback((next: (current: number) => number | null) => {
    const scroller = scrollRef.current;
    if (!scroller || !natural) return;
    anchor.current = {
      x: (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth,
      y: (scroller.scrollTop + scroller.clientHeight / 2) / scroller.scrollHeight,
    };
    setZoom((z) => {
      // Zooming from fit starts at the scale fit was showing.
      const current = z ?? Math.min(
        (scroller.clientWidth - 2 * FIT_PADDING) / natural.width,
        (scroller.clientHeight - 2 * FIT_PADDING) / natural.height,
      );
      const value = next(current);
      return value === null ? null : Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
    });
  }, [natural]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const a = anchor.current;
    anchor.current = null;
    if (!scroller || !a) return;
    scroller.scrollLeft = a.x * scroller.scrollWidth - scroller.clientWidth / 2;
    scroller.scrollTop = a.y * scroller.scrollHeight - scroller.clientHeight / 2;
  }, [zoom]);

  // The keys arrive wherever focus sits around the picture (the Preview
  // window keeps it on its own root), so listen on the document and take
  // the ones aimed at an element holding this view.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const scroller = scrollRef.current;
      const target = e.target;
      if (!scroller || !(target instanceof Element) || e.altKey || e.metaKey) return;
      if (!target.contains(scroller) && !scroller.contains(target)) return;
      if (target.closest('input, textarea, select, [contenteditable="true"]')) return;
      let step: ((z: number) => number | null) | undefined;
      if (e.key === '+' || e.key === '=') step = (z) => z * ZOOM_STEP;
      else if (e.key === '-' || e.key === '_') step = (z) => z / ZOOM_STEP;
      else if (e.key === '0') step = () => null;
      if (!step) return;
      e.preventDefault();
      zoomTo(step);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [zoomTo]);

  if (failed) {
    return (
      <p className="grid h-full place-items-center p-6 text-sm text-muted-foreground">
        This image can’t be shown.
      </p>
    );
  }
  return (
    <div className="relative h-full">
      <div
        ref={scrollRef}
        data-image-scroller
        className={cn(
          'h-full overflow-auto bg-[repeating-conic-gradient(var(--color-muted)_0_25%,transparent_0_50%)] bg-[length:16px_16px]',
          zoom === null ? 'cursor-zoom-in p-4' : 'cursor-zoom-out',
        )}
        onClick={() => zoomTo(() => (zoom === null ? 1 : null))}
      >
        <div className={cn(zoom === null ? 'size-full' : 'grid min-h-full w-max min-w-full place-items-center')}>
          <img
            key={url}
            src={url}
            alt={name}
            draggable={false}
            onLoad={(e) => setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
            onError={() => setFailedUrl(url)}
            style={zoom !== null && natural ? { width: natural.width * zoom, height: natural.height * zoom } : undefined}
            className={cn(zoom === null ? 'size-full object-contain' : 'max-w-none')}
          />
        </div>
      </div>
      {zoom !== null && (
        <span className="pointer-events-none absolute right-3 bottom-3 rounded-md bg-background/80 px-2 py-0.5 text-xs tabular-nums text-foreground shadow-sm backdrop-blur">
          {Math.round(zoom * 100)}%
        </span>
      )}
    </div>
  );
}

/**
 * A video or a song that plays from where it was when its file changes:
 * at once while it's paused, and once it's paused or ends while playing,
 * so a change never cuts it off. Only the first version plays by itself.
 */
export function MediaPlayer({ kind, url, className }: { kind: 'video' | 'audio'; url: string; className?: string }) {
  const ref = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const [src, setSrc] = useState(url);
  const [first] = useState(url);
  const resumeAt = useRef<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || url === src) return;
    const swap = () => {
      resumeAt.current = el.ended ? null : el.currentTime;
      setSrc(url);
    };
    if (el.paused || el.ended) {
      swap();
      return;
    }
    el.addEventListener('pause', swap, { once: true });
    return () => el.removeEventListener('pause', swap);
  }, [url, src]);

  const Tag = kind;
  return (
    <Tag
      ref={ref}
      src={src}
      controls
      autoPlay={src === first}
      onLoadedMetadata={(e) => {
        const at = resumeAt.current;
        resumeAt.current = null;
        if (at !== null) e.currentTarget.currentTime = Math.min(at, e.currentTarget.duration || at);
      }}
      className={className}
    />
  );
}

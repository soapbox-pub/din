import { fileUrl } from '@/lib/fs';
import { hasOwnIcon, isPlayableVideo, isViewableImage } from '@/lib/fileTypes';

/**
 * Thumbnails for the Files app and the desktop: small renditions of
 * pictures and video frames, and programs' own icons (AppImages', .exes'),
 * cached as object URLs for the session. None is decoded here: main decodes
 * the file in the image decoder's sandbox (electron/image-decoder.mts) and
 * sends a PNG made from its pixels (din-file: URLs' ?thumb and ?icon), so a
 * file built to break a decoder never reaches the desktop's or an app's
 * process. Only a few are made at once, and a thumbnail scrolled out of view
 * before its turn is skipped.
 */

/** Longest edge of a thumbnail, in px (enough for the largest grid zoom on HiDPI). */
const THUMB_SIZE = 256;
/** Pictures bigger than this aren't worth decoding for an icon. */
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
/** Thumbnails kept before the oldest are dropped. */
const CACHE_LIMIT = 1500;
const CONCURRENCY = 3;

interface ThumbSource {
  path: string;
  size: number | null;
  mtimeMs: number | null;
}

const cache = new Map<string, Promise<string | null>>();
const queue: { run: () => Promise<void>; wanted: () => boolean }[] = [];
let running = 0;

function pump(): void {
  while (running < CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!;
    if (!job.wanted()) continue;
    running++;
    void job.run().finally(() => {
      running--;
      pump();
    });
  }
}

/** The file's URL with `key` (and its value) in its query. */
async function withQuery(path: string, key: string, value = ''): Promise<string> {
  const url = new URL(await fileUrl(path));
  url.searchParams.set(key, value);
  return url.href;
}

/** What main made for `url`, as an object URL, or null. */
async function made(url: string): Promise<string | null> {
  const response = await fetch(url);
  if (!response.ok) return null;
  return URL.createObjectURL(await response.blob());
}

/** A picture's or a video's thumbnail, decoded in main's sandbox (?thumb). */
async function mediaThumb(src: ThumbSource, image: boolean): Promise<string | null> {
  if (image && src.size !== null && src.size > MAX_IMAGE_BYTES) return null;
  return made(await withQuery(src.path, 'thumb', String(THUMB_SIZE)));
}

/**
 * A program's own icon (an AppImage's or an .exe's), which the file protocol pulls out
 * of it at `?icon`, already small enough to show as it is.
 */
async function ownIcon(src: ThumbSource): Promise<string | null> {
  return made(await withQuery(src.path, 'icon'));
}

/**
 * A thumbnail URL for a file, or null when it has none. `wanted` is asked
 * just before the work starts, so callers that have gone away (scrolled
 * out of view, unmounted) don't cost a decode.
 */
export function getThumbnail(src: ThumbSource, wanted: () => boolean): Promise<string | null> {
  const name = src.path.slice(src.path.lastIndexOf('/') + 1);
  const isImage = isViewableImage(name);
  const isIcon = hasOwnIcon(name);
  if (!isImage && !isIcon && !isPlayableVideo(name)) return Promise.resolve(null);
  const key = `${src.path}\0${src.mtimeMs ?? ''}\0${src.size ?? ''}`;
  const cached = cache.get(key);
  if (cached) return cached;

  const promise = new Promise<string | null>((resolve) => {
    queue.push({
      wanted: () => {
        if (wanted()) return true;
        // Nobody's waiting: forget it so the next caller queues it afresh.
        cache.delete(key);
        resolve(null);
        return false;
      },
      run: () =>
        (isIcon && !isImage ? ownIcon(src) : mediaThumb(src, isImage))
          .catch(() => null)
          .then(resolve),
    });
    pump();
  });
  cache.set(key, promise);

  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      const stale = cache.get(oldest);
      cache.delete(oldest);
      void stale?.then((url) => {
        if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
      });
    }
  }
  return promise;
}

/** Whether a thumbnail is already made (so it can show without a fade). */
export function peekThumbnail(src: ThumbSource): Promise<string | null> | undefined {
  return cache.get(`${src.path}\0${src.mtimeMs ?? ''}\0${src.size ?? ''}`);
}

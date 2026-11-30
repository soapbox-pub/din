import { lazy, Suspense, useEffect, useState } from 'react';
import { applyTheme, markAccessibility } from '@/sdk/theme';
import { ImageView, MediaPlayer } from '@/shared/fileViews';
import type { FromViewer, ToViewer, ViewerShow } from '@/shared/IsolatedFileView';

/**
 * pdf.js, with its worker's code run here rather than in a worker (an opaque
 * origin can't start one from Din's files): it's this frame's own process
 * either way.
 */
const PdfView = lazy(async () => {
  (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import('pdfjs-dist/build/pdf.worker.min.mjs');
  return import('@/shared/PdfView');
});
const ModelView = lazy(() => import('@/shared/model/ModelView'));

function post(message: FromViewer): void {
  parent.postMessage(message, '*');
}

/** What's shown: the file's URL, or a blob: URL made of the bytes handed over. */
interface Shown {
  show: ViewerShow;
  url: string;
}

/** What the frame shows, as the window that framed it says. */
export function Viewer() {
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== parent) return;
      const data = (e.data ?? {}) as Partial<ToViewer>;
      if (data.type === 'din-viewer-theme' && data.theme) applyTheme(data.theme);
      else if (data.type === 'din-viewer-show') {
        const show = data as ViewerShow;
        let url: string | null = null;
        if (show.bytes instanceof ArrayBuffer) url = URL.createObjectURL(new Blob([show.bytes]));
        else if (typeof show.url === 'string' && show.url.startsWith('din-file:')) url = show.url;
        if (!url) return;
        setShown((was) => {
          if (was?.url.startsWith('blob:')) URL.revokeObjectURL(was.url);
          return { show: { ...show, bytes: undefined }, url };
        });
      } else if (data.type === 'din-viewer-key' && typeof data.key === 'string') {
        // A zoom key pressed in the app: as if pressed on the picture.
        const target = document.querySelector('[data-image-scroller]') ?? document.body;
        target.dispatchEvent(new KeyboardEvent('keydown', { key: data.key.slice(0, 8), bubbles: true, cancelable: true }));
      }
    };
    addEventListener('message', onMessage);
    // A key nothing here used goes to the app (Preview's arrows, Quick Look's Space).
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !e.isTrusted) return;
      const { key, code, ctrlKey, shiftKey, altKey, metaKey, repeat } = e;
      post({ type: 'din-viewer-key', key, code, ctrlKey, shiftKey, altKey, metaKey, repeat });
    };
    addEventListener('keydown', onKeyDown);
    const offMarks = markAccessibility();
    post({ type: 'din-viewer-ready' });
    return () => {
      removeEventListener('message', onMessage);
      removeEventListener('keydown', onKeyDown);
      offMarks();
    };
  }, []);

  if (!shown) return null;
  const { show, url } = shown;
  switch (show.kind) {
    case 'image':
      return <ImageView key={show.key} url={url} name={show.name} />;
    case 'video':
      return (
        <div className="grid h-full place-items-center bg-black">
          <MediaPlayer key={show.key} kind="video" url={url} className="max-h-full max-w-full" />
        </div>
      );
    case 'audio':
      return (
        <div className="grid h-full place-items-center">
          <MediaPlayer key={show.key} kind="audio" url={url} className="w-full" />
        </div>
      );
    case 'pdf':
      return (
        <Suspense fallback={null}>
          <PdfView key={show.key} url={url} />
        </Suspense>
      );
    case 'model':
      return (
        <Suspense fallback={null}>
          <ModelView key={show.key} url={url} name={show.name} />
        </Suspense>
      );
    default:
      return null;
  }
}

import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ArrowLeft, ArrowRight, Bot, Globe, Hand, Lock, RotateCw, X } from 'lucide-react';
import type { AppComponentProps } from '@/lib/apps';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import {
  cssCursor,
  getAgentBrowserBridge,
  pageHost,
  profileLabel,
  type AgentInput,
  type AgentPage,
} from '@/lib/agentBrowser';
import { cn } from '@/lib/utils';
import { PillButton, StatusPill, Toolbar, ToolButton } from '@/shared/appChrome';
import { toolIcon } from '@/shared/appChromeStyles';

/** The page's modifier keys, as the DevTools protocol numbers them. */
function modifiersOf(e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number {
  return (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
}

const BUTTONS = ['left', 'middle', 'right'] as const;

/**
 * One of the Assistant's hidden pages (electron/agent-browser.mts), shown
 * live: its offscreen frames drawn as they come, and the user's pointer and
 * keys sent to it, so it can be watched and used as a Web Browser tab is.
 * It's the page itself, in the profile the Assistant opened it in, not a
 * copy in another session; closing the window leaves it with the Assistant.
 *
 * Opened with launch params `page` (its number) by `din web show`, by a
 * hand-off, and from the menu bar. While the page is handed to the user,
 * a band over it says why, and Hand Back gives it back.
 */
export function AssistantBrowserWindow({ windowId, params }: AppComponentProps) {
  const id = typeof params?.page === 'string' ? params.page : '';
  const bridge = getAgentBrowserBridge();
  const { close } = useWindowActions();
  const [page, setPage] = useState<AgentPage | null>(null);
  const [gone, setGone] = useState(false);
  const [cursor, setCursor] = useState('default');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const areaRef = useRef<HTMLDivElement>(null);
  // The size of the last frame: the page's, in its own pixels.
  const frameSize = useRef({ width: 0, height: 0 });

  useWindowTitle(page ? page.title || pageHost(page.url) || 'Assistant’s browser' : 'Assistant’s browser');

  // What the page is now, and whether it's still there.
  useEffect(() => {
    if (!bridge || !id) return;
    let live = true;
    const apply = (pages: AgentPage[]) => {
      const found = pages.find((p) => p.id === id) ?? null;
      setPage(found);
      if (!found) setGone(true);
    };
    bridge.list().then((pages) => live && apply(pages), () => {});
    const offChanged = bridge.onChanged((pages) => live && apply(pages));
    const offClosed = bridge.onClosed((closed) => {
      if (closed === id) setGone(true);
    });
    return () => {
      live = false;
      offChanged();
      offClosed();
    };
  }, [bridge, id]);

  // Its frames, while this window shows it.
  useEffect(() => {
    if (!bridge || !id || gone) return;
    let drawing = false;
    let next: { jpeg: Uint8Array; width: number; height: number } | null = null;
    const draw = async () => {
      if (drawing || !next) return;
      drawing = true;
      const frame = next;
      next = null;
      try {
        const bitmap = await createImageBitmap(new Blob([frame.jpeg as BlobPart], { type: 'image/jpeg' }));
        const canvas = canvasRef.current;
        if (canvas) {
          if (canvas.width !== frame.width || canvas.height !== frame.height) {
            canvas.width = frame.width;
            canvas.height = frame.height;
          }
          canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
          frameSize.current = { width: frame.width, height: frame.height };
        }
        bitmap.close();
      } catch {
        // A frame that won't decode: the next one will do.
      }
      drawing = false;
      if (next) void draw();
    };
    const offFrame = bridge.onFrame((frame) => {
      if (frame.id !== id) return;
      next = frame;
      void draw();
    });
    const offCursor = bridge.onCursor((c) => {
      if (c.id === id) setCursor(cssCursor(c.cursor));
    });
    void bridge.view(id, true).catch(() => setGone(true));
    return () => {
      offFrame();
      offCursor();
      void bridge.view(id, false).catch(() => {});
    };
  }, [bridge, id, gone]);

  // The page takes the window's size.
  useEffect(() => {
    const area = areaRef.current;
    if (!bridge || !id || !area || gone) return;
    let timer: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      window.clearTimeout(timer);
      const { width, height } = entry.contentRect;
      timer = window.setTimeout(() => void bridge.resize(id, Math.round(width), Math.round(height)).catch(() => {}), 120);
    });
    observer.observe(area);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [bridge, id, gone]);

  const send = useCallback(
    (event: AgentInput) => {
      if (bridge && id) void bridge.input(id, event).catch(() => {});
    },
    [bridge, id],
  );

  /** A point on the canvas, in the page's pixels. */
  const pointOf = (e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const { width, height } = frameSize.current;
    return {
      x: ((e.clientX - rect.left) * (width || rect.width)) / (rect.width || 1),
      y: ((e.clientY - rect.top) * (height || rect.height)) / (rect.height || 1),
    };
  };

  const moveFrame = useRef<number | null>(null);
  const lastMove = useRef<PointerEvent<HTMLCanvasElement> | null>(null);
  const clicks = useRef({ at: 0, x: 0, y: 0, count: 0 });

  const mouse = (kind: 'mousePressed' | 'mouseReleased' | 'mouseMoved', e: PointerEvent<HTMLCanvasElement>, clickCount = 0) => {
    const { x, y } = pointOf(e);
    send({
      type: 'mouse',
      kind,
      x,
      y,
      button: kind === 'mouseMoved' ? 'none' : (BUTTONS[e.button] ?? 'left'),
      buttons: e.buttons,
      clickCount,
      modifiers: modifiersOf(e),
    });
  };

  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    const c = clicks.current;
    const now = performance.now();
    c.count = now - c.at < 400 && Math.abs(e.clientX - c.x) < 5 && Math.abs(e.clientY - c.y) < 5 ? c.count + 1 : 1;
    c.at = now;
    c.x = e.clientX;
    c.y = e.clientY;
    mouse('mousePressed', e, c.count);
  };
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => mouse('mouseReleased', e, clicks.current.count);
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    lastMove.current = e;
    if (moveFrame.current !== null) return;
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = null;
      if (lastMove.current) mouse('mouseMoved', lastMove.current);
    });
  };

  // Wheel events are passive in React: listen directly, to keep the window from scrolling.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const { x, y } = pointOf(e);
      const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
      send({ type: 'mouse', kind: 'mouseWheel', x, y, button: 'none', buttons: 0, clickCount: 0, modifiers: modifiersOf(e), deltaX: e.deltaX * scale, deltaY: e.deltaY * scale });
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  });

  const onKey = (kind: 'keyDown' | 'keyUp', e: KeyboardEvent<HTMLCanvasElement>) => {
    // Super's combinations are the desktop's.
    if (e.metaKey || e.key === 'Meta') return;
    e.preventDefault();
    const printable = e.key.length === 1 && !e.ctrlKey && !e.altKey;
    send({
      type: 'key',
      kind,
      key: e.key,
      code: e.code,
      keyCode: e.keyCode,
      text: printable ? e.key : e.key === 'Enter' ? '\r' : undefined,
      modifiers: modifiersOf(e),
      repeat: e.repeat,
    });
  };

  const act = (how: 'back' | 'forward' | 'reload') => {
    if (bridge && id) void bridge.navigate(id, how).catch(() => {});
  };

  if (!bridge || !id || gone) {
    return (
      <div className="grid h-full w-full place-items-center bg-background p-6 text-center">
        <div className="flex max-w-xs flex-col items-center gap-3">
          <Globe className="size-8 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">
            {bridge ? 'The Assistant closed this page.' : 'The Assistant’s browser isn’t available here.'}
          </p>
          <PillButton onClick={() => close(windowId)}>Close window</PillButton>
        </div>
      </div>
    );
  }

  const secure = page?.url.startsWith('https:') ?? false;
  const SiteIcon = secure ? Lock : Globe;

  return (
    <div className="flex h-full w-full flex-col bg-background">
      <Toolbar aria-label="Page">
        <ToolButton label="Back" onClick={() => act('back')}>
          <ArrowLeft {...toolIcon} />
        </ToolButton>
        <ToolButton label="Forward" onClick={() => act('forward')}>
          <ArrowRight {...toolIcon} />
        </ToolButton>
        <ToolButton label="Reload" onClick={() => act('reload')}>
          <RotateCw {...toolIcon} className={cn(toolIcon.className, page?.loading && 'motion-safe:animate-spin')} />
        </ToolButton>
        <div className="mx-2 flex h-9 min-w-0 flex-1 items-center gap-2 rounded-full bg-foreground/[0.05] px-3 text-sm text-muted-foreground">
          <SiteIcon className="size-4 shrink-0" aria-label={secure ? 'Secure connection' : 'Not secure'} />
          <span className="min-w-0 flex-1 select-text truncate" title={page?.url}>
            {page?.url}
          </span>
        </div>
        {page && (
          <StatusPill title="The profile the Assistant opened this page in" className="mr-1 gap-1.5 text-xs">
            <Bot className="size-3.5" aria-hidden />
            {profileLabel(page.profile)}
          </StatusPill>
        )}
        <ToolButton label="Close page" onClick={() => void bridge.close(id).catch(() => {})}>
          <X {...toolIcon} />
        </ToolButton>
      </Toolbar>
      {page?.handoff && (
        <div role="status" className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-selected px-4 py-2">
          <Hand className="size-4.5 shrink-0 text-ink-accent" aria-hidden />
          <p className="min-w-0 flex-1 text-sm text-foreground">
            <span className="font-medium">The Assistant handed this to you.</span> {page.handoff.reason}
          </p>
          <PillButton size="sm" variant="primary" onClick={() => void bridge.handBack(id).catch(() => {})}>
            Hand Back
          </PillButton>
        </div>
      )}
      <div ref={areaRef} className="relative min-h-0 flex-1 overflow-hidden bg-white">
        <canvas
          ref={canvasRef}
          tabIndex={0}
          aria-label={`The page ${page?.title || pageHost(page?.url ?? '')}, as the Assistant has it`}
          className="absolute inset-0 size-full outline-none"
          style={{ cursor }}
          onPointerDown={onPointerDown}
          onPointerUp={onPointerUp}
          onPointerMove={onPointerMove}
          onContextMenu={(e) => e.preventDefault()}
          onKeyDown={(e) => onKey('keyDown', e)}
          onKeyUp={(e) => onKey('keyUp', e)}
        />
      </div>
    </div>
  );
}

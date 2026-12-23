import { useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { MonitorsContext, type MonitorsLayout } from '@/contexts/MonitorsContext';
import { setScreenBoundary } from '@/lib/screenBoundary';
import {
  assistantAreaRect,
  getMonitorsBridge,
  monitorsSignature,
  screenOf,
  setScreenRect,
  simulatedAssistantArea,
  simulatedMonitors,
  toMonitors,
  type HostMonitor,
  type Rect,
  type Size,
} from '@/lib/monitors';

/** The current viewport size, kept fresh on resize (zoom changes resize too). */
function useViewportSize(): { width: number; height: number } {
  const [size, setSize] = useState(() => ({ width: window.innerWidth, height: window.innerHeight }));
  useEffect(() => {
    const onResize = () => {
      setSize((prev) =>
        prev.width === window.innerWidth && prev.height === window.innerHeight
          ? prev
          : { width: window.innerWidth, height: window.innerHeight },
      );
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  return size;
}

/**
 * Tracks the monitors Din's window spans and makes the primary one the home
 * of everything that isn't a desktop window.
 *
 * With more than one monitor, <body> is shrunk to the primary monitor's
 * rectangle and made the containing block for fixed-position elements, so
 * every overlay - dialogs, toasts, popovers, OSDs, the window switcher -
 * lands on the primary monitor without knowing monitors exist. The few
 * layers that do span every monitor (the wallpaper, the window stack, the
 * boot veil) use ScreenLayer or position themselves from this context.
 */
export function MonitorsProvider({ children }: { children: React.ReactNode }) {
  const [host, setHost] = useState<HostMonitor[] | null>(simulatedMonitors);
  const [assistantSize, setAssistantSize] = useState<Size | null>(simulatedAssistantArea);
  const [asked, setAsked] = useState(() => !getMonitorsBridge() || simulatedMonitors() !== null);
  const viewport = useViewportSize();

  useEffect(() => {
    const bridge = getMonitorsBridge();
    if (!bridge || simulatedMonitors()) return;
    let live = true;
    bridge.get().then(
      (monitors) => {
        if (live) setHost(monitors);
      },
      () => {},
    ).finally(() => {
      if (live) setAsked(true);
    });
    const unsubscribe = bridge.onChange(setHost);
    // Its size is fixed for the session; where it is follows the displays.
    bridge.assistantArea?.().then(
      (size) => {
        if (live) setAssistantSize(size);
      },
      () => {},
    );
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);

  const zoom = getMonitorsBridge()?.zoomFactor() ?? 1;
  const monitors = toMonitors(host, zoom);
  const assistantArea = assistantAreaRect(host, assistantSize, zoom);
  const area = assistantArea ? `${assistantArea.x},${assistantArea.y},${assistantArea.width}x${assistantArea.height}` : '';
  const signature = `${monitorsSignature(monitors)}@${viewport.width}x${viewport.height}:${asked}:${area}`;
  // Rebuilt only when the layout actually changes, so the desktop doesn't
  // re-render for a re-report of the same monitors.
  const layout = useMemo<MonitorsLayout>(
    () => ({
      monitors,
      primary: monitors.find((m) => m.primary) ?? monitors[0],
      width: viewport.width,
      height: viewport.height,
      screen: screenOf(monitors),
      ready: asked,
      assistantArea,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [signature],
  );
  // Code outside React (popup placement, cropping a capture) reads the same
  // screen, current before any child renders with it.
  setScreenRect(layout.screen);

  const { primary, width, height } = layout;
  const spans = primary.x !== 0 || primary.y !== 0 || primary.width !== width || primary.height !== height;

  useLayoutEffect(() => {
    if (!spans) return;
    const { body } = document;
    const saved = body.style.cssText;
    Object.assign(body.style, {
      position: 'absolute',
      left: `${primary.x}px`,
      top: `${primary.y}px`,
      width: `${primary.width}px`,
      height: `${primary.height}px`,
      margin: '0',
      // Makes <body> the containing block for position: fixed.
      contain: 'layout',
    });
    // Radix's popovers and menus are placed by floating-ui, which looks for a
    // fixed element's containing block but never considers <body>: it places
    // them in viewport coordinates, as if <body> were still at the origin.
    // Pull them back by the primary monitor's offset to compensate. Not while
    // the desktop's layer is open for a fullscreen page (PageFullscreenHost):
    // it's an element, which floating-ui does account for.
    const popperFix = document.createElement('style');
    popperFix.textContent = `[data-radix-popper-content-wrapper]:not(#shell[open] *) { left: ${-primary.x}px !important; top: ${-primary.y}px !important; }`;
    document.head.appendChild(popperFix);
    return () => {
      body.style.cssText = saved;
      popperFix.remove();
    };
  }, [spans, primary.x, primary.y, primary.width, primary.height]);

  return (
    <MonitorsContext.Provider value={layout}>
      {children}
      {/* What menus, popovers and tooltips keep within (src/lib/screenBoundary.ts). */}
      <ScreenLayer aria-hidden ref={setScreenBoundary} className="pointer-events-none invisible" />
      <AssistantAreaCover area={assistantArea} primary={layout.primary} />
    </MonitorsContext.Provider>
  );
}

/**
 * While Din's whole window is captured as the screen (a page sharing the
 * entire screen, an app recording it), an opaque cover over the Assistant's
 * area, beside the displays, so what the Assistant has open there never
 * goes into the video. Its windows keep running under it.
 */
function AssistantAreaCover({ area, primary }: { area: Rect | null; primary: Rect }) {
  const [captured, setCaptured] = useState(false);
  useEffect(() => {
    const bridge = getMonitorsBridge();
    if (!bridge?.onCaptured) return;
    let live = true;
    bridge.captured?.().then(
      (now) => {
        if (live) setCaptured(now);
      },
      () => {},
    );
    const unsubscribe = bridge.onCaptured(setCaptured);
    return () => {
      live = false;
      unsubscribe();
    };
  }, []);
  if (!captured || !area) return null;
  return (
    <div
      aria-hidden
      data-assistant-cover=""
      className="pointer-events-none fixed z-[2147483647] bg-black"
      // From inside <body>, which is the primary monitor's rectangle.
      style={{ left: area.x - primary.x, top: area.y - primary.y, width: area.width, height: area.height }}
    />
  );
}

/**
 * A fixed layer covering the user's screen - every monitor, and not the
 * Assistant's area beyond them - whatever the primary monitor's offset. Its
 * own coordinates are viewport coordinates, so children can be placed
 * straight from clientX/clientY. Outside a MonitorsProvider it simply covers
 * the viewport.
 */
export function ScreenLayer({ style, ...props }: React.ComponentProps<'div'>) {
  const layout = useContext(MonitorsContext);
  return <div {...props} style={{ position: 'fixed', ...screenLayerRect(layout), ...style }} />;
}

/**
 * CSS placing an element over the screen from inside <body>: from the
 * viewport's corner (so its coordinates are the viewport's) to the screen's
 * far edges.
 */
function screenLayerRect(layout: MonitorsLayout | undefined): React.CSSProperties {
  if (!layout) return { inset: 0 };
  const { screen } = layout;
  return { left: -layout.primary.x, top: -layout.primary.y, width: screen.x + screen.width, height: screen.y + screen.height };
}

import { memo, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useScratchpadArea, useWindow, useWindowActions, useWindowSelector, useWindowStore } from '@/contexts/WindowManagerContext';
import { homeArea, isShown, SCRATCHPAD, SCRATCHPAD_BACKDROP_Z, windowRect, windowStackZ, type WindowSession, type WindowState } from '@/hooks/useWindows';
import { menuBarWindow, paintsBarStrip } from '@/lib/menuBarWindow';
import { primaryArea, rectStyle, type WorkArea } from '@/lib/monitors';
import { cn } from '@/lib/utils';
import { movingWindows, subscribeMovingWindows } from '@/lib/windowGestures';
import { sameItems } from '@/lib/windowStore';
import { Window } from './Window';

/**
 * The windows another one wholly covers: one above it, at rest, whose rect
 * contains its own. Nothing of a covered window shows but a blur of it
 * through the frosted chrome on top, so Window hides it, and its pages stop
 * painting and animating for nobody (a maximized terminal over a stack of
 * browser windows was the case that ran hot). Frameless windows don't
 * cover: they draw what they like, transparency included. A window mid-
 * gesture doesn't either, since its committed rect isn't where it's painted.
 */
function coveredWindows(
  windows: WindowState[],
  areas: WorkArea[],
  moving: ReadonlySet<string>,
): Set<string> {
  const shown = windows.filter(isShown);
  const covers = shown
    .filter((w) => !w.frameless && !moving.has(w.id))
    .map((w) => ({ z: windowStackZ(w), rect: windowRect(w, areas) }));
  const covered = new Set<string>();
  for (const w of shown) {
    if (moving.has(w.id)) continue;
    const r = windowRect(w, areas);
    const z = windowStackZ(w);
    const hidden = covers.some(
      (c) =>
        c.z > z &&
        c.rect.x <= r.x &&
        c.rect.y <= r.y &&
        c.rect.x + c.rect.width >= r.x + r.width &&
        c.rect.y + c.rect.height >= r.y + r.height,
    );
    if (hidden) covered.add(w.id);
  }
  return covered;
}

/** Whether no window is shown on the scratchpad. */
function scratchpadEmpty(s: WindowSession): boolean {
  return !s.windows.some((w) => w.workspace === SCRATCHPAD && isShown(w));
}

/** What each window draws with that depends on the others, as bits. */
const COVERED = 1;
const TOP = 2;
const ON_BAR = 4;

/** Each window's bits, worked out for the whole stack at once. */
function stackFlags(s: WindowSession, moving: ReadonlySet<string>, areas: WorkArea[], taskbar: boolean): Map<string, number> {
  const covered = coveredWindows(s.windows, areas, moving);
  const topZ = s.windows.reduce((max, w) => (isShown(w) ? Math.max(max, w.z) : max), 0);
  // The backdrop takes focus when there are no scratchpad windows to focus.
  const backdrop = s.scratchpad !== null && areas.some((a) => a.id === s.scratchpad) && scratchpadEmpty(s) ? s.scratchpad : null;
  const barArea = primaryArea(areas);
  const barWindow = taskbar ? null : menuBarWindow(s.windows, barArea);
  const flags = new Map<string, number>();
  for (const w of s.windows) {
    const top = isShown(w) && w.z === topZ && !(backdrop !== null && homeArea(areas, w)?.id === backdrop);
    const onBar = !taskbar && paintsBarStrip(w, barWindow, barArea);
    flags.set(w.id, (covered.has(w.id) ? COVERED : 0) | (top ? TOP : 0) | (onBar ? ON_BAR : 0));
  }
  return flags;
}

const windowIds = (s: WindowSession) => s.windows.map((w) => w.id);

/**
 * The stack's bits, worked out once for each window state and set of
 * windows mid-gesture, however many windows ask.
 */
function cachedStackFlags(areas: WorkArea[], taskbar: boolean) {
  const cache = new WeakMap<WindowSession, WeakMap<ReadonlySet<string>, Map<string, number>>>();
  return (s: WindowSession, moving: ReadonlySet<string>): Map<string, number> => {
    let forState = cache.get(s);
    if (!forState) cache.set(s, (forState = new WeakMap()));
    let flags = forState.get(moving);
    if (!flags) forState.set(moving, (flags = stackFlags(s, moving, areas, taskbar)));
    return flags;
  };
}

/**
 * The windows. The stack re-renders only when a window comes or goes; each
 * window follows its own state and its bits (stackFlags), so a change to
 * one window, or a gesture starting on it, re-renders that one and any
 * other whose bits it changed.
 */
export const WindowStack = memo(function WindowStack({ areas, taskbar }: { areas: WorkArea[]; taskbar: boolean }) {
  const store = useWindowStore();
  const ids = useWindowSelector(windowIds, sameItems);
  const flagsOf = useMemo(() => cachedStackFlags(areas, taskbar), [areas, taskbar]);
  // A window's bits change with the windows and with the gestures on them.
  const subscribe = useMemo(() => (listener: () => void) => {
    const offWindows = store.subscribe(listener);
    const offGestures = subscribeMovingWindows(listener);
    return () => {
      offWindows();
      offGestures();
    };
  }, [store]);
  return ids.map((id) => <StackedWindow key={id} id={id} flagsOf={flagsOf} subscribe={subscribe} />);
});

const StackedWindow = memo(function StackedWindow({ id, flagsOf, subscribe }: {
  id: string;
  flagsOf: (s: WindowSession, moving: ReadonlySet<string>) => Map<string, number>;
  subscribe: (listener: () => void) => () => void;
}) {
  const store = useWindowStore();
  // The stack only lists ids in this state, so the window is there.
  const win = useWindow(id)!;
  const bits = () => flagsOf(store.get(), movingWindows()).get(id) ?? 0;
  const flags = useSyncExternalStore(subscribe, bits, bits);
  return (
    <Window
      window={win}
      stackZ={windowStackZ(win)}
      isTop={(flags & TOP) !== 0}
      covered={(flags & COVERED) !== 0}
      onBar={(flags & ON_BAR) !== 0}
    />
  );
});

/**
 * The dim over the monitor showing the scratchpad, which hides it when
 * clicked. A dim, not a blur: one over the whole monitor redraws whatever
 * moves behind it.
 */
export function ScratchpadBackdrop({ areas }: { areas: WorkArea[] }) {
  const { toggleScratchpad } = useWindowActions();
  const areaId = useScratchpadArea();
  const area = areas.find((a) => a.id === areaId);
  const empty = useWindowSelector((s) => area !== undefined && scratchpadEmpty(s));
  const backdrop = useRef<HTMLButtonElement>(null);
  // The backdrop takes focus when there are no scratchpad windows to focus.
  useEffect(() => {
    if (empty) backdrop.current?.focus({ preventScroll: true });
  }, [empty, area?.id]);
  if (!area) return null;
  return (
    <button
      ref={backdrop}
      type="button"
      aria-label="Hide scratchpad"
      className="flex justify-center bg-black/55 pt-3 text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-white"
      style={{ ...rectStyle(area), zIndex: SCRATCHPAD_BACKDROP_Z }}
      onClick={() => toggleScratchpad(area.id)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        toggleScratchpad(area.id);
      }}
    >
      <span className="flex h-fit flex-col items-center gap-2">
        <span className="rounded-full bg-black/60 px-3 py-1 text-xs font-medium">
          Scratchpad
        </span>
        {empty && <span className="text-sm">Open an app to add a window here</span>}
      </span>
    </button>
  );
}

/**
 * What a fullscreen window on the primary monitor hides (the menu bar, the
 * Dock, the taskbar). Only this re-renders when a window goes fullscreen or
 * comes back.
 */
export function UnderFullscreen({ areas, children }: { areas: WorkArea[]; children: ReactNode }) {
  const hidden = useWindowSelector((s) => s.windows.some((w) =>
    isShown(w) && w.presentation === 'screen' && homeArea(areas, w)?.primary === true));
  return <div className={cn('contents', hidden && 'invisible')}>{children}</div>;
}

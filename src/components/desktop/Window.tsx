import { memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, CSSProperties, ReactNode } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { cn } from '@/lib/utils';
import { WINDOW_SURFACE } from '@/components/desktop/windowSurface';
import { windowTile, type AppComponentProps } from '@/lib/apps';
import { AppIcon } from '@/shared/AppIcon';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { TITLE_BAR_CONTROLS } from '@/shared/titleBarControls';
import { WindowFrameContext, WindowOwnHeaderContext, type WindowFrame } from '@/contexts/WindowFrameContext';
import { getDockTileRect } from '@/lib/dockTiles';
import { animateFlip, animateGenie, type DockEdge, type GenieRect, type GenieTarget } from '@/lib/genie';
import { effectsFor, resolveEffect, runWindowEffect, type EffectEvent, type WindowEffect } from '@/lib/effects';
import type { EffectImage } from '@/lib/effects/engine';
import { onEffectPreview } from '@/lib/effects/preview';
import { getScreenshotBridge } from '@/lib/screenshot';
import { forgetWindowSnapshot, keepWindowSnapshot, takeAdoptedSnapshot } from '@/lib/windowSnapshots';
import { WindowTitlebarContext } from '@/contexts/WindowTitlebarContext';
import { WindowAccentContext } from '@/contexts/WindowAccentContext';
import { WindowTitleContext } from '@/contexts/WindowTitleContext';
import { WindowIconContext } from '@/contexts/WindowIconContext';
import { WindowFocusContext } from '@/contexts/WindowFocusContext';
import { WindowAppContext, WindowIdContext } from '@/contexts/WindowAppContext';
import { WindowVisibleContext } from '@/contexts/WindowVisibleContext';
import {
  WindowChromeContext,
  type ChromePoint,
  type ResizeDir,
  type WindowChrome,
} from '@/contexts/WindowChromeContext';
import { isDarkThemeColor, normalizeThemeColor, themeColorAlpha, themeColorTokens } from '@/lib/themeColor';
import { useSuperHeld } from '@/lib/superKey';
import { beginWindowGesture, endWindowGesture, holdWindowPointer, releaseWindowPointer } from '@/lib/windowGestures';
import { registerWindowChrome, TEAR_AWAY_PX } from '@/lib/windowChromes';
import {
  createModel,
  grabModel,
  modelTopLeft,
  modelTransform,
  spreadModel,
  stepModel,
  ungrabModel,
  WOBBLY_ACTIVE,
  WOBBLY_FORCE,
  WOBBLY_INITIAL,
  type WobblyModel,
} from '@/lib/wobbly';
import { useAppContext } from '@/hooks/useAppContext';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useMonitors, useWorkAreas } from '@/contexts/MonitorsContext';
import { homeArea, MIN_HEIGHT, MIN_WIDTH, windowRect, type WindowState } from '@/hooks/useWindows';
import { useWorkspaceTransition } from '@/lib/workspaceTransition';
import { WINDOW_GESTURE_ATTR } from '@/shared/liquidGlass';
import type { ResizeEdges } from '@/lib/tiling';
import { setNativeFullscreen } from '@/lib/nativeDisplay';
import {
  areaFor,
  assistantPlace,
  areaNear,
  EVEN_SPLIT,
  hasNeighbor,
  screenEdges,
  snapRect,
  zoneRow,
  zoneSide,
  type Rect,
  type SnapSplit,
  type SnapZone,
  type WorkArea,
} from '@/lib/monitors';
import { guestElements, isGuestElement, isGuestFullscreen } from '@/platform/guest';
import { isTextEntry } from '@/shared/caret';
import { prefersReducedMotion } from '@/shared/reducedMotion';
import { useWindowZoom } from '@/lib/appZoom';
import { OverlayZoom } from '@/components/ui/overlayZoom';
import { ZoomHud } from '@/components/desktop/ZoomHud';
import { screenRect } from '@/lib/monitors';

/**
 * Dragging with the pointer within this many pixels of a monitor's top edge
 * arms the snap-to-maximize (drop to maximize, GNOME/Windows style).
 */
const SNAP_TOP_PX = 6;

/**
 * Dragging with the pointer within this many pixels of a monitor's left or
 * right edge arms a half-monitor tile (drop to snap the window to that
 * half, GNOME/Windows style). More generous than the top zone: you shove the
 * window into the side rather than clip a thin strip. Edges another monitor
 * continues past don't snap - the window is on its way over there.
 */
const SNAP_EDGE_PX = 24;

/**
 * Riding a left or right edge this close to a monitor's top or bottom (at
 * most a quarter of its height) snaps to that corner's quarter instead of
 * the half, as does the top edge's last SNAP_EDGE_PX at either end.
 */
const SNAP_CORNER_PX = 120;

/**
 * How long a window must stay covered before it's hidden: long enough for
 * the window over it to finish popping in (its open animation scales it up
 * from 95%) and for a burst of raises to settle.
 */
const COVERED_HIDE_MS = 1000;

/** The snap a drag would drop into: maximized (top) or a zone, and the monitor it's on. */
interface SnapTarget {
  zone: 'top' | SnapZone;
  area: WorkArea;
}

/** The monitor a pointer is on (or nearest), and the pointer clamped onto it. */
function pointerOn(areas: WorkArea[], px: number, py: number): { area: WorkArea; x: number; y: number } {
  const area = areaNear(areas, px, py);
  const { bounds: b } = area;
  return {
    area,
    x: Math.min(Math.max(px, b.x), b.x + b.width - 1),
    y: Math.min(Math.max(py, b.y), b.y + b.height - 1),
  };
}

/**
 * A tile dragged out of the layout floats at this share of its size, as on
 * Hyprland, so the tiles under it show where it can be dropped.
 */
const LIFTED_SCALE = 0.8489;

/** Marks a tile a mouse resize already painted where the layout now puts it, so it doesn't animate there again. */
const SKIP_FLIP_ATTR = 'data-skip-flip';

/** The edges of a tile a resize from `dir` has hold of. */
function edgesOf(dir: ResizeDir): ResizeEdges {
  return { left: dir.includes('w'), right: dir.includes('e'), top: dir.includes('n'), bottom: dir.includes('s') };
}

/** The snap zone under a pointer (workspace coordinates), if any. */
function snapTargetAt(areas: WorkArea[], px: number, py: number): SnapTarget | null {
  const { area, x, y } = pointerOn(areas, px, py);
  const side =
    x - area.x <= SNAP_EDGE_PX && !hasNeighbor(areas, area, 'left', y)
      ? 'left'
      : area.x + area.width - x <= SNAP_EDGE_PX && !hasNeighbor(areas, area, 'right', y)
        ? 'right'
        : null;
  // On the primary monitor the pointer can be above the work area, over
  // the menu bar (that's the top), or below it, over the taskbar.
  if (side) {
    const corner = Math.min(SNAP_CORNER_PX, area.height / 4);
    if (y - area.y <= corner) return { zone: `top-${side}`, area };
    if (area.y + area.height - y <= corner) return { zone: `bottom-${side}`, area };
    return { zone: side, area };
  }
  if (y - area.y <= SNAP_TOP_PX && !hasNeighbor(areas, area, 'top', x)) return { zone: 'top', area };
  return null;
}

/**
 * The sections of the windows snapped on a monitor's shown workspace
 * (data-snap-monitor), in the workspace element.
 */
function snappedSections(workspace: HTMLElement | null | undefined, areaId: string): HTMLElement[] {
  return [...(workspace?.querySelectorAll<HTMLElement>(`[data-snap-monitor="${CSS.escape(areaId)}"]`) ?? [])];
}

/** The borders the windows snapped on a monitor share, but for `self`'s (even, with none). */
function snapSplitOn(workspace: HTMLElement | null | undefined, areaId: string, self: string): SnapSplit {
  for (const el of snappedSections(workspace, areaId)) {
    if (el.dataset.windowId === self) continue;
    const [x, left, right] = (el.dataset.snapSplit ?? '').split(',').map(Number);
    if ([x, left, right].every(Number.isFinite)) return { x, left, right };
  }
  return EVEN_SPLIT;
}

/** The edges of a snapped window that border the rest of its monitor, which resize it and its neighbors. */
function innerEdges(zone: SnapZone): ResizeDir[] {
  const h = zoneSide(zone) === 'left' ? 'e' : 'w';
  const row = zoneRow(zone);
  if (!row) return [h];
  const v = row === 'top' ? 's' : 'n';
  return [h, v, `${v}${h}` as ResizeDir];
}

/**
 * A monitor's top edge with another monitor above it doesn't stop the
 * pointer, so its maximize zone arms only once the pointer rests just below
 * it this long. Passing straight through carries the window up there.
 */
const SHARED_TOP_DWELL_MS = 350;

/** The monitor whose shared top edge the pointer rides, if any. */
function sharedTopAt(areas: WorkArea[], px: number, py: number): WorkArea | null {
  const { area, x, y } = pointerOn(areas, px, py);
  if (y - area.y > SNAP_TOP_PX || !hasNeighbor(areas, area, 'top', x)) return null;
  return area;
}

/**
 * The highest a window's top edge may go with the pointer at a spot: the top
 * of the monitor it's on, or nearest. Never the monitor the drag began on,
 * which would yank the window back there while the pointer stays put.
 */
function topLimit(areas: WorkArea[], x: number, y: number): number {
  return areaNear(areas, x, y).y;
}

/**
 * The least a torn-away window's top sits above the pointer: half its title
 * bar, for a grab that began above the window (in the menu bar).
 */
const TEAR_AWAY_MIN_GRAB_Y = 18;

/** Gap between the snap preview and the edges of the area it previews. */
const SNAP_HINT_INSET = 6;

/**
 * The eight resize handles: edges + corners. They straddle the window's
 * edge, mostly outside it, so there's a grip of 10px without covering much
 * of the title bar or the app; corners are larger, being the usual grip.
 */
const RESIZE_HANDLES: { dir: ResizeDir; className: string }[] = [
  { dir: 'n', className: '-top-1.5 inset-x-3 h-2.5 cursor-ns-resize' },
  { dir: 's', className: '-bottom-1.5 inset-x-3 h-2.5 cursor-ns-resize' },
  { dir: 'w', className: '-left-1.5 inset-y-3 w-2.5 cursor-ew-resize' },
  { dir: 'e', className: '-right-1.5 inset-y-3 w-2.5 cursor-ew-resize' },
  { dir: 'nw', className: '-top-1.5 -left-1.5 size-4.5 cursor-nwse-resize' },
  { dir: 'ne', className: '-top-1.5 -right-1.5 size-4.5 cursor-nesw-resize' },
  { dir: 'sw', className: '-bottom-1.5 -left-1.5 size-4.5 cursor-nesw-resize' },
  { dir: 'se', className: '-bottom-1.5 -right-1.5 size-4.5 cursor-nwse-resize' },
];

/**
 * A frameless window's handles: an 8px band wholly outside it. The window is
 * all app (a native app drawing its own title bar), whose edges are its own;
 * but Din tells native apps they're tiled, and tiled toolkits (Chromium,
 * GTK) leave themselves no resize border, so without these there's none.
 */
/** A window effect as it played: what, and with which random layout. */
interface PlayedEffect {
  effect: WindowEffect | 'none';
  seed: number;
}

/**
 * What a window closing or minimizing paints at, over its stack position. The window
 * under it is raised (and focused) the moment it starts leaving, which is
 * right for focus and input but would cover the animation; leaving windows
 * paint above every live one (which `raise` keeps under 5000) until they're
 * gone, without their place in the stack changing. Adding its stack position keeps
 * several leaving at once in their order.
 */
const DEPARTING_Z = 1_000_000;
/**
 * Where the Assistant's windows, out of sight, are painted: over every
 * other window. The compositor drives a page's frames only while it draws
 * it, so one covered by a window (or wholly transparent, or off the screen)
 * runs at a frame a second, and what it's doing stalls.
 */
const ASSISTANT_Z = 2 * DEPARTING_Z;

/**
 * The menu bar's height (its h-9). A window maximized on the monitor the bar
 * is on paints a strip of its title bar's color this tall above itself,
 * behind the transparent bar, so the bar takes the window's color by being
 * part of the window: every animation of the window - maximizing, restoring,
 * minimizing, closing - takes the strip with it, and of several maximized
 * windows the stack order decides whose shows.
 */
const BAR_STRIP_PX = 36;

/**
 * A snapshot of a window with its bar strip on top: the snapshot's top row
 * (the title bar's color, above its icon and title) stretched up `strip`
 * px, for the effects, which play a bitmap rather than the window. The
 * snapshot as is without a strip.
 */
function withStrip(image: HTMLImageElement | ImageBitmap, strip: number, width: number): EffectImage {
  const imageW = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
  const imageH = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
  if (!strip || !width || !imageW) return image;
  const scale = imageW / width;
  const stripPx = Math.round(strip * scale);
  const canvas = document.createElement('canvas');
  canvas.width = imageW;
  canvas.height = imageH + stripPx;
  const ctx = canvas.getContext('2d');
  if (!ctx) return image;
  ctx.drawImage(image, 0, 0, imageW, 1, 0, 0, imageW, stripPx);
  ctx.drawImage(image, 0, stripPx);
  return canvas;
}

/** How tall a window's bar strip is now: 0 when it isn't shown. */
function stripHeightOf(strip: HTMLElement | null): number {
  return strip?.offsetHeight ?? 0;
}

/** A window's rect with its bar strip, `strip` px tall, added above it. */
function withStripRect(rect: GenieRect, strip: number): GenieRect {
  return strip ? { ...rect, y: rect.y - strip, height: rect.height + strip } : rect;
}

function newSeed(): number {
  return Math.floor(Math.random() * 0xffffffff);
}

/** An element's layout rect in its offset parent's (the workspace's) coordinates. */
function offsetRect(el: HTMLElement): GenieRect {
  return { x: el.offsetLeft, y: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
}

/**
 * The app's dock tile, translated into workspace coordinates. An app always
 * has a tile while it has windows; the fallback, the middle of the
 * taskbar's edge, covers a transient gap (e.g. the Dock re-mounting).
 */
function dockTarget(workspace: HTMLElement | null, dockId: string, edge: DockEdge): GenieTarget {
  const ws = workspace?.getBoundingClientRect();
  const wsLeft = ws?.left ?? 0;
  const wsTop = ws?.top ?? 0;
  const tile = getDockTileRect(dockId, edge);
  if (tile) return { x: tile.x - wsLeft, y: tile.y - wsTop, width: tile.width, height: tile.height, edge };
  const w = ws?.width ?? screenRect().width;
  const h = ws?.height ?? screenRect().height;
  const size = 80;
  switch (edge) {
    case 'top':
      return { x: w / 2 - size / 2, y: -size, width: size, height: size, edge };
    case 'left':
      return { x: -size, y: h / 2 - size / 2, width: size, height: size, edge };
    case 'right':
      return { x: w, y: h / 2 - size / 2, width: size, height: size, edge };
    default:
      return { x: w / 2 - size / 2, y: h, width: size, height: size, edge };
  }
}

function hasCaptureBridge(): boolean {
  return !!getScreenshotBridge()?.captureRegion;
}

/** A window's snapshot: the image (its `src` the capture's data URL) and, decoded, its bitmap, which its taker closes. */
interface Capture {
  image: HTMLImageElement;
  bitmap: ImageBitmap | null;
}

/**
 * Snapshot the element as it's on screen now, decoded. Null without the
 * shell's capture bridge (a plain browser). Decoded off the main thread into
 * a bitmap, which the effect uploads as it is: from the <img>, WebGL decoded
 * the JPEG again on the main thread (3 ms a time, twice) before the first
 * frame. The <img> is decoded only if the bitmap can't be made.
 */
function captureSection(el: HTMLElement): Promise<Capture> | null {
  const bridge = getScreenshotBridge();
  const captureRegion = bridge?.captureRegion?.bind(bridge);
  if (!captureRegion) return null;
  const r = el.getBoundingClientRect();
  return captureRegion({ x: r.left, y: r.top, width: r.width, height: r.height }).then(async (shot) => {
    const image = new Image();
    image.src = shot.dataUrl;
    // From the data URL's bytes, not fetch(): the desktop's CSP has no data: in connect-src.
    const bitmap = await Promise.resolve()
      .then(() => {
        const comma = shot.dataUrl.indexOf(',');
        const type = shot.dataUrl.slice(5, shot.dataUrl.indexOf(';'));
        return createImageBitmap(new Blob([Uint8Array.fromBase64(shot.dataUrl.slice(comma + 1))], { type }));
      })
      .catch(() => null);
    if (!bitmap) await image.decode();
    return { image, bitmap };
  });
}

const FRAMELESS_RESIZE_HANDLES: { dir: ResizeDir; className: string }[] = [
  { dir: 'n', className: '-top-2 inset-x-0 h-2 cursor-ns-resize' },
  { dir: 's', className: '-bottom-2 inset-x-0 h-2 cursor-ns-resize' },
  { dir: 'w', className: '-left-2 inset-y-0 w-2 cursor-ew-resize' },
  { dir: 'e', className: '-right-2 inset-y-0 w-2 cursor-ew-resize' },
  { dir: 'nw', className: '-top-2 -left-2 size-3 cursor-nwse-resize' },
  { dir: 'ne', className: '-top-2 -right-2 size-3 cursor-nesw-resize' },
  { dir: 'sw', className: '-bottom-2 -left-2 size-3 cursor-nesw-resize' },
  { dir: 'se', className: '-bottom-2 -right-2 size-3 cursor-nwse-resize' },
];

/**
 * Memo boundary between window chrome and app content.
 *
 * Drag/resize gestures bypass React entirely (see Window below), but geometry
 * commits, focus changes, and open/close still rebuild the `windows` array.
 * Both props here are stable per window instance, so memo() stops those
 * re-renders from cascading into app subtrees (which can be large, e.g. the
 * Files entry list).
 */
const WindowContent = memo(function WindowContent({
  component: AppComponent,
  windowId,
  params,
}: {
  component: ComponentType<AppComponentProps>;
  windowId: string;
  params: AppComponentProps['params'];
}) {
  return <AppComponent windowId={windowId} params={params} />;
});

/**
 * Live state of the wobbly spring simulation for one window. Exists only
 * while the window is grabbed or still jiggling after release; `null` means
 * the window is rigid.
 */
interface WobblyDrag {
  model: WobblyModel;
  /** requestAnimationFrame handle of the simulation loop. */
  raf: number;
  /** Timestamp of the previous simulation frame. */
  lastTime: number;
  /** Compiz-style wobbly state bits (WOBBLY_*); 0 once fully settled. */
  flags: number;
  /** Whether the pointer currently holds the model's anchor point. */
  grabbed: boolean;
  /** Anchor position at grab time; the pointer drags it from here. */
  anchorOrigin: { x: number; y: number };
  /** The window's committed layout rect that the CSS transform is relative to. */
  layout: { x: number; y: number; width: number; height: number };
}

/**
 * A single draggable, resizable, focusable application window on the desktop.
 *
 * Drag/resize performance: pointer moves NEVER go through React state. During
 * a drag the window follows the cursor via a `transform: translate3d()`
 * written straight onto the DOM node (compositor-only, no layout, no
 * re-render); during a resize, geometry styles are written directly. The new
 * geometry is committed to the window manager exactly once, on pointer-up.
 * Routing every pointermove through setState re-rendered the whole desktop
 * (all windows + taskbar) per mouse event, which felt sluggish - especially
 * under software rendering.
 *
 * Edge snapping: dragging the title bar to the workspace's top edge shows a
 * "drop to maximize" preview and maximizes on release (restore geometry is
 * the pre-drag spot). Dragging a maximized window's title bar tears it away:
 * past a small threshold it un-maximizes under the cursor and the gesture
 * continues as a normal drag.
 *
 * Wobbly windows: when enabled (Settings → Effects) and the user doesn't
 * prefer reduced motion, title-bar drags run the Compiz wobbly spring model
 * (see src/lib/wobbly.ts). The pointer drives the lattice anchor, a rAF loop
 * integrates the springs, and the deformation is painted as a CSS matrix3d()
 * homography - still compositor-only, no React involvement. The window
 * manager position is committed on pointer-up as usual, then again with the
 * model's resting position once the jelly settles (Compiz moves the window to
 * the model's top-left bound when the wobble ends).
 *
 * Covered windows: a window wholly behind another one (a maximized window
 * over everything else) is hidden like a minimized one, so its pages stop
 * painting and running their animation loops where nobody can see them.
 */
export const Window = memo(function Window({
  window: win,
  stackZ,
  isTop,
  covered,
  onBar,
}: {
  window: WindowState;
  stackZ: number;
  isTop: boolean;
  /** Whether a window above this one, at rest, covers all of it. */
  covered: boolean;
  /** Whether this window paints the menu bar's strip while maximized (paintsBarStrip). */
  onBar: boolean;
}) {
  // Actions only (stable identity): the window's own state comes in as
  // props from its slot in WindowStack, which follows just this window in
  // the store, so this re-renders solely when its own `window` object,
  // `isTop`, `covered` or `onBar` changes.
  const { close, destroy, minimize, focus, move, resize, maximize, unmaximize, tile, setSnapSplit, toggleMaximize, setTitle, setIcon, setAccent, liftTile, dropTile, tileDropRect, tileResizeRects, resizeTile } =
    useWindowActions();
  const { config } = useAppContext();
  // The Dock always sits along the bottom; the taskbar along any edge.
  const dockEdge: DockEdge = config.desktopLayout === 'taskbar' ? config.taskbarPosition : 'bottom';
  // Whether minimized windows have a Dock tile or taskbar button to go to.
  const hasDock = config.desktopLayout !== 'menu-bar';
  // Whether closing plays an effect on a snapshot rather than the CSS pop,
  // decided here so the close classes and the close effect agree.
  const closeWithEngine =
    hasCaptureBridge() &&
    (config.closeEffect === 'random' || effectsFor('close').some((e) => e.id === config.closeEffect));
  // A closing window keeps painting over the one raised in its place while
  // its exit plays (DEPARTING_Z).
  const renderedZ = win.closing ? DEPARTING_Z + stackZ : stackZ;
  const { getApp } = useInstalledApps();
  const app = getApp(win.appId);
  // The app's own zoom (Ctrl+Shift+= / Ctrl+Shift+-): the content's, and
  // the menus and dialogs it opens on the desktop's layer.
  const zoom = useWindowZoom(win.id, app);
  /** The Dock tile it minimizes into. */
  const dockId = windowTile(win, getApp);
  const xid = win.params?.xid;
  useEffect(() => {
    if (!win.presentation || typeof xid !== 'number') return;
    setNativeFullscreen(xid, true);
    return () => setNativeFullscreen(xid, false);
  }, [xid, win.presentation]);
  const areas = useWorkAreas();
  const monitors = useMonitors();
  // Where the Assistant's windows are drawn, out of the user's sight, if
  // din-shell's window has a place for them.
  const assistantArea = win.assistant ? assistantPlace(monitors, areas) : null;
  // Its monitor is going to or from its workspace: it shows the whole way
  // (src/lib/workspaceTransition.ts), whichever of the two the monitor has.
  const transition = useWorkspaceTransition();
  const inTransition =
    transition !== null && !win.pinned &&
    (win.workspace === transition.from || win.workspace === transition.to) &&
    homeArea(areas, win)?.id === transition.areaId;
  const away = win.away && !inTransition;
  // A covered window hides once it has stayed covered a moment, and shows
  // again in the same render that it stops being covered.
  const [coverSettled, setCoverSettled] = useState(false);
  useEffect(() => {
    if (!covered) return;
    const timer = setTimeout(() => setCoverSettled(true), COVERED_HIDE_MS);
    return () => {
      clearTimeout(timer);
      setCoverSettled(false);
    };
  }, [covered]);
  // For gesture handlers, which shouldn't re-bind whenever monitors change.
  const areasRef = useRef(areas);
  useLayoutEffect(() => {
    areasRef.current = areas;
  });
  const sectionRef = useRef<HTMLElement>(null);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const attachSection = useCallback((el: HTMLElement | null) => {
    sectionRef.current = el;
    setPortalHost(el?.parentElement ?? null);
  }, []);
  // The strip of the window's title bar color behind the menu bar
  // (BAR_STRIP_PX), shown while it's maximized on the bar's monitor, but not
  // under a window snapped over it, whose look the bar's text follows
  // (paintsBarStrip, which keeps it through minimizing and restoring).
  const stripRef = useRef<HTMLDivElement>(null);
  const onBarRef = useRef(onBar);
  useLayoutEffect(() => {
    onBarRef.current = onBar;
  });
  // A page in full screen is on top of everything, whatever the windows say
  // (its window was moved under another, off a monitor that went away).
  // Hidden, it would leave Blink holding the desktop inert behind it.
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => {
      const el = sectionRef.current;
      setFullscreen(
        !!el && (!!el.querySelector(':fullscreen') || guestElements().some((g) => el.contains(g) && isGuestFullscreen(g))),
      );
    };
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  const hiddenBehind = covered && coverSettled && !fullscreen;
  // Drag state: pointer origin, window origin, and the latest position (so
  // pointer-up/cancel can commit without needing event coordinates). The
  // workspace origin is cached at grab time (it can't change mid-drag) so
  // pointer moves never force a layout read.
  const dragState = useRef<{
    px: number;
    py: number;
    wx: number;
    wy: number;
    x: number;
    y: number;
    /** Workspace origin in viewport coordinates, cached at grab. */
    wsLeft: number;
    wsTop: number;
    /** Armed tear-away from maximized/tiled: the size to restore to, or null. */
    tearAway: { width: number; height: number } | null;
    /** Which snap zone the pointer currently rides, and on which monitor. */
    snap: SnapTarget | null;
    /** The shared top edge the pointer is resting under, and whether it's armed yet. */
    dwell?: { areaId: string; timer: number; armed: boolean };
    /**
     * A drag begun on a tile, which hasn't left it yet: the tile, which it
     * lifts out of once the pointer has gone TEAR_AWAY_PX.
     */
    lift?: Rect;
    /**
     * Dragging a tile lifted out of the layout: the pointer, in workspace
     * coordinates, and which rect is outlined as where it would land.
     */
    tile?: { key: string; px: number; py: number };
  } | null>(null);
  const resizeState = useRef<{
    dir: ResizeDir;
    px: number;
    py: number;
    x: number;
    y: number;
    width: number;
    height: number;
    /** The highest the top edge may go (its monitor's work area top). */
    minTop: number;
    cur: { x: number; y: number; width: number; height: number };
    /**
     * Resizing a snapped window: the borders it shares with the windows
     * snapped beside it, as they were and as they are now.
     */
    snap?: { area: WorkArea; zone: SnapZone; from: SnapSplit; split: SnapSplit };
    /**
     * Resizing a tile: the edges held, how far they've been dragged, and
     * the sections of the tiles the layout has moved so far.
     */
    tile?: { edges: ResizeEdges; dx: number; dy: number; sections: Map<string, HTMLElement> };
  } | null>(null);
  const wobblyRef = useRef<WobblyDrag | null>(null);
  // Cancel handle of whichever window-body animation (genie minimize/restore
  // or FLIP maximize/tile) currently owns the transform; the two are
  // mutually exclusive, so one handle covers both.
  const animCancel = useRef<(() => void) | null>(null);
  // The rect the window was last committed at, in workspace coordinates -
  // the "first" frame of the FLIP maximize/restore animation. Kept fresh by
  // a per-commit layout effect below; the snap-drop path overwrites it with
  // the drop position, where the window visually sat (drags don't commit
  // geometry until release).
  const paintedRect = useRef<GenieRect | null>(null);
  // The window's own bitmap, captured on minimize and replayed (reversed) on
  // restore: a minimized window is off-screen, so it can't be re-captured for
  // the restore warp. `null` until the first minimize, or whenever no shell
  // capture bridge is available (a plain browser), in which case the genie
  // falls back to warping the live element; let go of once the restore has
  // it, as the next minimize captures the window anew.
  const snapshotRef = useRef<HTMLImageElement | null>(null);
  // The same snapshot as a bitmap, made while the window minimizes, which
  // restore's effect plays from: an image's decoded pixels can be thrown
  // away while it's off the screen, and decoding a whole window again held
  // up restore's first frame. Closed with the snapshot.
  const bitmapRef = useRef<ImageBitmap | null>(null);
  const dropSnapshot = useCallback(() => {
    snapshotRef.current = null;
    bitmapRef.current?.close();
    bitmapRef.current = null;
  }, []);
  useEffect(() => dropSnapshot, [dropSnapshot]);
  // The effect the window last minimized with, which restore plays back.
  const minimizedWith = useRef<PlayedEffect | null>(null);

  // Custom title-bar content published by the hosted app (e.g. the browser's
  // tab strip), rendered inline with the window controls. `null` shows the
  // default icon + name. The setter is stable so apps can publish from an
  // effect without re-subscribing.
  const [titlebar, setTitlebar] = useState<ReactNode>(null);
  // The app draws the whole title bar itself, from WindowHeader's pieces.
  const [ownHeader, setOwnHeader] = useState(false);

  // Chrome accent color published by the hosted app (e.g. the loaded page's
  // theme-color), tinting the title bar Safari-style. The raw value comes
  // from an untrusted page, so it's strictly normalized before it's stored
  // in the window manager, where the menu bar also reads it.
  // An accent with alpha (a Din app's own, as the Terminal's; the desktop's
  // web views pass theirs opaque) asks for the window to be frosted glass of
  // that color (accentAlpha), solid where windows are.
  const [accentAlpha, setAccentAlpha] = useState(1);
  const publishAccent = useCallback(
    (color: string | null) => {
      setAccent(win.id, normalizeThemeColor(color));
      setAccentAlpha(themeColorAlpha(color));
    },
    [setAccent, win.id],
  );

  // What the hosted app says the window is showing; kept in the window
  // manager, where the Dock and the switcher read it.
  const publishTitle = useCallback((title: string | null) => setTitle(win.id, title), [setTitle, win.id]);
  const title = win.title ?? app?.name ?? win.appId;
  const publishIcon = useCallback((icon: string | null) => setIcon(win.id, icon), [setIcon, win.id]);

  // The rect the drag would snap into (if any): drives the "drop to
  // maximize"/"drop to tile" preview overlay. Only changes when a zone
  // boundary is crossed, so pointer moves still avoid React state churn.
  const [snapHint, setSnapHint] = useState<Rect | null>(null);

  // Holding Super covers the whole window with a grab layer, so it can be
  // dragged from anywhere (web content and native apps included). The layer
  // stays up until a drag it started ends, even if Super is let go first,
  // since it holds that drag's pointer capture.
  const superHeld = useSuperHeld();
  const [superDragging, setSuperDragging] = useState(false);

  // The element in this window that last held focus. Coming back on top -
  // Alt+Tab, a dock click, restoring from minimized - gives it focus again,
  // the way native windows get keyboard focus back when raised, so typing
  // and arrow keys pick up where they left off. A focused <webview> guest
  // registers through the guestInput service's focusin.
  const lastFocused = useRef<HTMLElement | null>(null);
  // Raised by a press in a page: the press gives the page the keyboard
  // itself, and focusing its <webview> again under the held button cancels
  // the drag it may be starting (a file dragged from Files would only go on
  // the second try).
  const raisedByGuestPress = useRef(false);
  useEffect(() => {
    if (!isTop) return;
    const pressed = raisedByGuestPress.current;
    raisedByGuestPress.current = false;
    if (pressed) return;
    const section = sectionRef.current;
    if (!section || section.contains(document.activeElement)) return;
    const el = lastFocused.current;
    if (el?.isConnected) el.focus({ preventScroll: true });
    if (section.contains(document.activeElement)) return;
    // What last had focus is gone (a closed tab's page), hidden (a tab
    // behind another) or was never set, so it can't take focus, and the
    // keyboard would stay in the window that was on top before: typing and
    // Ctrl+T in the browser just raised would go to the Assistant behind it.
    // Give it to the window's visible page instead, or failing that to no
    // other window's, where the desktop's hotkeys act on the window on top.
    const page = guestElements().find(
      (node) => section.contains(node) && node.checkVisibility({ visibilityProperty: true }),
    );
    page?.focus({ preventScroll: true });
    if (section.contains(document.activeElement)) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[data-window-id]')) active.blur();
  }, [isTop]);

  // A click into an <iframe> (the browser's plain-web fallback) goes to the
  // frame's document, so neither pointerdown nor focusin reaches the handlers
  // below. What this document does see is losing focus to the frame: `blur`
  // on the window, with the frame left as the active element (checked a task
  // later, since not every browser has updated activeElement during blur).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const active = document.activeElement;
        if (!(active instanceof HTMLIFrameElement) || !sectionRef.current?.contains(active)) return;
        lastFocused.current = active;
        focus(win.id);
      });
    };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      clearTimeout(timer);
    };
  }, [focus, win.id]);

  /**
   * Put the window into "cheap to move" mode for the duration of a gesture
   * (a drag, its wobble settling, a resize): a layer of its own, and, through
   * windowGestures' root attribute, liquid glass's light held still
   * (liquidGlass.ts). Its glass keeps its blur: that's window-glass, a layer
   * under the section, not the section itself.
   */
  const beginGesture = useCallback(() => {
    beginWindowGesture(win.id);
    const el = sectionRef.current;
    if (!el) return;
    el.style.willChange = 'transform';
  }, [win.id]);

  const endGesture = useCallback(() => {
    endWindowGesture(win.id);
    const el = sectionRef.current;
    if (!el) return;
    el.style.willChange = '';
  }, [win.id]);

  // A window closed mid-gesture never ends it.
  useEffect(() => () => endWindowGesture(win.id), [win.id]);

  /** Paint the current spring-model deformation onto the DOM node. */
  const renderWobble = useCallback(() => {
    const st = wobblyRef.current;
    const el = sectionRef.current;
    if (!st || !el) return;
    el.style.transformOrigin = '0 0';
    el.style.transform = modelTransform(
      st.model,
      st.layout.x,
      st.layout.y,
      st.layout.width,
      st.layout.height,
    );
  }, []);

  /**
   * Tear down the wobble. When the model settled naturally, `commit` moves
   * the window to the model's resting position (Compiz moves the window to
   * the model's top-left bound when the wobble ends); when interrupted (a
   * resize grab, maximize, minimize, close), the window snaps to its last
   * committed geometry.
   */
  const stopWobble = useCallback(
    (commit: boolean) => {
      const st = wobblyRef.current;
      if (!st) return;
      wobblyRef.current = null;
      cancelAnimationFrame(st.raf);
      const el = sectionRef.current;
      if (el) {
        el.style.transform = '';
        el.style.transformOrigin = '';
      }
      endGesture();
      if (commit) {
        const rest = modelTopLeft(st.model);
        const x = Math.round(rest.x);
        const area = areaFor(areasRef.current, { ...st.layout, x, y: rest.y });
        const y = Math.max(area.y, Math.round(rest.y));
        if (el) {
          el.style.left = `${x}px`;
          el.style.top = `${y}px`;
        }
        if (x !== st.layout.x || y !== st.layout.y) move(win.id, x, y);
      }
    },
    [endGesture, move, win.id],
  );

  /**
   * Simulation loop, one spring-model step per animation frame (Compiz
   * wobblyPreparePaintScreen). Runs while the window is grabbed and until
   * the model settles after release.
   */
  const wobbleFrame = useCallback(
    (now: number) => {
      const st = wobblyRef.current;
      if (!st) return;
      // Clamp so a background tab doesn't integrate a huge burst at once.
      const dt = Math.min(now - st.lastTime, 100);
      st.lastTime = now;
      if (st.flags & WOBBLY_ACTIVE) {
        st.flags = stepModel(st.model, dt);
        // Mirror Compiz: a force-only state must keep the model running.
        if (st.flags === WOBBLY_FORCE) st.flags |= WOBBLY_INITIAL;
        renderWobble();
      }
      if (!st.grabbed && !(st.flags & WOBBLY_ACTIVE)) {
        stopWobble(true);
        return;
      }
      st.raf = requestAnimationFrame(wobbleFrame);
    },
    [renderWobble, stopWobble],
  );

  // The wobble loop must not outlive the window (e.g. closed mid-jiggle).
  useEffect(() => {
    return () => {
      const st = wobblyRef.current;
      if (st) cancelAnimationFrame(st.raf);
      wobblyRef.current = null;
    };
  }, []);

  // Minimize/restore effects: when the minimized flag flips, play the chosen
  // effect (by default the genie, Compiz's "magic lamp": see
  // src/lib/genie.ts) into / out of the app's dock tile instead of blinking.
  // The window stays mounted either way. Watching the flag here (rather than
  // wrapping the minimize/focus actions) covers every trigger: title-bar
  // button, dock tile clicks and scrolls.
  //
  // Inside the Electron shell the effect runs on a *bitmap snapshot* of the
  // window, not the live element: the section wraps a <webview>/WebGL guest
  // surface, and a projective transform can't composite a guest cheaply - it
  // re-rasterizes the whole surface every frame, which is what made the genie
  // crawl on full-screen windows. A bitmap can also go through a real mesh:
  // src/lib/effects draws it in WebGL, and without WebGL a raster <img> warps
  // with the genie's four-corner CSS transform. The minimize snapshot is
  // cached, with the effect and seed it played, so restore - whose window is
  // off-screen and can't be re-captured - can replay it reversed. Outside the
  // shell (a plain browser: no capture bridge) the genie falls back to
  // warping the live element, as before, whatever effect is chosen.
  //
  // Minimizing lifts the section (while it's still showing) and the effect
  // over the windows raised in its place (DEPARTING_Z); the section goes back
  // to its committed z once the effect is done or cancelled.
  const renderedZRef = useRef(renderedZ);
  useLayoutEffect(() => {
    renderedZRef.current = renderedZ;
  });
  const prevMinimized = useRef(win.minimized);
  // A minimize still waiting for its capture, before its effect has begun.
  const capturing = useRef(false);
  // A window that comes back minimized from the last run (the saved session)
  // has the snapshot it minimized with then, kept on the disk
  // (src/lib/windowSnapshots.ts), to restore from the first time.
  useEffect(() => {
    if (!win.minimized) return;
    void takeAdoptedSnapshot(win.id).then((kept) => {
      if (!kept) return;
      if (sectionRef.current?.isConnected && prevMinimized.current && !snapshotRef.current) {
        snapshotRef.current = kept.image;
        bitmapRef.current = kept.bitmap;
      } else {
        kept.bitmap.close();
      }
    });
    // Once, as the window opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [win.id]);
  useLayoutEffect(() => {
    if (prevMinimized.current === win.minimized) return;
    prevMinimized.current = win.minimized;
    // Restored: what was kept for the next run is no longer wanted.
    if (!win.minimized) forgetWindowSnapshot(win.id);
    const el = sectionRef.current;
    if (!el) return;

    const interruptedCapture = capturing.current;
    capturing.current = false;
    animCancel.current?.();
    animCancel.current = null;
    const settleZ = () => {
      el.style.zIndex = String(renderedZRef.current);
    };
    settleZ();

    // Restored before its minimize got past capturing it (a Dock tile
    // clicked twice quickly): the window never left the screen, so there is
    // nothing to bring back, and the live page needn't be warped to do it.
    if (!win.minimized && interruptedCapture) {
      el.style.visibility = '';
      el.style.pointerEvents = '';
      return;
    }

    if (prefersReducedMotion()) return;

    const minimizing = win.minimized;
    // Random draws an effect at minimize; restore plays that one back.
    let played = minimizedWith.current;
    if (minimizing || !played) {
      const resolved = resolveEffect(config.minimizeEffect, 'minimize');
      played = { effect: resolved === 'pop' ? 'none' : resolved, seed: newSeed() };
      minimizedWith.current = played;
    }
    const { effect, seed } = played;
    if (effect === 'none') return;

    // A dock-initiated minimize can catch a still-jiggling window; the
    // effect owns the transform from here.
    stopWobble(false);

    // With the menu bar alone there's no Dock tile for it to go into: it
    // fades and shrinks away where it is, and comes back as a new window
    // opens, the same fade and zoom.
    if (!hasDock) {
      if (minimizing) {
        el.style.visibility = 'visible';
        el.style.zIndex = String(DEPARTING_Z + stackZ);
      }
      el.style.pointerEvents = 'none';
      const shown = { opacity: 1, scale: '1' };
      const gone = { opacity: 0, scale: '0.95' };
      const fade = el.animate(minimizing ? [shown, gone] : [gone, shown], {
        duration: 200,
        easing: minimizing ? 'ease-in' : 'ease-out',
      });
      const finish = () => {
        el.style.pointerEvents = '';
        // Hand visibility back to the React-committed value.
        el.style.visibility = minimizing ? 'hidden' : '';
        settleZ();
      };
      const cancel = () => {
        fade.cancel();
        finish();
      };
      animCancel.current = cancel;
      fade.onfinish = () => {
        if (animCancel.current === cancel) animCancel.current = null;
        finish();
      };
      return;
    }

    // The rendered rect in workspace coordinates. Offsets rather than the
    // stored geometry, so maximized/tiled windows - whose layout is
    // CSS-percentage-driven - measure correctly; visibility:hidden keeps
    // layout intact, so a just-minimized window still measures.
    const winRect = offsetRect(el);
    if (winRect.width === 0 || winRect.height === 0) return;

    const parent = el.parentElement;
    const target = dockTarget(parent, dockId, dockEdge);
    const effectZ = minimizing ? DEPARTING_Z + stackZ : stackZ;

    // Warp the live element directly (the pre-snapshot behaviour). Used
    // outside the shell and as a fallback when a capture fails.
    const runLiveGenie = () => {
      beginGesture();
      el.style.pointerEvents = 'none';
      if (minimizing) {
        el.style.visibility = 'visible';
        el.style.zIndex = String(effectZ);
      }
      const cancel = animateGenie(el, winRect, target, minimizing ? 'minimize' : 'restore', () => {
        animCancel.current = null;
        el.style.transform = '';
        el.style.transformOrigin = '';
        el.style.opacity = '';
        el.style.pointerEvents = '';
        // Hand visibility back to the React-committed value (hidden while
        // minimized; the property is absent otherwise).
        el.style.visibility = minimizing ? 'hidden' : '';
        settleZ();
        endGesture();
      });
      animCancel.current = () => {
        cancel();
        settleZ();
      };
    };

    // Play the effect on the decoded snapshot - in WebGL, or failing that
    // the genie as an overlay <img> - hiding the live section for the whole
    // timeline. `showSection` hands the section's styles back to React; it's
    // shared by onDone and cancel (which onDone never covers).
    const playSnapshot = (snapshot: HTMLImageElement, bitmap: ImageBitmap | null = null) => {
      if (!parent) return runLiveGenie();
      const showSection = () => {
        el.style.pointerEvents = '';
        el.style.visibility = minimizing ? 'hidden' : '';
        settleZ();
      };

      const strip = stripHeightOf(stripRef.current);
      const effectCancel = runWindowEffect(
        parent,
        withStrip(bitmap ?? snapshot, strip, winRect.width),
        effect,
        withStripRect(winRect, strip),
        target,
        minimizing ? 'out' : 'in',
        effectZ,
        seed,
        () => {
          animCancel.current = null;
          showSection();
        },
      );
      if (effectCancel) {
        el.style.visibility = 'hidden';
        el.style.pointerEvents = 'none';
        animCancel.current = () => {
          effectCancel();
          showSection();
        };
        return;
      }

      const img = document.createElement('img');
      img.src = snapshot.src;
      img.draggable = false;
      img.decoding = 'sync';
      img.style.position = 'absolute';
      img.style.left = `${winRect.x}px`;
      img.style.top = `${winRect.y}px`;
      img.style.width = `${winRect.width}px`;
      img.style.height = `${winRect.height}px`;
      img.style.transformOrigin = '0 0';
      img.style.pointerEvents = 'none';
      img.style.willChange = 'transform';
      img.style.zIndex = String(effectZ);
      img.dataset.windowEffect = '';
      parent.appendChild(img);

      el.style.visibility = 'hidden';
      el.style.pointerEvents = 'none';

      const finish = () => {
        img.remove();
        showSection();
      };
      const cancel = animateGenie(img, winRect, target, minimizing ? 'minimize' : 'restore', () => {
        animCancel.current = null;
        finish();
      });
      animCancel.current = () => {
        cancel();
        finish();
      };
    };

    const capture = captureSection(el);

    if (minimizing && capture) {
      // Snapshot the window at rest, then play the bitmap. Keep the live
      // section visible for the capture (React just committed it hidden);
      // the overlay takes over the instant the capture resolves. Lifted over
      // the window raised in its place, so the capture is of this one alone.
      el.style.visibility = 'visible';
      el.style.pointerEvents = 'none';
      el.style.zIndex = String(effectZ);
      let cancelled = false;
      capturing.current = true;
      animCancel.current = () => {
        cancelled = true;
        el.style.pointerEvents = '';
        el.style.visibility = 'hidden';
        settleZ();
      };
      capture
        .then(({ image, bitmap }) => {
          if (cancelled) {
            bitmap?.close();
            return;
          }
          capturing.current = false;
          dropSnapshot();
          snapshotRef.current = image;
          bitmapRef.current = bitmap;
          playSnapshot(image, bitmap);
          // Kept for the next run too, should Din stop before it's restored;
          // once the effect is over, so as not to hold it up.
          window.setTimeout(() => {
            if (snapshotRef.current === image) keepWindowSnapshot(win.id, image.src);
          }, 1000);
        })
        .catch(() => {
          if (cancelled) return;
          capturing.current = false;
          runLiveGenie();
        });
      return;
    }

    // Restore replays the cached minimize bitmap reversed; the gone first
    // frame is painted synchronously (runWindowEffect's contract), so the
    // full-size window never flashes before the effect brings it back.
    if (!minimizing && hasCaptureBridge() && snapshotRef.current) {
      // The effect has the snapshot on the GPU (or its <img> fallback its
      // own copy) once it starts.
      playSnapshot(snapshotRef.current, bitmapRef.current);
      dropSnapshot();
      return;
    }

    // No snapshot to restore from (its capture failed, or it came back
    // minimized from the last run without one): warping the live window
    // lags for a web page and is a stiff four-cornered warp for a native
    // app, so it comes back as a new window opens instead, a quick fade and
    // zoom, which the compositor plays alone.
    if (!minimizing && hasCaptureBridge()) {
      const pop = el.animate([{ opacity: 0, scale: '0.95' }, { opacity: 1, scale: '1' }], {
        duration: 200,
        easing: 'ease-out',
      });
      const cancel = () => pop.cancel();
      animCancel.current = cancel;
      pop.onfinish = () => {
        if (animCancel.current === cancel) animCancel.current = null;
      };
      return;
    }

    runLiveGenie();
    // config.minimizeEffect, dockEdge and hasDock are read when the flag flips, and
    // a change to them alone returns at the guard above.
  }, [win.minimized, win.id, dockId, stackZ, config.minimizeEffect, dockEdge, hasDock, beginGesture, endGesture, stopWobble, dropSnapshot]);

  // Maximize/restore/tile transitions FLIP from the previous committed rect
  // to the new one: React swaps the geometry instantly (CSS percentages or
  // restored pixels), then this effect plays a compositor-only
  // translate+scale from the old rect down to identity, decelerating into
  // place. Skipped mid-gesture: a tear-away drag already moves the window
  // under the pointer, and animating against it would fight the cursor.
  // Tiled windows FLIP the same way whenever the layout moves their tile.
  const tiledKey = win.tiled ? `${win.tiled.x},${win.tiled.y},${win.tiled.width},${win.tiled.height}` : '';
  const prevMode = useRef({ maximized: win.maximized, snapped: win.snapped, tiledKey });
  useLayoutEffect(() => {
    const prev = prevMode.current;
    prevMode.current = { maximized: win.maximized, snapped: win.snapped, tiledKey };
    if (prev.maximized === win.maximized && prev.snapped === win.snapped && prev.tiledKey === tiledKey) return;
    const el = sectionRef.current;
    const from = paintedRect.current;
    if (!el || !from || win.minimized || win.away) return;
    if (dragState.current || resizeState.current) return;
    // A mouse resize of the layout already painted this tile where it is now.
    if (el.hasAttribute(SKIP_FLIP_ATTR)) return;
    if (prefersReducedMotion()) return;

    animCancel.current?.();
    animCancel.current = null;
    stopWobble(false);

    const to: GenieRect = {
      x: el.offsetLeft,
      y: el.offsetTop,
      width: el.offsetWidth,
      height: el.offsetHeight,
    };
    if (!to.width || !to.height || !from.width || !from.height) return;
    if (
      from.x === to.x &&
      from.y === to.y &&
      from.width === to.width &&
      from.height === to.height
    ) {
      return;
    }

    // Maximizing under the menu bar, or restoring from under it: the strip
    // the window paints behind the bar grows from nothing as it maximizes
    // (shrinks away as it restores), so the window's top edge travels all
    // the way to the top of the screen. It's inside the section, scaled with
    // it, so its height is divided by the scale to come out right.
    const maximizing = win.maximized;
    const strip = prev.maximized !== maximizing && onBarRef.current ? stripRef.current : null;
    const stripTo = strip ? BAR_STRIP_PX : 0;
    const clearStrip = () => {
      strip?.style.removeProperty('display');
      strip?.style.removeProperty('height');
    };
    if (strip) strip.style.display = 'block';

    beginGesture();
    const cancel = animateFlip(
      el,
      from,
      to,
      () => {
        animCancel.current = null;
        el.style.transform = '';
        el.style.transformOrigin = '';
        clearStrip();
        endGesture();
      },
      strip
        ? (r, p) => {
            const shown = stripTo * (maximizing ? p : 1 - p);
            strip.style.height = `${shown / (r.height / to.height)}px`;
          }
        : undefined,
    );
    animCancel.current = strip
      ? () => {
          cancel();
          clearStrip();
        }
      : cancel;
  }, [win.id, win.maximized, win.snapped, win.minimized, win.away, tiledKey, beginGesture, endGesture, stopWobble]);

  // A window going off to another workspace takes keyboard focus with it,
  // or typing would go on into a window nobody can see.
  useEffect(() => {
    if (!win.away) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && sectionRef.current?.contains(active)) active.blur();
  }, [win.away]);

  // Record the committed rect for the next FLIP. Declared after the FLIP
  // effect so it runs later in the same commit: the FLIP reads the previous
  // commit's rect before this overwrites it. Offsets ignore transforms, so
  // recording is safe mid-animation.
  useLayoutEffect(() => {
    const el = sectionRef.current;
    if (!el) return;
    paintedRect.current = {
      x: el.offsetLeft,
      y: el.offsetTop,
      width: el.offsetWidth,
      height: el.offsetHeight,
    };
  });

  // Neither animation loop may outlive the window (e.g. closed mid-flight).
  useEffect(() => () => animCancel.current?.(), []);

  // Close: close() only marks the window `closing`, and this effect sees it
  // out. With the CSS pop (the default), the exit animation (a reverse of
  // the open pop, via the animate-out classes below) plays on the live
  // element and its animationend calls destroy() for the real removal; a
  // safety-net timer makes sure a missed animationend can never leave an
  // inert ghost window behind. Any other effect plays on a snapshot, like
  // minimize, and destroys the window when it's done. Reduced motion, a
  // minimized (invisible) window, an uninstalled app rendering null and the
  // `none` effect have nothing to wait for. It runs once per close.
  const closeRun = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    if (!win.closing || closeRun.current) return;
    if (win.minimized) forgetWindowSnapshot(win.id);
    animCancel.current?.();
    animCancel.current = null;
    stopWobble(false);
    const el = sectionRef.current;
    const effect = resolveEffect(config.closeEffect, 'close');
    if (
      !el ||
      win.minimized ||
      effect === 'none' ||
      prefersReducedMotion()
    ) {
      destroy(win.id);
      return;
    }
    if (effect === 'pop' || !closeWithEngine) {
      const timer = window.setTimeout(() => destroy(win.id), 400);
      closeRun.current = () => window.clearTimeout(timer);
      return;
    }

    const parent = el.parentElement;
    const capture = captureSection(el);
    if (!parent || !capture) {
      destroy(win.id);
      return;
    }
    const winRect = offsetRect(el);
    let cancelled = false;
    const safety = window.setTimeout(() => destroy(win.id), effect.duration + 3000);
    // Only the timers: the effect's canvas sits in the workspace, outlives
    // the window it showed, and removes itself.
    closeRun.current = () => {
      cancelled = true;
      window.clearTimeout(safety);
    };
    capture
      .then(({ image, bitmap }) => {
        if (cancelled) {
          bitmap?.close();
          return;
        }
        const strip = stripHeightOf(stripRef.current);
        const played = runWindowEffect(
          parent,
          withStrip(bitmap ?? image, strip, winRect.width),
          effect,
          withStripRect(winRect, strip),
          null,
          'out',
          DEPARTING_Z + stackZ,
          newSeed(),
          () => destroy(win.id),
        );
        // On the GPU now, if it played.
        bitmap?.close();
        if (played) el.style.visibility = 'hidden';
        else destroy(win.id);
      })
      .catch(() => {
        if (!cancelled) destroy(win.id);
      });
  }, [win.closing, win.minimized, win.id, stackZ, config.closeEffect, closeWithEngine, destroy, stopWobble]);
  useEffect(() => () => closeRun.current?.(), []);

  // Settings' effect tiles: play an effect out and back in on this window,
  // through the same snapshot path as minimize (or, for the pop, the same
  // fade and zoom as the CSS), leaving the window as it was.
  useEffect(
    () =>
      onEffectPreview(win.id, (event: EffectEvent, choice: string) => {
        const el = sectionRef.current;
        const parent = el?.parentElement;
        if (!el || !parent || animCancel.current || win.minimized || win.closing) return;
        const effect = resolveEffect(choice, event);
        if (effect === 'none') return;
        if (effect === 'pop') {
          if (prefersReducedMotion()) return;
          const gone = { opacity: 0, scale: '0.95' };
          const pop = el.animate(
            [{ opacity: 1, scale: '1' }, { ...gone, offset: 0.25 }, { ...gone, offset: 0.7 }, { opacity: 1, scale: '1' }],
            { duration: 650, easing: 'ease-out' },
          );
          animCancel.current = () => pop.cancel();
          pop.onfinish = () => {
            animCancel.current = null;
          };
          return;
        }
        const capture = captureSection(el);
        if (!capture) return;
        stopWobble(false);
        const winRect = offsetRect(el);
        const target = event === 'minimize' ? dockTarget(parent, dockId, dockEdge) : null;
        const seed = newSeed();
        let cancelled = false;
        let current: (() => void) | null = null;
        // The snapshot's bitmap, played out and then back in, closed once it's back or called off.
        let bitmap: ImageBitmap | null = null;
        const show = () => {
          el.style.visibility = '';
          el.style.pointerEvents = '';
          bitmap?.close();
          bitmap = null;
        };
        const done = () => {
          animCancel.current = null;
          show();
        };
        el.style.pointerEvents = 'none';
        animCancel.current = () => {
          cancelled = true;
          current?.();
          show();
        };
        capture
          .then((shot) => {
            if (cancelled) {
              shot.bitmap?.close();
              return;
            }
            bitmap = shot.bitmap;
            const strip = stripHeightOf(stripRef.current);
            const snapshot = withStrip(shot.bitmap ?? shot.image, strip, winRect.width);
            const rect = withStripRect(winRect, strip);
            current = runWindowEffect(parent, snapshot, effect, rect, target, 'out', stackZ, seed, () => {
              // Gone for a beat, then back.
              const timer = window.setTimeout(() => {
                if (cancelled) return;
                current = runWindowEffect(parent, snapshot, effect, rect, target, 'in', stackZ, seed, done);
                if (!current) done();
              }, 300);
              current = () => window.clearTimeout(timer);
            });
            if (current) el.style.visibility = 'hidden';
            else done();
          })
          .catch(() => {
            if (!cancelled) done();
          });
      }),
    [win.id, win.minimized, win.closing, stackZ, dockId, dockEdge, stopWobble],
  );

  /**
   * Begin a title-bar drag with the pointer at `e`. The caller holds the
   * pointer and feeds its moves to onPointerMove and its release to endDrag.
   */
  const startDrag = useCallback(
    (e: ChromePoint) => {
      // The Assistant's windows are out of the user's reach.
      if (win.assistant) return;
      focus(win.id);
      const ws = sectionRef.current?.parentElement?.getBoundingClientRect();
      const wsLeft = ws?.left ?? 0;
      const wsTop = ws?.top ?? 0;
      if (win.tiled) {
        // Arm a lift: nothing moves yet. Once the pointer has gone
        // TEAR_AWAY_PX the window comes out of the layout, floating under
        // the pointer, and drops into the tile it's let go over (see
        // onPointerMove and endDrag).
        stopWobble(false);
        const from = windowRect(win, areasRef.current);
        dragState.current = {
          px: e.clientX,
          py: e.clientY,
          wx: from.x,
          wy: from.y,
          x: from.x,
          y: from.y,
          wsLeft,
          wsTop,
          tearAway: null,
          snap: null,
          lift: from,
        };
        return;
      }
      if (win.maximized || win.snapped) {
        // Arm a tear-away: nothing moves yet - once the pointer travels past
        // TEAR_AWAY_PX (see onPointerMove), the window un-maximizes/un-tiles
        // under the cursor and the gesture continues as a normal drag.
        const restore = win.restore ?? {
          x: win.x,
          y: win.y,
          width: win.width,
          height: win.height,
        };
        dragState.current = {
          px: e.clientX,
          py: e.clientY,
          wx: 0,
          wy: 0,
          x: 0,
          y: 0,
          wsLeft,
          wsTop,
          tearAway: { width: restore.width, height: restore.height },
          snap: null,
        };
        return;
      }
      dragState.current = {
        px: e.clientX,
        py: e.clientY,
        wx: win.x,
        wy: win.y,
        x: win.x,
        y: win.y,
        wsLeft,
        wsTop,
        tearAway: null,
        snap: null,
      };
      beginGesture();

      const wobblyEnabled =
        config.wobblyWindows &&
        !prefersReducedMotion();
      if (!wobblyEnabled) {
        // A rigid drag interrupts any leftover jiggle from a settings change.
        stopWobble(false);
        return;
      }

      // Grab the spring model at the pointer (Compiz wobblyWindowGrabNotify):
      // the nearest lattice point becomes the anchor the pointer drags. If
      // the window is re-grabbed mid-jiggle, the existing deformed model is
      // reused so the motion stays continuous.
      let st = wobblyRef.current;
      if (!st) {
        st = {
          model: createModel(win.x, win.y, win.width, win.height),
          raf: 0,
          lastTime: performance.now(),
          flags: 0,
          grabbed: false,
          anchorOrigin: { x: 0, y: 0 },
          layout: { x: win.x, y: win.y, width: win.width, height: win.height },
        };
        wobblyRef.current = st;
        st.raf = requestAnimationFrame(wobbleFrame);
      }
      // Pointer position in workspace coordinates, derived from the offset
      // within the window so it works regardless of the workspace's origin.
      const rect = sectionRef.current?.getBoundingClientRect();
      const anchor = grabModel(
        st.model,
        st.layout.x + (rect ? e.clientX - rect.left : win.width / 2),
        st.layout.y + (rect ? e.clientY - rect.top : 0),
      );
      st.grabbed = true;
      st.anchorOrigin = { x: anchor.x, y: anchor.y };
      st.flags |= WOBBLY_INITIAL;
    },
    [focus, win, beginGesture, config.wobblyWindows, stopWobble, wobbleFrame],
  );

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      // Ignore drags initiated on interactive title-bar controls: the window
      // controls (buttons) and any app-provided controls (e.g. tab strip
      // tabs, which are role="tab" divs). Capturing the pointer for a drag
      // here would swallow their click, so bail before setPointerCapture.
      // A right press opens the title bar's menu instead.
      if (e.button !== 0) return;
      const target = e.target as HTMLElement;
      if (target.closest(TITLE_BAR_CONTROLS)) return;
      // Presses in menus the title bar's content portals elsewhere (a tab's
      // context menu) bubble here through React, but aren't on the title bar.
      if (!(e.currentTarget as HTMLElement).contains(target)) return;
      startDrag(e);
      holdWindowPointer(e.currentTarget as HTMLElement, e.pointerId);
    },
    [startDrag],
  );

  const onPointerMove = useCallback(
    (e: ChromePoint) => {
      const s = dragState.current;
      const el = sectionRef.current;
      if (!s || !el) return;

      const areas = areasRef.current;
      const px = e.clientX - s.wsLeft;
      const py = e.clientY - s.wsTop;

      if (s.lift) {
        if (Math.hypot(e.clientX - s.px, e.clientY - s.py) < TEAR_AWAY_PX) return;
        // Out of the layout: smaller, so the tiles show under it, with the
        // pointer as far across it as it was across the tile.
        const from = s.lift;
        const width = Math.max(MIN_WIDTH, Math.floor(from.width * LIFTED_SCALE));
        const height = Math.max(MIN_HEIGHT, Math.floor(from.height * LIFTED_SCALE));
        const across = from.width > 0 ? Math.min(Math.max((s.px - s.wsLeft - from.x) / from.width, 0), 1) : 0.5;
        const down = from.height > 0 ? Math.min(Math.max((s.py - s.wsTop - from.y) / from.height, 0), 1) : 0;
        const x = Math.round(px - width * across);
        const y = Math.max(topLimit(areas, px, py), Math.round(py - height * down));
        s.lift = undefined;
        s.tile = { key: '', px, py };
        s.wx = x;
        s.wy = y;
        s.x = x;
        s.y = y;
        s.px = e.clientX;
        s.py = e.clientY;
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;
        beginGesture();
        liftTile(win.id, { x, y, width, height });
        return;
      }

      if (s.tile) {
        s.x = s.wx + (e.clientX - s.px);
        s.y = s.wy + (e.clientY - s.py);
        s.tile.px = px;
        s.tile.py = py;
        el.style.transform = `translate3d(${s.x - s.wx}px, ${s.y - s.wy}px, 0)`;
        // Outline the tile it would take, dropped here.
        const into = tileDropRect(win.id, px, py);
        const key = into ? `${into.x},${into.y},${into.width},${into.height}` : '';
        if (key !== s.tile.key) {
          s.tile.key = key;
          setSnapHint(into);
        }
        return;
      }

      if (s.tearAway) {
        // Maximized window being dragged: past the threshold, restore it
        // under the cursor (horizontally proportional, like Windows/GNOME)
        // and continue as a normal drag.
        if (Math.hypot(e.clientX - s.px, e.clientY - s.py) < TEAR_AWAY_PX) return;
        const { width, height } = s.tearAway;
        // The rect the window is painted at right now (the maximized/tiled
        // layout, in pixels) - measured before the style writes below
        // replace it. The wobbly shrink springs from here.
        const prevRect = {
          x: el.offsetLeft,
          y: el.offsetTop,
          width: el.offsetWidth,
          height: el.offsetHeight,
        };
        const fraction = prevRect.width > 0
          ? Math.min(Math.max((s.px - s.wsLeft - prevRect.x) / prevRect.width, 0), 1)
          : 0.5;
        const x = Math.round(px - width * fraction);
        // Keep the grab point's offset within the title bar; a grab above the
        // window (the menu bar's) lands on the title bar instead.
        const grabY = Math.max(s.py - s.wsTop - prevRect.y, TEAR_AWAY_MIN_GRAB_Y);
        const wanted = py - grabY;
        const y = Math.max(topLimit(areas, px, py), wanted);
        s.tearAway = null;
        s.wx = x;
        s.wy = y;
        s.x = x;
        s.y = y;
        s.px = e.clientX;
        // Held at the top for now, the window follows once the pointer is
        // that far into it.
        s.py = e.clientY + (y - wanted);
        // Write the restored geometry directly so this frame is already
        // correct; the state commit below re-renders with the same values.
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;
        // Interrupt any stale jiggle before beginGesture: stopWobble ends
        // the gesture styling, which must not undo the beginGesture below.
        stopWobble(false);
        beginGesture();
        unmaximize(win.id, { x, y, width, height });

        // With wobbly enabled, the tear-away is springy instead of a snap:
        // the model is created at rest at the restored geometry, grabbed at
        // the pointer, then spread back over the rect the window just
        // occupied - the springs contract the fullscreen sheet into the
        // cursor (the inverse of Compiz's wobbly maximize effect), and the
        // continuing drag wobbles from its very first frame instead of
        // staying rigid until the next grab.
        if (
          config.wobblyWindows &&
          !prefersReducedMotion()
        ) {
          const st: WobblyDrag = {
            model: createModel(x, y, width, height),
            raf: 0,
            lastTime: performance.now(),
            flags: WOBBLY_INITIAL,
            grabbed: true,
            anchorOrigin: { x: 0, y: 0 },
            layout: { x, y, width, height },
          };
          // Grab first (the anchor point near the cursor snaps to the hand
          // immediately), then spread the rest of the lattice.
          const anchor = grabModel(st.model, px, py);
          st.anchorOrigin = { x: anchor.x, y: anchor.y };
          spreadModel(st.model, prevRect.x, prevRect.y, prevRect.width, prevRect.height);
          wobblyRef.current = st;
          st.raf = requestAnimationFrame(wobbleFrame);
          // Paint the still-fullscreen first frame now, so the browser never
          // shows the restored-size window before the shrink starts.
          renderWobble();
        }
        return;
      }

      s.x = s.wx + (e.clientX - s.px);
      s.y = Math.max(
        topLimit(areas, px, py),
        s.wy + (e.clientY - s.py),
      );

      // Snap hint while the pointer rides a monitor's edge: top maximizes,
      // left/right tile to that half.
      let snap = snapTargetAt(areas, px, py);
      const shared = snap ? null : sharedTopAt(areas, px, py);
      if (shared && s.dwell?.areaId === shared.id) {
        if (s.dwell.armed) snap = { zone: 'top', area: shared };
      } else {
        if (s.dwell) window.clearTimeout(s.dwell.timer);
        s.dwell = undefined;
        if (shared) {
          const dwell = { areaId: shared.id, armed: false, timer: 0 };
          // The pointer may rest without moving, so arm from a timer.
          dwell.timer = window.setTimeout(() => {
            if (dragState.current !== s || s.dwell !== dwell) return;
            dwell.armed = true;
            s.snap = { zone: 'top', area: shared };
            setSnapHint(snapRect(shared, 'max'));
          }, SHARED_TOP_DWELL_MS);
          s.dwell = dwell;
        }
      }
      if (snap?.zone !== s.snap?.zone || snap?.area.id !== s.snap?.area.id) {
        s.snap = snap;
        setSnapHint(
          snap
            ? snapRect(
                snap.area,
                snap.zone === 'top' ? 'max' : snap.zone,
                snapSplitOn(el.parentElement, snap.area.id, win.id),
              )
            : null,
        );
      }

      const st = wobblyRef.current;
      if (st?.grabbed && st.model.anchor) {
        // Only the anchor follows the pointer; the rest of the lattice catches
        // up through the springs (Compiz wobblyWindowMoveNotify). The rAF loop
        // paints the result.
        st.model.anchor.x = st.anchorOrigin.x + (s.x - s.wx);
        st.model.anchor.y = st.anchorOrigin.y + (s.y - s.wy);
        st.flags |= WOBBLY_INITIAL;
      } else {
        // Rigid drag: compositor-only move; left/top stay untouched until
        // pointer-up.
        el.style.transform = `translate3d(${s.x - s.wx}px, ${s.y - s.wy}px, 0)`;
      }
    },
    [beginGesture, unmaximize, liftTile, tileDropRect, win.id, config.wobblyWindows, stopWobble, wobbleFrame, renderWobble],
  );

  const endDrag = useCallback(
    () => {
      const s = dragState.current;
      if (!s) return;
      dragState.current = null;
      if (s.dwell) window.clearTimeout(s.dwell.timer);

      // An armed tear-away that never crossed the threshold is just a click
      // on a maximized title bar - nothing moved, nothing to commit.
      // So is a press on a tile that never went far enough to lift it.
      if (s.tearAway || s.lift) return;

      const el = sectionRef.current;

      if (s.tile) {
        setSnapHint(null);
        if (el) el.style.transform = '';
        endGesture();
        // The FLIP into its tile starts from where it was let go.
        if (el) paintedRect.current = { x: s.x, y: s.y, width: el.offsetWidth, height: el.offsetHeight };
        dropTile(win.id, s.tile.px, s.tile.py);
        return;
      }

      if (s.snap) {
        // Dropped on an edge: maximize (top) or tile to a half (left/right).
        // Restore geometry is the window's pre-drag spot, so un-snapping
        // returns it there rather than to wherever it was dropped.
        const restore = { x: s.wx, y: s.wy, width: win.width, height: win.height };
        setSnapHint(null);
        stopWobble(false);
        if (el) el.style.transform = '';
        endGesture();
        // The FLIP into the snap target starts from the drop position, where
        // the window visually sat (the drag never committed geometry).
        paintedRect.current = { x: s.x, y: s.y, width: win.width, height: win.height };
        if (s.snap.zone === 'top') {
          maximize(win.id, restore, s.snap.area.id);
        } else {
          tile(win.id, s.snap.zone, restore, s.snap.area.id);
        }
        return;
      }

      const st = wobblyRef.current;
      if (st?.grabbed) {
        // Free the anchor and let the model settle around the drop point
        // (Compiz wobblyWindowUngrabNotify). The drop position is committed
        // now; the transform keeps wobbling relative to it until the springs
        // come to rest, then stopWobble() commits the resting position.
        ungrabModel(st.model);
        st.grabbed = false;
        st.flags |= WOBBLY_INITIAL;
        st.layout.x = s.x;
        st.layout.y = s.y;
        if (el) {
          el.style.left = `${s.x}px`;
          el.style.top = `${s.y}px`;
        }
        // Repaint against the new layout origin in the same frame so the
        // window doesn't flash at the wrong position.
        renderWobble();
        move(win.id, s.x, s.y);
        return;
      }
      if (el) {
        // Swap the transform for real left/top in the same frame so the
        // window doesn't jump back while React commits the new geometry.
        el.style.transform = '';
        el.style.left = `${s.x}px`;
        el.style.top = `${s.y}px`;
      }
      endGesture();
      move(win.id, s.x, s.y);
    },
    [move, win.id, win.width, win.height, endGesture, renderWobble, maximize, tile, stopWobble, dropTile],
  );

  const onPointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!dragState.current) return;
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      endDrag();
    },
    [endDrag],
  );

  const onSuperPointerUp = useCallback(
    (e: React.PointerEvent) => {
      onPointerUp(e);
      setSuperDragging(false);
    },
    [onPointerUp],
  );

  /**
   * Begin a resize from `dir`, like startDrag; false while maximized or
   * zoomed, or from a snapped window's edge against its monitor's. A tile's
   * edges move the splits of its layout (see onResizePointerMove).
   */
  const startResize = useCallback(
    (dir: ResizeDir, e: ChromePoint) => {
      if (win.maximized || win.zoomed || win.assistant) return false;
      if (win.tiled) {
        focus(win.id);
        stopWobble(false);
        const at = { x: win.tiled.x, y: win.tiled.y, width: win.tiled.width, height: win.tiled.height };
        resizeState.current = {
          dir,
          px: e.clientX,
          py: e.clientY,
          ...at,
          minTop: at.y,
          cur: at,
          tile: { edges: edgesOf(dir), dx: 0, dy: 0, sections: new Map() },
        };
        beginGesture();
        return true;
      }
      const snapArea = win.snapped ? areasRef.current.find((a) => a.id === win.monitor) : undefined;
      if (win.snapped && (!snapArea || !innerEdges(win.snapped).includes(dir))) return false;
      focus(win.id);
      // Resizing a still-jiggling window snaps it rigid first.
      stopWobble(false);
      const split = win.split ?? EVEN_SPLIT;
      resizeState.current = {
        dir,
        px: e.clientX,
        py: e.clientY,
        x: win.x,
        y: win.y,
        width: win.width,
        height: win.height,
        minTop: areaFor(areasRef.current, { x: win.x, y: win.y, width: win.width, height: win.height }).y,
        cur: { x: win.x, y: win.y, width: win.width, height: win.height },
        snap: snapArea && win.snapped ? { area: snapArea, zone: win.snapped, from: split, split } : undefined,
      };
      beginGesture();
      return true;
    },
    [focus, win.id, win.x, win.y, win.width, win.height, win.maximized, win.zoomed, win.assistant, win.snapped, win.split, win.monitor, win.tiled, beginGesture, stopWobble],
  );

  const onResizePointerDown = useCallback(
    (dir: ResizeDir) => (e: React.PointerEvent) => {
      e.stopPropagation();
      if (startResize(dir, e)) holdWindowPointer(e.currentTarget as HTMLElement, e.pointerId);
    },
    [startResize],
  );

  const onResizePointerMove = useCallback((e: ChromePoint) => {
    const o = resizeState.current;
    const el = sectionRef.current;
    if (!o || !el) return;
    const dx = e.clientX - o.px;
    const dy = e.clientY - o.py;

    if (o.tile) {
      // Move the splits, and with them every tile they border.
      const rects = tileResizeRects(win.id, dx, dy, o.tile.edges);
      if (!rects) return;
      o.tile.dx = dx;
      o.tile.dy = dy;
      for (const [id, r] of rects) {
        let section = o.tile.sections.get(id);
        if (!section) {
          const found = el.parentElement?.querySelector<HTMLElement>(`[data-window-id="${CSS.escape(id)}"]`);
          if (!found) continue;
          section = found;
          o.tile.sections.set(id, section);
        }
        section.style.left = `${r.x}px`;
        section.style.top = `${r.y}px`;
        section.style.width = `${r.width}px`;
        section.style.height = `${r.height}px`;
      }
      return;
    }

    if (o.snap) {
      // Move the border, and with it every window snapped against it.
      const { area, zone, from } = o.snap;
      const side = zoneSide(zone);
      let split = from;
      if (o.dir.includes('e') || o.dir.includes('w')) {
        const min = Math.min(MIN_WIDTH, area.width / 2);
        split = { ...split, x: Math.min(Math.max(from.x * area.width + dx, min), area.width - min) / area.width };
      }
      if (o.dir.includes('n') || o.dir.includes('s')) {
        const min = Math.min(MIN_HEIGHT, area.height / 2);
        split = { ...split, [side]: Math.min(Math.max(from[side] * area.height + dy, min), area.height - min) / area.height };
      }
      o.snap.split = split;
      for (const section of snappedSections(el.parentElement, area.id)) {
        const r = snapRect(area, section.dataset.snapZone as SnapZone, split);
        section.style.left = `${r.x}px`;
        section.style.top = `${r.y}px`;
        section.style.width = `${r.width}px`;
        section.style.height = `${r.height}px`;
      }
      return;
    }

    let { x, y, width, height } = o;

    if (o.dir.includes('e')) width = Math.max(MIN_WIDTH, o.width + dx);
    if (o.dir.includes('s')) height = Math.max(MIN_HEIGHT, o.height + dy);
    if (o.dir.includes('w')) {
      // Clamp so the right edge stays fixed as width hits the minimum.
      const clampedDx = Math.min(dx, o.width - MIN_WIDTH);
      x = o.x + clampedDx;
      width = o.width - clampedDx;
    }
    if (o.dir.includes('n')) {
      const clampedDy = Math.min(dy, o.height - MIN_HEIGHT);
      y = Math.max(Math.min(o.minTop, o.y), o.y + clampedDy);
      height = o.height - (y - o.y);
    }

    o.cur = { x, y, width, height };
    // Resizing inherently relayouts the window's own subtree, but writing
    // styles directly still avoids re-rendering the rest of the desktop.
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
  }, [tileResizeRects, win.id]);

  const endResize = useCallback(() => {
    const o = resizeState.current;
    if (!o) return;
    resizeState.current = null;
    endGesture();
    if (o.tile) {
      const { dx, dy, edges, sections } = o.tile;
      if (dx === 0 && dy === 0) return;
      // The tiles are already where the layout is about to put them.
      for (const section of sections.values()) section.setAttribute(SKIP_FLIP_ATTR, '');
      requestAnimationFrame(() => {
        for (const section of sections.values()) section.removeAttribute(SKIP_FLIP_ATTR);
      });
      resizeTile(win.id, dx, dy, edges);
      return;
    }
    if (o.snap) {
      if (o.snap.split !== o.snap.from) setSnapSplit(win.id, o.snap.split);
      return;
    }
    resize(win.id, o.cur);
  }, [resize, resizeTile, setSnapSplit, win.id, endGesture]);

  const onResizePointerUp = useCallback(
    (e: React.PointerEvent) => {
      if (!resizeState.current) return;
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      endResize();
    },
    [endResize],
  );

  // With Super held: the left button drags the window from anywhere, the
  // right one resizes it by the corner nearest the pointer (Hyprland's
  // Super+drag binds).
  const onSuperPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (dragState.current || resizeState.current) return;
      const layer = e.currentTarget as HTMLElement;
      if (e.button === 0) {
        e.preventDefault();
        startDrag(e);
      } else if (e.button === 2) {
        e.preventDefault();
        const box = layer.getBoundingClientRect();
        const v = e.clientY < box.top + box.height / 2 ? 'n' : 's';
        const h = e.clientX < box.left + box.width / 2 ? 'w' : 'e';
        if (!startResize(`${v}${h}` as ResizeDir, e)) return;
      } else {
        return;
      }
      holdWindowPointer(layer, e.pointerId);
      setSuperDragging(true);
    },
    [startDrag, startResize],
  );

  const onSuperPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (resizeState.current) onResizePointerMove(e);
      else onPointerMove(e);
    },
    [onPointerMove, onResizePointerMove],
  );

  const onSuperPointerEnd = useCallback(
    (e: React.PointerEvent) => {
      if (resizeState.current) onResizePointerUp(e);
      else onSuperPointerUp(e);
      setSuperDragging(false);
    },
    [onResizePointerUp, onSuperPointerUp],
  );

  // A window going back to the Assistant (Hand back) ends whatever gesture
  // the user had going on it. A drag or resize writes the window's place
  // straight onto its element, and React, which has already drawn it in the
  // Assistant's area and has nothing new to write there, would leave it so:
  // let go, a drag put the window back on the user's screen, at full opacity
  // and taking no clicks, until it next changed state. A resize is kept, a
  // drag dropped where it began, and the window put where React has it.
  const assistant = win.assistant === true;
  const wasAssistant = useRef(assistant);
  useLayoutEffect(() => {
    const became = assistant && !wasAssistant.current;
    wasAssistant.current = assistant;
    if (!became) return;
    const drag = dragState.current;
    const resizing = resizeState.current !== null;
    const wobbling = wobblyRef.current !== null;
    if (!drag && !resizing && !wobbling) return;
    if (resizing) endResize();
    dragState.current = null;
    if (drag?.dwell) window.clearTimeout(drag.dwell.timer);
    setSnapHint(null);
    setSuperDragging(false);
    stopWobble(false);
    endGesture();
    if (drag || resizing) releaseWindowPointer();
    const el = sectionRef.current;
    if (!el) return;
    const at = assistantArea ?? windowRect(win, areas);
    el.style.transform = '';
    el.style.transformOrigin = '';
    el.style.left = `${at.x}px`;
    el.style.top = `${at.y}px`;
    el.style.width = `${at.width}px`;
    el.style.height = `${at.height}px`;
  }, [assistant, assistantArea, areas, win, endResize, stopWobble, endGesture]);

  // An app that draws its own title bar (WindowChromeContext) runs the same
  // gestures from its own. The context value is stable, so apps never
  // re-render for it; it calls the latest handlers.
  const gestures = useRef({ startDrag, onPointerMove, endDrag, startResize, onResizePointerMove, endResize });
  useLayoutEffect(() => {
    gestures.current = { startDrag, onPointerMove, endDrag, startResize, onResizePointerMove, endResize };
  });
  const chrome = useMemo<WindowChrome>(
    () => ({
      beginMove: (point) => {
        if (dragState.current || resizeState.current) return false;
        gestures.current.startDrag(point);
        return true;
      },
      beginResize: (dir, point) =>
        !dragState.current && !resizeState.current && gestures.current.startResize(dir, point),
      gestureMove: (point) => {
        if (dragState.current) gestures.current.onPointerMove(point);
        else if (resizeState.current) gestures.current.onResizePointerMove(point);
      },
      gestureEnd: () => {
        if (dragState.current) gestures.current.endDrag();
        else if (resizeState.current) gestures.current.endResize();
      },
    }),
    [],
  );
  useEffect(() => registerWindowChrome(win.id, chrome), [win.id, chrome]);

  // An app uninstalled while its window is open renders nothing.
  if (!app) return null;

  // Maximized/tiled windows fill (half) their monitor's work area; the
  // window's own x/y/width/height keep their pre-snap values. A normal
  // window renders at its stored geometry.
  // One of the Assistant's is drawn in its area, whatever its own geometry,
  // which stays where handToUser brings it from.
  const rect = assistantArea ?? windowRect(win, areas);
  const geometry: React.CSSProperties = {
    left: rect.x,
    top: rect.y,
    width: rect.width,
    height: rect.height,
    zIndex: renderedZ,
  };

  // Minimized windows stay mounted but hidden so app state (terminal
  // sessions, browser pages, navigation history) survives restore.
  // `visibility: hidden` (not display:none / unmount) keeps layout intact,
  // which the Electron <webview> and xterm's fit logic both depend on.
  // A covered window is hidden the same way: unlike a page's own
  // visibilityState, that is what stops Chromium painting it and running its
  // requestAnimationFrame loops.
  // So is a window on a workspace its monitor isn't showing, or going to.
  // One of the Assistant's isn't: hidden, its pages would stop drawing and
  // their timers slow to a crawl. Where din-shell's window has the
  // Assistant's area, beside the screens and on none of them, it's drawn
  // there, as any window is, above any of the user's that strays in. Where
  // it hasn't (the windowed dev shell, another compositor), it's drawn over
  // everything instead, too faint to change a pixel by more than a step of
  // 255 (any fainter and the compositor skips it, which slows it as hiding
  // would), letting the pointer through (its classes below).
  if (win.assistant) geometry.zIndex = ASSISTANT_Z;
  else if (win.minimized || away || hiddenBehind) geometry.visibility = 'hidden';
  // Glass of the accent's color (accentLayer below) leaves the window clear.
  const frostedAccent = win.accent !== null && accentAlpha < 1 && !win.frameless;
  if (win.accent && !win.frameless && !frostedAccent) geometry.backgroundColor = win.accent;

  // Maximized and edge-tiled windows sit flush against the workspace edges:
  // square corners, no floating shadow/ring.
  const flush = !!win.presentation || win.maximized || win.snapped !== null;
  const edges = screenEdges(win);
  // Snapped beside others on the workspace its monitor shows: they share
  // their borders, which drag (and preview) through these attributes.
  const snapped = win.snapped !== null && !win.maximized && !win.closing && !win.away;
  const split = win.split ?? EVEN_SPLIT;
  // A window whose app draws its own title bar (or none) is just the app:
  // no title bar, border, shadow or background, and resize handles only
  // outside it.
  const frameless = win.frameless;
  // A Linux app drawing its own title bar is told it's tiled (see the
  // compositor's state.rs), so it draws square corners and no shadow of its
  // own; floating, Din gives it the corners and shadow every window has,
  // clipping the app to them. Other frameless windows (a media player
  // skin) are their own shape and get none.
  const nativeFrameless = frameless && typeof win.params?.xid === 'number';

  // Sanitized chrome accent. Theme tokens can't guarantee contrast against
  // an arbitrary page color, so tinted chrome flips its foregrounds to plain
  // black/white based on the accent's luminance.
  const accent = win.accent;
  const accentDark = accent !== null && isDarkThemeColor(accent);
  const chromeText = accent
    ? accentDark ? 'text-white/90' : 'text-black/80'
    : 'text-foreground/90';
  const chromeMuted = accent
    ? accentDark ? 'text-white/70' : 'text-black/60'
    : 'text-muted-foreground';
  const chromeHover = accent
    ? accentDark
      ? 'hover:bg-white/15 hover:text-white'
      : 'hover:bg-black/10 hover:text-black'
    : 'hover:bg-foreground/10 hover:text-foreground';
  // App-published title-bar content (the browser's tabs) is styled with theme
  // tokens, so re-point them at the accent the same way.
  const titlebarTint = accent ? (themeColorTokens(accent) as CSSProperties) : undefined;
  // A frosted accent's glass: the accent at its alpha over the blurred
  // desktop, under the whole window, while Settings → Themes has glass
  // (Solid, Reduce transparency and Increase contrast make it the accent,
  // opaque); maximized or snapped it eases to the accent, opaque, as other
  // windows go near-opaque, and the menu-bar strip over it is the accent too.
  const glassOn = !config.reduceTransparency && !config.increaseContrast;
  const accentLayer: CSSProperties | undefined = frostedAccent && accent
    ? { backgroundColor: glassOn && !flush ? `color-mix(in srgb, ${accent} ${Math.round(accentAlpha * 100)}%, transparent)` : accent }
    : undefined;

  // Din's title bar, or the pieces of it an app lays out itself (WindowHeader).
  const frame: WindowFrame = {
    win,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    minimize: () => {
      stopWobble(false);
      minimize(win.id);
    },
    toggleMaximize: () => {
      stopWobble(false);
      toggleMaximize(win.id);
    },
    close: () => close(win.id),
    muted: chromeMuted,
    hover: chromeHover,
  };
  const ownsHeader = ownHeader && !frameless;

  return (
    <section
      ref={attachSection}
      aria-label={title}
      // Read as "Mail, window" rather than as a region of the page.
      aria-roledescription="window"
      aria-hidden={win.assistant || undefined}
      data-window-id={win.id}
      data-tiled={win.tiled && !win.maximized ? '' : undefined}
      data-snap-monitor={snapped ? (win.monitor ?? undefined) : undefined}
      data-snap-zone={snapped ? (win.snapped ?? undefined) : undefined}
      data-snap-split={snapped ? `${split.x},${split.left},${split.right}` : undefined}
      data-app-name={app?.name}
      onPointerMoveCapture={(e) => {
        // Focus follows the pointer between tiles (Settings → Windows). It
        // raises the tile only among tiles: floating windows are a layer
        // above them (windowStackZ), so hovering never buries one.
        if (!config.tilingEnabled || !config.focusFollowsPointer ||
            isTop || !win.tiled || win.maximized || e.pointerType !== 'mouse' || e.buttons !== 0 ||
            document.documentElement.hasAttribute(WINDOW_GESTURE_ATTR)) return;
        // Guest moves are replayed on their host after IPC. A tile may have
        // been covered or moved to another workspace since the move occurred.
        if (!e.currentTarget.contains(document.elementFromPoint(e.clientX, e.clientY))) return;
        const target = e.target as Element;
        if (isGuestElement(target)) target.focus({ preventScroll: true });
        // Commit the new active tile before the next keyboard shortcut.
        flushSync(() => focus(win.id));
      }}
      onPointerDown={(e) => {
        raisedByGuestPress.current = !isTop && isGuestElement(e.target as Element);
        focus(win.id);
      }}
      // Raise when focus lands anywhere inside the window (React's onFocus is
      // the bubbling focusin), so keyboard users tabbing into a window's
      // content bring it forward. Note this does NOT cover clicks into
      // <webview>/<iframe> guests: those are foreign surfaces whose input
      // never reaches this document, and their host elements don't reliably
      // fire focus events either (Electron webviews in particular, and
      // guest-to-guest focus moves fire nothing here at all). Presses inside
      // a <webview> instead arrive as the guestInput service's synthetic
      // pointerdown, which raises via the handler above, and focusin, which
      // remembers the guest as the last-focused element. Iframes raise from
      // the window blur listener above.
      onFocus={(e) => {
        // One of the Assistant's never has the keyboard: a page of its
        // taking it (the Assistant's click, a page's own autofocus) gives it
        // straight back, before what the user types next goes there.
        if (win.assistant) {
          const back = e.relatedTarget;
          const taken = e.target;
          setTimeout(() => {
            if (document.activeElement !== taken) return;
            if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
            else if (taken instanceof HTMLElement) taken.blur();
          }, 0);
          return;
        }
        if (e.target instanceof HTMLElement) lastFocused.current = e.target;
        focus(win.id);
      }}
      // Scrolling a page doesn't focus it, so the arrow keys, Page Up/Down,
      // Home and End after a scroll would go to whatever had focus before (a
      // toolbar button, a tab, nothing). Scrolling the page in the focused
      // window gives it the keyboard, unless that's in a text field. The
      // wheel over a <webview> arrives as the guestInput service's synthetic
      // wheel.
      onWheel={(e) => {
        const target = e.target as Element;
        if (!isTop || !isGuestElement(target)) return;
        const active = document.activeElement;
        if (active === target || isTextEntry(active)) return;
        target.focus({ preventScroll: true });
      }}
      style={geometry}
      // For CSS: what's inset in it (appChrome's ContentPane) meets the screen
      // along the edges that are the screen's.
      data-window-flush={flush || undefined}
      data-screen-right={edges.right || undefined}
      data-screen-bottom={edges.bottom || undefined}
      onAnimationEnd={(e) => {
        // The exit animation finished: remove the window for real. Guarded
        // by name and target so enter animations (this window's or a
        // child's, bubbling) can't destroy a live window.
        if (win.closing && e.target === e.currentTarget && e.animationName === 'exit') {
          destroy(win.id);
        }
      }}
      className={cn(
        // Not clipped, so the resize handles can reach past the edges; the
        // title bar and the content round their own corners instead.
        'absolute flex flex-col',
        // The Assistant's, out of sight: important, so no open animation's
        // keyframes show it. Nor its glass: blurring all that's under it is
        // work for nothing. Faint only where it's over the user's screens.
        win.assistant && 'pointer-events-none! [&,&_*]:[backdrop-filter:none]!',
        win.assistant && !assistantArea && 'opacity-[0.002]!',
        // Open/close animations: a quick macOS-style pop in (fade + zoom
        // from 95%) on mount, and its reverse on close - swapping the
        // classes restarts the element's animation as the exit. CSS
        // keyframes take precedence over inline transforms for their
        // duration, so gestures in the first 200ms are visually deferred,
        // never broken. fill-mode-forwards holds the faded-out final frame
        // until destroy() commits. animation-duration-*, not duration-*:
        // the latter also sets transition-duration, which with the default
        // `transition-property: all` holds a hidden window (minimize, the
        // genie's snapshot hand-off) visible for the whole transition.
        win.closing && closeWithEngine
          ? 'pointer-events-none'
          : win.closing
          ? 'pointer-events-none motion-safe:animate-out motion-safe:fade-out-0 motion-safe:zoom-out-95 motion-safe:animation-duration-150 motion-safe:fill-mode-forwards'
          : 'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:animation-duration-200',
        // Maximizing or snapping, the corners square off, the edge and the
        // shadow go, as the window gets there (genie.ts's FLIP_DURATION_MS
        // and its cubic ease-out), not in its first frame. The border stays
        // as a transparent one, so the content doesn't shift by its width.
        // A native app that draws its own title bar gets the corners, shadow
        // and ring of every Din window, with no border.
        frameless && !nativeFrameless
          ? 'rounded-none'
          : frameless
          ? cn(
              'transition-[border-radius,box-shadow] duration-250 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none',
              flush ? 'rounded-none shadow-none ring-0' : 'rounded-xl shadow-2xl ring-1 ring-black/20',
            )
          : cn(
              'border transition-[border-radius,border-color,box-shadow] duration-250 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none',
              flush ? 'rounded-none border-transparent shadow-none ring-0' : 'rounded-xl border-foreground/10 shadow-2xl ring-1 ring-black/20',
            ),
        !flush && nativeFrameless && isTop && 'ring-ring/50',
        !flush && !frameless && isTop && 'ring-ring/50',
        // Tiles sit side by side, so the focused one needs a border that
        // shows, like Hyprland's active border.
        !flush && !frameless && isTop && win.tiled && 'ring-2 ring-primary/80',
      )}
    >
      {/* The window's color behind the menu bar while it's maximized under
          it (BAR_STRIP_PX; for windows snapped side by side the bar paints
          one strip itself): its frosted chrome, its accent, or for a window
          that draws its own title bar, solid white or black. The maximize
          animation grows it from nothing (inline styles, the FLIP effect's). */}
      {/* The window's color, painted once under both the title bar and the
          content, which paint none of their own: two backgrounds meeting at
          an edge leave a sliver of whatever is beneath showing between them
          while the window is scaled (the open animation). It's a layer of
          its own, not the section's background, so that the section isn't a
          backdrop root and the strip below blurs the wallpaper as this does;
          otherwise the bar over a maximized window shows the wallpaper sharp
          through it and the title bar blurred, a shade apart. Over the
          border, as a background would be. It's the glass Settings → Themes
          chooses (window-glass), near-opaque while maximized or snapped. An
          accent (inline, on the section) replaces it. */}
      {!frameless && !accent && (
        <div aria-hidden className="window-glass pointer-events-none absolute -inset-px -z-10 rounded-[inherit]" />
      )}
      {accentLayer && (
        <div
          aria-hidden
          className={cn(
            'pointer-events-none absolute -inset-px -z-10 rounded-[inherit]',
            'transition-[background-color] duration-250 ease-[cubic-bezier(0.33,1,0.68,1)] motion-reduce:transition-none',
            glassOn && !flush && 'backdrop-blur-xl backdrop-saturate-150',
          )}
          style={accentLayer}
        />
      )}
      <div
        ref={stripRef}
        aria-hidden
        className={cn(
          'pointer-events-none absolute bottom-full h-9',
          // Over the window's (transparent) border, which it hangs from the
          // inside of, so it reaches the top and sides of the screen.
          frameless ? 'inset-x-0' : '-inset-x-px -translate-y-px',
          !(onBar && win.maximized) && 'hidden',
          frameless ? 'bg-white dark:bg-black' : !accent && cn(WINDOW_SURFACE, 'backdrop-blur-xl'),
        )}
        style={accent && !frameless ? { backgroundColor: accent } : undefined}
      />
      <WindowFrameContext.Provider value={frame}>
      {!frameless && !ownsHeader && !win.presentation && (
        <WindowDragRegion
          className={cn(
            // 48px, as every app's own title bar is, tabs or not.
            'flex min-h-12 shrink-0 items-center gap-2 rounded-t-[inherit] pr-3',
            titlebar ? 'pl-2' : 'pl-3',
          )}
        >
          {titlebar ? (
            // The app owns the flexible region (drag still works on its empty
            // space; interactive controls inside handle their own events).
            <div className="flex min-w-0 flex-1 items-center self-stretch" style={titlebarTint}>
              {/* Rendered here rather than under the app, so it needs its own
                  chrome: a window's only tab drags the window. */}
              <WindowChromeContext.Provider value={chrome}>{titlebar}</WindowChromeContext.Provider>
            </div>
          ) : (
            <>
              <AppIcon icon={win.icon ?? app.icon} className={cn('size-5 shrink-0', chromeMuted)} />
              {/* In the theme's title font, if it has one (else the var is unset and it inherits). */}
              <span className={cn('flex-1 truncate font-[family-name:var(--font-title)] text-sm font-medium', chromeText)}>
                {title}
              </span>
            </>
          )}
          <WindowControls />
        </WindowDragRegion>
      )}

      <div
        className={cn(
          // Clipped, never scrolled: a zoomed window's content can be taller
          // than it, and a focus or scrollIntoView inside would otherwise
          // scroll the app's own title bar out of the window. Not a scroll
          // container, so its height is the window's only with min-h-0.
          'relative min-h-0 flex-1 overflow-clip',
          ownsHeader || frameless ? 'rounded-[inherit]' : 'rounded-b-[inherit]',
        )}
        style={zoom === 1 ? undefined : { zoom }}
      >
        <OverlayZoom.Provider value={zoom}>
        <WindowOwnHeaderContext.Provider value={setOwnHeader}>
        <WindowFocusContext.Provider value={isTop}>
          <WindowTitlebarContext.Provider value={setTitlebar}>
            <WindowTitleContext.Provider value={publishTitle}>
              <WindowIconContext.Provider value={publishIcon}>
                <WindowChromeContext.Provider value={chrome}>
                  <WindowAccentContext.Provider value={publishAccent}>
                    {/* Built-in apps are code-split (React.lazy); the fallback shows
                        while an app's chunk loads on its first launch. */}
                    <WindowAppContext.Provider value={app.id}>
                      <WindowIdContext.Provider value={win.id}>
                      <WindowVisibleContext.Provider value={!win.minimized && (!away || win.assistant === true) && !hiddenBehind}>
                        <Suspense
                          fallback={<div className="size-full animate-pulse bg-muted/40" />}
                        >
                          <WindowContent component={app.component} windowId={win.id} params={win.params} />
                        </Suspense>
                      </WindowVisibleContext.Provider>
                      </WindowIdContext.Provider>
                    </WindowAppContext.Provider>
                  </WindowAccentContext.Provider>
                </WindowChromeContext.Provider>
              </WindowIconContext.Provider>
            </WindowTitleContext.Provider>
          </WindowTitlebarContext.Provider>
        </WindowFocusContext.Provider>
        </WindowOwnHeaderContext.Provider>
        </OverlayZoom.Provider>
      </div>
      </WindowFrameContext.Provider>
      <ZoomHud windowId={win.id} />

      {/* A tiled window's edges move the splits of its layout, and the
          tiles beside it with them; a snapped one resizes only at the edges
          it shares with the rest of its monitor, moving the windows snapped
          there along with it. */}
      {!win.maximized &&
        !win.zoomed &&
        (frameless ? FRAMELESS_RESIZE_HANDLES : RESIZE_HANDLES)
          .filter(({ dir }) => !win.snapped || innerEdges(win.snapped).includes(dir))
          .map(({ dir, className }) => (
          <div
            key={dir}
            onPointerDown={onResizePointerDown(dir)}
            onPointerMove={onResizePointerMove}
            onPointerUp={onResizePointerUp}
            onPointerCancel={onResizePointerUp}
            className={cn('absolute z-10 touch-none', className)}
          />
        ))}

      {(superHeld || superDragging) && !win.minimized && !win.closing && !win.away && (
        <div
          aria-hidden
          onPointerDown={onSuperPointerDown}
          onPointerMove={onSuperPointerMove}
          onPointerUp={onSuperPointerEnd}
          onPointerCancel={onSuperPointerEnd}
          // The right button resizes; it doesn't open a menu.
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          className="absolute inset-0 z-20 cursor-grab touch-none select-none active:cursor-grabbing"
        />
      )}

      {/* Snap preview while the drag rides a monitor's edge: its whole work
          area for "drop to maximize" (top), the left/right half for "drop to
          tile". Portaled to the workspace so it outlines the full snap
          target instead of being clipped to the window's own box. */}
      {snapHint &&
        portalHost &&
        createPortal(
          <div
            aria-hidden
            className="pointer-events-none absolute z-[900000] rounded-xl border-2 border-primary/50 bg-primary/10 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150"
            style={{
              left: snapHint.x + SNAP_HINT_INSET,
              top: snapHint.y + SNAP_HINT_INSET,
              width: snapHint.width - SNAP_HINT_INSET * 2,
              height: snapHint.height - SNAP_HINT_INSET * 2,
            }}
          />,
          portalHost,
        )}
    </section>
  );
});

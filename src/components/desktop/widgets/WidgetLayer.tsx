import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useWorkAreas } from '@/contexts/MonitorsContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { areaAt, getMonitorsBridge } from '@/lib/monitors';
import { cn } from '@/lib/utils';
import { ABOUT_WIDGET_APP_ID, PUBLISH_WIDGET_APP_ID, widgetWindowParams } from '@/lib/widgetWindows';
import { areaGrid, cellsFree, cellsRect, clampCells, nearestCells, placedCells, type Cells } from '@/lib/widgetGrid';
import {
  getWidgetsBridge,
  grantedDomains,
  widgetTitle,
  type PlacedWidget,
} from '@/lib/widgets';
import { WidgetFrame, type WidgetRect } from './WidgetFrame';
import { WidgetOffers } from './WidgetOffers';

/** The Done bar's distance from the top of the screen. */
const BAR_TOP = 16;

/**
 * The desktop's widgets, over the wallpaper and under every window, each on
 * the monitor it was put on.
 */
export function WidgetLayer() {
  const { widgets, editing, setEditing, place, remove } = useWidgets();
  const areas = useWorkAreas();
  const { open } = useWindowActions();
  const [removing, setRemoving] = useState<PlacedWidget | null>(null);

  // Right-clicks main forwards from a widget's page open that widget's menu
  // where they happened.
  const triggers = useRef(new Map<number, HTMLElement>());
  const onGuest = useCallback((webContentsId: number, trigger: HTMLElement | null) => {
    if (trigger) triggers.current.set(webContentsId, trigger);
    else triggers.current.delete(webContentsId);
  }, []);
  useEffect(() => getWidgetsBridge()?.onContextMenu(({ webContentsId, x, y }) => {
    const trigger = triggers.current.get(webContentsId);
    if (!trigger?.isConnected) return;
    // A webview's menu point is in the shell window's pixels, which the
    // interface zoom makes larger than the desktop's CSS ones.
    const zoom = getMonitorsBridge()?.zoomFactor() ?? 1;
    const rect = trigger.getBoundingClientRect();
    const inside = (px: number, py: number) => px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom;
    const [clientX, clientY] = inside(x / zoom, y / zoom)
      ? [x / zoom, y / zoom]
      : [rect.left + rect.width / 2, rect.top + rect.height / 2];
    trigger.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY }));
  }), []);

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEditing(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, setEditing]);

  const primary = areas.find((a) => a.primary) ?? areas[0];

  // Where a widget being arranged would land: on whichever monitor holds its
  // middle when dragged (its own when resized), on the nearest cells there.
  const [target, setTarget] = useState<{ id: string; monitor: string; cells: Cells; free: boolean } | null>(null);
  const targetFor = (w: PlacedWidget, rect: WidgetRect, resizing: boolean) => {
    const placed = placedCells(areas, w);
    if (!placed) return null;
    const area = (resizing ? null : areaAt(areas, rect.left + rect.width / 2, rect.top + rect.height / 2)) ?? placed.area;
    const grid = areaGrid(area);
    const cells = clampCells(grid, nearestCells(grid, rect));
    return { id: w.id, monitor: area.id, cells, free: cellsFree(areas, widgets, area.id, cells, w.id) };
  };
  const onArrange = (w: PlacedWidget, rect: WidgetRect, resizing: boolean) => {
    const next = targetFor(w, rect, resizing);
    setTarget((prev) =>
      next && prev && prev.id === next.id && prev.monitor === next.monitor && prev.free === next.free &&
      prev.cells.col === next.cells.col && prev.cells.row === next.cells.row && prev.cells.cols === next.cells.cols && prev.cells.rows === next.cells.rows
        ? prev
        : next);
  };
  // Let go: there, if those cells are free; otherwise back where it was.
  const onArrangeEnd = (w: PlacedWidget, rect: WidgetRect | null, resizing: boolean) => {
    setTarget(null);
    const next = rect && targetFor(w, rect, resizing);
    if (next?.free) place(w.id, next.monitor, next.cells);
  };
  const targetArea = target && areas.find((a) => a.id === target.monitor);

  // Removing a widget that keeps things (a note's text) asks first.
  const askRemove = (w: PlacedWidget) => {
    if (grantedDomains(w.source, w.denied).includes('storage')) setRemoving(w);
    else remove(w.id);
  };

  return (
    <div role="group" className="pointer-events-none absolute inset-0" aria-label="Widgets">
      {targetArea && target && (
        <div
          aria-hidden
          className={cn(
            'absolute rounded-3xl border-2 motion-safe:transition-[left,top,width,height] motion-safe:duration-100',
            target.free ? 'border-white/70 bg-white/15' : 'border-red-400/80 bg-red-500/15',
          )}
          style={cellsRect(areaGrid(targetArea), target.cells)}
        />
      )}
      {widgets.map((w) => {
        const placed = placedCells(areas, w);
        if (!placed) return null;
        return (
        <WidgetFrame
          key={w.id}
          widget={w}
          rect={cellsRect(areaGrid(placed.area), placed.cells)}
          onArrange={onArrange}
          onArrangeEnd={onArrangeEnd}
          onGuest={onGuest}
          onAbout={(widget) => open(ABOUT_WIDGET_APP_ID, widgetWindowParams(widget.id))}
          onPublish={(widget) => open(PUBLISH_WIDGET_APP_ID, widgetWindowParams(widget.id))}
          onRemove={askRemove}
        />
        );
      })}
      {editing && primary && (
        <div className="pointer-events-auto absolute left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 glass-surface rounded-full p-1 pl-4" style={{ top: primary.y + BAR_TOP }}>
          <span className="text-sm text-muted-foreground">Drag widgets to arrange them, or their edges to resize them</span>
          <Button size="sm" className="rounded-full" onClick={() => setEditing(false)}>
            Done
          </Button>
        </div>
      )}
      <WidgetOffers />
      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing ? widgetTitle(removing.source) : 'widget'}?</AlertDialogTitle>
            <AlertDialogDescription>What this widget keeps on this computer goes with it.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (removing) remove(removing.id);
                setRemoving(null);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

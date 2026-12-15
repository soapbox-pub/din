import { Search, ZoomIn, ZoomOut } from 'lucide-react';
import { ContextMenuItem, ContextMenuShortcut } from '@/components/ui/context-menu';
import { MAX_ZOOM, MIN_ZOOM, stepAppZoom, zoomKeysZoom } from '@/lib/appZoom';

/**
 * Zoom in, Zoom out and Reset zoom for an app at `zoom` (src/lib/appZoom.ts),
 * as Ctrl+Shift+=, - and 0 do: in a window's right-click menu and an app's
 * row in Settings → Display alike. The keys aren't shown for an app that
 * keeps them for itself (zoomKeysZoom).
 */
export function AppZoomMenuItems({ appId, zoom }: { appId: string; zoom: number }) {
  const keys = zoomKeysZoom(appId);
  return (
    <>
      <ContextMenuItem disabled={zoom >= MAX_ZOOM} onSelect={() => stepAppZoom(appId, 1)}>
        <ZoomIn />
        Zoom in
        {keys && <ContextMenuShortcut>Ctrl+Shift+=</ContextMenuShortcut>}
      </ContextMenuItem>
      <ContextMenuItem disabled={zoom <= MIN_ZOOM} onSelect={() => stepAppZoom(appId, -1)}>
        <ZoomOut />
        Zoom out
        {keys && <ContextMenuShortcut>Ctrl+Shift+-</ContextMenuShortcut>}
      </ContextMenuItem>
      <ContextMenuItem disabled={zoom === 1} onSelect={() => stepAppZoom(appId, 0)}>
        <Search />
        {zoom === 1 ? 'Reset zoom' : `Reset zoom (${Math.round(zoom * 100)}%)`}
        {keys && <ContextMenuShortcut>Ctrl+Shift+0</ContextMenuShortcut>}
      </ContextMenuItem>
    </>
  );
}

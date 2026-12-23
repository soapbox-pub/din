import { Search, ZoomIn, ZoomOut } from 'lucide-react';
import { useAnnouncedZoom } from '@/lib/zoomHud';

/**
 * The zoom a window was just set to (src/lib/zoomHud.ts), in a capsule at its
 * foot for a moment, at the desktop's size whatever the window's zoom.
 */
export function ZoomHud({ windowId }: { windowId: string }) {
  const zoom = useAnnouncedZoom(windowId);
  const Icon = zoom !== null && zoom > 1 ? ZoomIn : zoom !== null && zoom < 1 ? ZoomOut : Search;
  // The live region stays, so a screen reader hears each level put in it.
  return (
    <div role="status" className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2">
      {zoom !== null && (
        <div className="flex h-9 items-center gap-2 rounded-full glass-surface px-4 text-sm font-medium text-foreground tabular-nums motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95">
          <Icon className="size-4.5 text-ink-accent" strokeWidth={1.75} aria-hidden />
          <span className="sr-only">Zoom </span>
          {Math.round(zoom * 100)}%
        </div>
      )}
    </div>
  );
}

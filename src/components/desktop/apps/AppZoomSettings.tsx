import { useId, useState } from 'react';
import { Minus, Plus, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import type { AppDefinition } from '@/lib/apps';
import { isZoomableApp, MAX_ZOOM, MIN_ZOOM, stepAppZoom, useAppZooms } from '@/lib/appZoom';
import { AppZoomMenuItems } from '@/components/desktop/AppZoomMenuItems';
import { AppIcon } from '@/shared/AppIcon';
import { SettingsGroup, SettingsSubHeading } from '@/shared/settingsSection';

const byName = (a: AppDefinition, b: AppDefinition) => a.name.localeCompare(b.name);

/**
 * Settings → Display's App zoom: every app zoomed in or out of 100%
 * (src/lib/appZoom.ts), each with its level to change or put back, and any
 * other app to zoom from here. What Ctrl+Shift+=, - and 0 do in its window.
 */
export function AppZoomSettings() {
  const { apps, getApp } = useInstalledApps();
  const zooms = useAppZooms();
  // The apps zoomed when this opened and those chosen below stay listed while
  // it shows, at 100% too, so a row put back doesn't vanish under the pointer.
  const [kept, setKept] = useState(() => Object.keys(zooms));
  const pickerId = useId();

  const listed = [...new Set([...Object.keys(zooms), ...kept])]
    .map((id) => getApp(id))
    .filter((app): app is AppDefinition => app !== undefined && isZoomableApp(app))
    .sort(byName);
  const others = apps.filter((app) => !app.hidden && isZoomableApp(app) && !listed.includes(app)).sort(byName);

  return (
    <>
      <SettingsSubHeading>App zoom</SettingsSubHeading>
      <SettingsGroup>
        {listed.length === 0 && (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            Every app is at 100%. Ctrl+Shift+= and Ctrl+Shift+- zoom the app in front, and Ctrl+Shift+0 puts it back.
          </p>
        )}
        {listed.map((app) => (
          <AppZoomRow key={app.id} app={app} zoom={zooms[app.id] ?? 1} />
        ))}
        {others.length > 0 && (
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <Label htmlFor={pickerId} className="text-sm">
              Zoom another app
            </Label>
            <NativeSelect
              size="sm"
              id={pickerId}
              value=""
              onChange={(e) => {
                const id = e.target.value;
                if (id) setKept((current) => [...current, id]);
              }}
            >
              <option value="">Choose an app…</option>
              {others.map((app) => (
                <option key={app.id} value={app.id}>
                  {app.name}
                </option>
              ))}
            </NativeSelect>
          </div>
        )}
      </SettingsGroup>
    </>
  );
}

/** An app's zoom: − 125% +, and back to 100%; the same on a right-click. */
function AppZoomRow({ app, zoom }: { app: AppDefinition; zoom: number }) {
  const percent = Math.round(zoom * 100);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div className="flex items-center gap-3 px-4 py-2.5">
          <AppIcon icon={app.icon} web={app.web} className="size-6 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-sm">{app.name}</span>
          <Button
            variant="outline"
            size="icon"
            className="size-7"
            aria-label={`Zoom out ${app.name}`}
            disabled={zoom <= MIN_ZOOM}
            onClick={() => stepAppZoom(app.id, -1)}
          >
            <Minus className="size-4" strokeWidth={1.75} />
          </Button>
          <span className="w-12 text-center text-sm font-medium tabular-nums" aria-live="polite">
            {percent}%
          </span>
          <Button
            variant="outline"
            size="icon"
            className="size-7"
            aria-label={`Zoom in ${app.name}`}
            disabled={zoom >= MAX_ZOOM}
            onClick={() => stepAppZoom(app.id, 1)}
          >
            <Plus className="size-4" strokeWidth={1.75} />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={`Reset ${app.name} to 100%`}
            title="Reset to 100%"
            disabled={zoom === 1}
            onClick={() => stepAppZoom(app.id, 0)}
          >
            <RotateCcw className="size-4" strokeWidth={1.75} />
          </Button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-56">
        <AppZoomMenuItems appId={app.id} zoom={zoom} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

import { memo, useEffect, useRef, useState } from 'react';
import { Keyboard, LayoutDashboard, Layers } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverClose, PopoverTrigger } from '@/components/ui/popover';
import { BarPopoverContent } from '@/components/desktop/BarPopoverContent';
import { Switch } from '@/components/ui/switch';
import { useAppContext } from '@/hooks/useAppContext';
import { activeWorkspace, homeArea, SCRATCHPAD, WORKSPACE_COUNT, type WindowState } from '@/hooks/useWindows';
import { useActiveWorkspaces, useScratchpadArea, useWindowActions, useWindowSelector } from '@/contexts/WindowManagerContext';
import { useMonitors, useWorkAreas } from '@/contexts/MonitorsContext';
import { rectStyle, type WorkArea } from '@/lib/monitors';
import { cn } from '@/lib/utils';
import { trayFooter, trayFooterButton, trayRuleBottom, trayTitle } from './trayPanel';
import { glassPanel } from '@/shared/appChromeStyles';
import { announce } from '@/lib/announce';

/** One monitor's workspaces, as the indicator shows them. */
interface MonitorWorkspaces {
  id: string;
  name: string;
  primary: boolean;
  active: number;
  /** Workspaces with windows on them. */
  used: number[];
}

/** Which workspaces have windows on them. */
interface WorkspaceUsage {
  /** By monitor (work area id), in order. */
  used: Record<string, number[]>;
  /** Whether the scratchpad has any. */
  hasScratchpad: boolean;
}

/**
 * The workspaces with windows on them, as JSON: a string, so a window
 * moving within its workspace changes nothing and re-renders nobody.
 */
function usageKey(windows: WindowState[], areas: WorkArea[]): string {
  const used = new Map<string, Set<number>>();
  let hasScratchpad = false;
  for (const w of windows) {
    if (w.closing) continue;
    if (w.workspace === SCRATCHPAD) {
      hasScratchpad = true;
      continue;
    }
    const area = homeArea(areas, w);
    if (!area) continue;
    const set = used.get(area.id) ?? new Set<number>();
    set.add(w.workspace);
    used.set(area.id, set);
  }
  const usage: WorkspaceUsage = {
    used: Object.fromEntries([...used].map(([id, set]) => [id, [...set].sort((x, y) => x - y)])),
    hasScratchpad,
  };
  return JSON.stringify(usage);
}

/** Every monitor's workspaces, primary first. */
function useWorkspaces() {
  const active = useActiveWorkspaces();
  const scratchpad = useScratchpadArea();
  const areas = useWorkAreas();
  const { monitors } = useMonitors();
  const key = useWindowSelector((s) => usageKey(s.windows, areas));
  const { used, hasScratchpad } = JSON.parse(key) as WorkspaceUsage;
  const workspaces: MonitorWorkspaces[] = areas
    .map((a) => ({
      id: a.id,
      name: monitors.find((m) => m.id === a.id)?.name ?? 'Display',
      primary: a.primary,
      active: activeWorkspace(active, a.id),
      used: used[a.id] ?? [],
    }))
    .sort((a, b) => Number(b.primary) - Number(a.primary));
  return { workspaces, hasScratchpad, scratchpad };
}

/** A workspace's key, as on the keyboard: 10 is 0. */
const workspaceLabel = (n: number) => (n === 10 ? '0' : String(n));

/**
 * The workspaces and tiling item, Waybar style: the primary monitor's busy
 * workspaces as numbers, the one showing highlighted. It appears only once
 * someone has gone looking - tiling is on, or a window or monitor is on a
 * workspace besides the first - so anyone who never presses Super+2 never
 * sees it. Clicking it opens the way back out: the tiling switch, every
 * monitor's workspaces, and the keyboard shortcuts.
 */
export function WorkspacesMenuItem() {
  const { config } = useAppContext();
  const { workspaces: monitors, hasScratchpad, scratchpad } = useWorkspaces();
  const inUse = monitors.some((m) => m.active !== 1 || m.used.some((n) => n !== 1));
  if (!config.tilingEnabled && !inUse && !hasScratchpad && !scratchpad) return null;
  return <WorkspacesButton tiling={config.tilingEnabled} monitorsKey={JSON.stringify(monitors)} hasScratchpad={hasScratchpad} scratchpad={scratchpad} />;
}

const WorkspacesButton = memo(function WorkspacesButton({
  tiling,
  monitorsKey,
  hasScratchpad,
  scratchpad,
}: {
  tiling: boolean;
  /** The monitors' workspaces, serialized so the memo compares by value. */
  monitorsKey: string;
  hasScratchpad: boolean;
  scratchpad: string | null;
}) {
  const monitors = JSON.parse(monitorsKey) as MonitorWorkspaces[];
  const primary = monitors[0];
  const shown = primary ? [...new Set([...primary.used, primary.active])].sort((a, b) => a - b) : [];
  const label = `Workspace ${primary?.active ?? 1}${tiling ? ', tiling' : ''}${scratchpad ? ', scratchpad open' : ''}`;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          aria-label={label}
          title={label}
          className="h-7 gap-1 rounded-md px-1.5 text-foreground/90 hover:bg-foreground/10 hover:text-foreground"
        >
          {tiling && <LayoutDashboard className="size-4" aria-hidden />}
          {(hasScratchpad || scratchpad) && <Layers className={cn('size-4', scratchpad ? 'text-ink-accent' : 'text-foreground/70')} aria-hidden />}
          <span className="flex items-center gap-0.5" aria-hidden>
            {shown.map((n) => (
              <span
                key={n}
                className={cn(
                  'grid h-5 min-w-5 place-items-center rounded px-1 text-xs tabular-nums',
                  n === primary?.active ? 'bg-foreground/85 font-semibold text-background' : 'text-foreground/70',
                )}
              >
                {workspaceLabel(n)}
              </span>
            ))}
          </span>
        </Button>
      </PopoverTrigger>
      <BarPopoverContent align="end" className="w-80 p-0">
        <WorkspacesPopoverBody tiling={tiling} monitors={monitors} scratchpad={scratchpad} />
      </BarPopoverContent>
    </Popover>
  );
});

function WorkspacesPopoverBody({ tiling, monitors, scratchpad }: {
  tiling: boolean;
  monitors: MonitorWorkspaces[];
  scratchpad: string | null;
}) {
  const { updateConfig } = useAppContext();
  const { open, showWorkspace, toggleScratchpad } = useWindowActions();

  return (
    <div className="flex flex-col">
      <div className={cn(trayRuleBottom, 'flex items-center gap-3 px-4 pt-4 pb-3')}>
        <LayoutDashboard
          className={cn('size-5 shrink-0', tiling ? 'text-foreground' : 'text-muted-foreground')}
          aria-hidden
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className={trayTitle}>Tiling</span>
          <span className="text-xs text-muted-foreground">
            Windows share the screen instead of overlapping.
          </span>
        </div>
        <Switch
          aria-label="Tiling"
          checked={tiling}
          onCheckedChange={(checked) => updateConfig((current) => ({ ...current, tilingEnabled: checked }))}
        />
      </div>

      <div className="flex flex-col gap-3 px-3 py-3">
        {monitors.map((m) => (
          <div key={m.id} className="flex flex-col gap-1.5">
            <span className="text-xs text-muted-foreground">
              {monitors.length > 1 ? `Workspaces on ${m.name}` : 'Workspaces'}
            </span>
            <div className="grid grid-cols-10 gap-1">
              {Array.from({ length: WORKSPACE_COUNT }, (_, i) => i + 1).map((n) => {
                const current = n === m.active;
                const busy = m.used.includes(n);
                return (
                  <button
                    key={n}
                    type="button"
                    aria-label={`Workspace ${n}${busy ? ', has windows' : ''}`}
                    aria-pressed={current}
                    onClick={() => showWorkspace(n, m.id)}
                    className={cn(
                      'relative grid h-7 place-items-center rounded-md text-xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      current
                        ? 'bg-pigment clay-pigment font-semibold text-primary-foreground'
                        : busy
                          ? 'bg-foreground/10 text-foreground hover:bg-foreground/15'
                          : 'text-muted-foreground hover:bg-foreground/10 hover:text-foreground',
                    )}
                  >
                    {workspaceLabel(n)}
                  </button>
                );
              })}
            </div>
            <PopoverClose asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="self-start"
                onClick={() => toggleScratchpad(m.id)}
              >
                <Layers aria-hidden />
                {scratchpad === m.id ? 'Hide scratchpad' : 'Show scratchpad'}
              </Button>
            </PopoverClose>
          </div>
        ))}
      </div>

      <footer className={trayFooter}>
        <PopoverClose asChild>
          <Button
            variant="ghost"
            size="sm"
            className={trayFooterButton}
            onClick={() => open('settings', { section: 'windows' })}
          >
            <Keyboard aria-hidden />
            Keyboard shortcuts
          </Button>
        </PopoverClose>
      </footer>
    </div>
  );
}

/** How long the workspace number stays up after a switch. */
const OSD_MS = 900;

/**
 * The workspace number, big in the middle of a monitor for a moment when it
 * switches workspace: monitors besides the primary have no menu bar to say
 * so. Positioned in the primary monitor's layer, like the other OSDs.
 */
export function WorkspaceOsd() {
  const active = useActiveWorkspaces();
  const { monitors, primary } = useMonitors();
  const [shown, setShown] = useState<{ monitor: string; n: number; key: number } | null>(null);
  const prev = useRef(active);

  useEffect(() => {
    const before = prev.current;
    prev.current = active;
    const changed = Object.keys(active).find((id) => activeWorkspace(active, id) !== activeWorkspace(before, id));
    if (!changed) return;
    const n = activeWorkspace(active, changed);
    setShown({ monitor: changed, n, key: Date.now() });
    announce(`Workspace ${n}`);
    const timer = window.setTimeout(() => setShown(null), OSD_MS);
    return () => window.clearTimeout(timer);
  }, [active]);

  const monitor = shown ? monitors.find((m) => m.id === shown.monitor) : undefined;
  if (!shown || !monitor) return null;
  return (
    <div
      aria-hidden
      className="pointer-events-none z-[9500] grid place-items-center"
      style={rectStyle({ ...monitor, x: monitor.x - primary.x, y: monitor.y - primary.y })}
    >
      <div
        key={shown.key}
        className={cn(glassPanel, 'grid size-28 place-items-center text-5xl font-semibold tabular-nums text-foreground motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-90 motion-safe:animation-duration-150')}
      >
        {workspaceLabel(shown.n)}
      </div>
    </div>
  );
}

import { Fragment, useId, useState, type DragEvent } from 'react';
import {
  AlignCenter, AlignEndHorizontal, AlignLeft, AlignRight, AlignStartHorizontal,
  AppWindow, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, BatteryMedium, Bluetooth, Bot, ChevronDown, CircleUser,
  Clock, Clapperboard, EyeOff, Grid2X2, Inbox, Keyboard, LayoutGrid, Menu, MonitorUp, Radio, RotateCcw,
  ScreenShare, Sun, Volume2, Wifi, type LucideIcon,
} from 'lucide-react';
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PillButton } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { SettingsSubHeading } from '@/shared/settingsSection';
import { useAppContext } from '@/hooks/useAppContext';
import { announce } from '@/lib/announce';
import {
  barItemLabel, BARS, canHideBarItem, moveBarItem, resetBarLayout,
  TASKBAR_ALIGNMENTS, TASKBAR_ITEM_POSITIONS, type BarItem, type BarLayoutField, type TaskbarItemPosition,
} from '@/lib/taskbarItems';
import { isTaskbarVertical } from '@/lib/taskbarStyles';
import { cn } from '@/lib/utils';

type DropSlot = { position: TaskbarItemPosition; before?: BarItem };

const ITEM_ICONS: Record<Exclude<BarItem, 'start'>, LucideIcon> = {
  apps: AppWindow,
  launcher: LayoutGrid,
  'app-menus': Menu,
  recording: Radio,
  studio: Clapperboard,
  'screen-share': ScreenShare,
  workspaces: Grid2X2,
  tray: Inbox,
  assistant: Bot,
  keyboard: Keyboard,
  airplay: MonitorUp,
  brightness: Sun,
  volume: Volume2,
  battery: BatteryMedium,
  bluetooth: Bluetooth,
  wifi: Wifi,
  account: CircleUser,
  clock: Clock,
};

const TILE_LABELS: Partial<Record<BarItem, string>> = {
  start: 'Start',
  apps: 'Apps',
  launcher: 'Apps',
  'app-menus': 'App menus',
  workspaces: 'Workspaces',
  clock: 'Clock',
};

export function BarLayoutEditor({ field }: { field: BarLayoutField }) {
  const { config, updateConfig } = useAppContext();
  const taskbar = field === 'taskbarLayout';
  const defaultLayout = BARS[field].defaults;
  const layout = config[field];
  const vertical = taskbar && isTaskbarVertical(config.taskbarPosition);
  const labels = { start: vertical ? 'Top' : 'Left', center: 'Center', end: vertical ? 'Bottom' : 'Right', hidden: 'Hidden' };
  const groupIcons = {
    start: vertical ? AlignStartHorizontal : AlignLeft,
    center: AlignCenter,
    end: vertical ? AlignEndHorizontal : AlignRight,
    hidden: EyeOff,
  };
  const editorId = useId();
  const heading = `${editorId}-heading`;
  const [dragged, setDragged] = useState<BarItem | null>(null);
  const [slot, setSlot] = useState<DropSlot | null>(null);

  function move(item: BarItem, { position, before }: DropSlot, returnFocus = false) {
    updateConfig((current) => {
      const currentLayout = current[field] ?? defaultLayout;
      const next = moveBarItem<BarItem>(currentLayout, item, position, before);
      return next === currentLayout ? current : { ...current, [field]: next };
    });
    if (returnFocus) {
      requestAnimationFrame(() => {
        document.getElementById(editorId)?.querySelector<HTMLElement>(`[data-taskbar-layout-item="${item}"] button`)?.focus();
      });
    }
    const neighbor = before && before !== item ? `, before ${barItemLabel(before)}` : '';
    announce(`${barItemLabel(item)}: ${labels[position]}${neighbor}`);
  }

  function clearDrag() {
    setDragged(null);
    setSlot(null);
  }

  function dropSlot(event: DragEvent<HTMLElement>, position: TaskbarItemPosition): DropSlot {
    const tiles = event.currentTarget.querySelectorAll<HTMLElement>('[data-taskbar-layout-item]');
    for (const tile of tiles) {
      if (tile.dataset.taskbarLayoutItem === dragged) continue;
      const rect = tile.getBoundingClientRect();
      if (event.clientY < rect.top || (event.clientY < rect.bottom && event.clientX < rect.left + rect.width / 2)) {
        return { position, before: tile.dataset.taskbarLayoutItem as BarItem };
      }
    }
    return { position };
  }

  function renderGroup(position: TaskbarItemPosition) {
    const items = layout[position];
    const label = labels[position];
    const GroupIcon = groupIcons[position];
    const active = slot?.position === position;
    const hidden = position === 'hidden';
    const last = items.at(-1) === dragged ? items.at(-2) : items.at(-1);
    return (
      <section
        key={position}
        aria-label={label}
        data-taskbar-layout-group={position}
        className={cn(
          'grid min-h-14 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-2 p-2 @sm:grid-cols-[5.5rem_minmax(0,1fr)] @sm:px-3',
          hidden && 'rounded-xl border border-dashed border-border/80',
          active && 'bg-selected',
        )}
        onDragOver={(event) => {
          if (!dragged || (hidden && !canHideBarItem(field, dragged))) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = 'move';
          const target = dropSlot(event, position);
          setSlot((current) => current?.position === position && current.before === target.before ? current : target);
        }}
        onDrop={(event) => {
          if (!dragged || (hidden && !canHideBarItem(field, dragged))) return;
          event.preventDefault();
          move(dragged, dropSlot(event, position));
          clearDrag();
        }}
        onDragLeave={(event) => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
            setSlot((current) => current?.position === position ? null : current);
          }
        }}
      >
        <h4 className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground">
          <GroupIcon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />
          {label}
        </h4>
        <ol className={cn(
          'flex min-w-0 flex-wrap items-center gap-2',
          position === 'center' && 'justify-center',
          position === 'end' && 'justify-end',
        )}>
          {items.map((item, index) => {
            const name = barItemLabel(item);
            const ItemIcon = item === 'start' ? null : ITEM_ICONS[item];
            // Hidden has no order to change, and what a bar keeps shown has no Hide.
            const reorder = hidden ? [] : [
              { label: 'Move earlier', icon: vertical ? ArrowUp : ArrowLeft, disabled: index === 0, target: { position, before: items[index - 1] } },
              { label: 'Move later', icon: vertical ? ArrowDown : ArrowRight, disabled: index === items.length - 1, target: { position, before: items[index + 2] } },
            ];
            const actions = [
              ...reorder,
              ...TASKBAR_ITEM_POSITIONS.filter((group) => group !== position && (group !== 'hidden' || canHideBarItem(field, item))).map((group) => ({
                label: group === 'hidden' ? 'Hide' : `Move to ${labels[group]}`,
                icon: group === 'hidden' ? EyeOff : undefined,
                disabled: false,
                target: { position: group },
              })),
            ];
            const menuItems = (Item: typeof DropdownMenuItem | typeof ContextMenuItem, Separator: typeof DropdownMenuSeparator) =>
              actions.map(({ label, icon: Icon, disabled, target }, actionIndex) => (
                <Fragment key={label}>
                  {actionIndex > 0 && actionIndex === reorder.length && <Separator />}
                  <Item disabled={disabled} onSelect={() => move(item, target, true)}>
                    {Icon && <Icon aria-hidden />}
                    {label}
                  </Item>
                </Fragment>
              ));
            return (
              <ContextMenu key={item}>
                <ContextMenuTrigger asChild>
                  <li
                    data-taskbar-layout-item={item}
                    className={cn(
                      'relative flex h-9 max-w-full items-stretch rounded-lg bg-background text-foreground select-none clay hover:bg-foreground/[0.07]',
                      active && slot.before === item && 'before:pointer-events-none before:absolute before:inset-y-0 before:-left-1.5 before:w-0.5 before:rounded-full before:bg-ring',
                      active && !slot.before && last === item && 'after:pointer-events-none after:absolute after:inset-y-0 after:-right-1.5 after:w-0.5 after:rounded-full after:bg-ring',
                      dragged === item && 'opacity-50',
                    )}
                  >
                    <span
                      aria-hidden
                      draggable
                      title={name}
                      className="flex min-w-0 cursor-grab items-center gap-1.5 pr-0.5 pl-2.5 active:cursor-grabbing"
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move';
                        event.dataTransfer.setData('application/x-din-taskbar-item', item);
                        setDragged(item);
                      }}
                      onDragEnd={clearDrag}
                    >
                      {ItemIcon
                        ? <ItemIcon className="pointer-events-none size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} />
                        : <img src="/din-logo.svg" alt="" draggable={false} className="pointer-events-none h-4.5 w-5 shrink-0 object-contain" />}
                      {TILE_LABELS[item] && <span className="pointer-events-none truncate text-xs font-medium">{TILE_LABELS[item]}</span>}
                    </span>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          aria-label={`Move ${name}`}
                          title={name}
                          className={cn('grid w-6 shrink-0 place-items-center rounded-r-lg text-muted-foreground hover:bg-foreground/[0.07] hover:text-foreground', focusRing)}
                        >
                          <ChevronDown className="size-3" strokeWidth={2} aria-hidden />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="start" className="z-[10000] w-40" onContextMenu={(event) => event.stopPropagation()}>
                        <DropdownMenuLabel>{name}</DropdownMenuLabel>
                        {menuItems(DropdownMenuItem, DropdownMenuSeparator)}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </li>
                </ContextMenuTrigger>
                <ContextMenuContent className="z-[10000]">
                  {menuItems(ContextMenuItem, ContextMenuSeparator)}
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
          {items.length === 0 && (
            <li className="flex h-9 items-center rounded-md border border-dashed border-border/80 px-2.5 text-xs text-muted-foreground">
              {hidden && !dragged ? 'Nothing hidden' : 'Drop items here'}
            </li>
          )}
        </ol>
      </section>
    );
  }

  return (
    <section id={editorId} aria-labelledby={heading} className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 space-y-1">
          <SettingsSubHeading id={heading}>{taskbar ? 'Taskbar layout' : 'Menu bar layout'}</SettingsSubHeading>
          <p className="px-1 text-xs text-muted-foreground">Drag to rearrange. Drop an item in Hidden to remove it.</p>
        </div>
        <PillButton
          size="sm"
          disabled={TASKBAR_ITEM_POSITIONS.every((position) =>
            layout[position].join(',') === defaultLayout[position].join(','))}
          onClick={() => updateConfig((current) => resetBarLayout(current, field))}
        >
          <RotateCcw aria-hidden />
          Reset layout
        </PillButton>
      </div>
      <div className="divide-y divide-border/60 rounded-xl border border-border/70 bg-foreground/[0.035] [&>section:first-child]:rounded-t-xl [&>section:last-child]:rounded-b-xl">
        {TASKBAR_ALIGNMENTS.map(renderGroup)}
      </div>
      {renderGroup('hidden')}
    </section>
  );
}

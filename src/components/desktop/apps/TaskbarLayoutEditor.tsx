import { useId, useState, type DragEvent } from 'react';
import { ArrowDown, ArrowUp, EyeOff, GripVertical, MoreHorizontal } from 'lucide-react';
import {
  ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ToolButton } from '@/shared/appChrome';
import { Button } from '@/components/ui/button';
import { useAppContext } from '@/hooks/useAppContext';
import { announce } from '@/lib/announce';
import {
  DEFAULT_TASKBAR_LAYOUT, moveTaskbarItem, resetTaskbarLayout, TASKBAR_ITEMS, TASKBAR_ITEM_POSITIONS,
  type TaskbarItem, type TaskbarItemPosition,
} from '@/lib/taskbarItems';
import { isTaskbarVertical } from '@/lib/taskbarStyles';
import { cn } from '@/lib/utils';

type DropSlot = { position: TaskbarItemPosition; before?: TaskbarItem };

export function TaskbarLayoutEditor() {
  const { config, updateConfig } = useAppContext();
  const layout = config.taskbarLayout;
  const vertical = isTaskbarVertical(config.taskbarPosition);
  const labels = { start: vertical ? 'Top' : 'Left', center: 'Center', end: vertical ? 'Bottom' : 'Right', hidden: 'Hidden' };
  const editorId = useId();
  const heading = `${editorId}-heading`;
  const [dragged, setDragged] = useState<TaskbarItem | null>(null);
  const [slot, setSlot] = useState<DropSlot | null>(null);

  function move(item: TaskbarItem, { position, before }: DropSlot, returnFocus = false) {
    updateConfig((current) => {
      const currentLayout = current.taskbarLayout ?? DEFAULT_TASKBAR_LAYOUT;
      const next = moveTaskbarItem(currentLayout, item, position, before);
      return next === currentLayout ? current : { ...current, taskbarLayout: next };
    });
    if (returnFocus) {
      requestAnimationFrame(() => {
        document.getElementById(editorId)?.querySelector<HTMLElement>(`[data-taskbar-layout-item="${item}"] button`)?.focus();
      });
    }
    const neighbor = before && before !== item ? `, before ${TASKBAR_ITEMS[before].label}` : '';
    announce(`${TASKBAR_ITEMS[item].label}: ${labels[position]}${neighbor}`);
  }

  function clearDrag() {
    setDragged(null);
    setSlot(null);
  }

  function dropHandlers(target: DropSlot) {
    return {
      onDragOver: (event: DragEvent) => {
        if (!dragged) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        setSlot((current) => current?.position === target.position && current.before === target.before ? current : target);
      },
      onDrop: (event: DragEvent) => {
        if (!dragged) return;
        event.preventDefault();
        event.stopPropagation();
        move(dragged, target);
        clearDrag();
      },
    };
  }

  return (
    <section id={editorId} aria-labelledby={heading} className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={heading} className="text-sm font-semibold">Taskbar layout</h3>
        <Button
          variant="ghost"
          size="sm"
          disabled={TASKBAR_ITEM_POSITIONS.every((position) =>
            layout[position].join(',') === DEFAULT_TASKBAR_LAYOUT[position].join(','))}
          onClick={() => updateConfig(resetTaskbarLayout)}
        >
          Restore defaults
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        Drag items to change their order or move them between groups. Drop an item in Hidden to take it off the taskbar.
      </p>
      <div className="grid items-start gap-2 @sm:grid-cols-2 @xl:grid-cols-3 @2xl:grid-cols-4">
        {TASKBAR_ITEM_POSITIONS.map((position) => {
          const items = layout[position];
          const label = labels[position];
          const active = slot?.position === position;
          return (
            <section
              key={position}
              aria-label={label}
              data-taskbar-layout-group={position}
              className={cn(
                'min-w-0 rounded-xl bg-foreground/4 p-2 ring-1 ring-border/60 ring-inset',
                active && 'ring-ring/70',
                position === 'hidden' && '@xl:col-span-3 @2xl:col-span-1',
              )}
              {...dropHandlers({ position })}
              onDragLeave={(event) => {
                if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
                  setSlot((current) => current?.position === position ? null : current);
                }
              }}
            >
              <h4 className="flex items-center gap-1.5 px-2 py-1 text-xs font-semibold text-muted-foreground">
                {position === 'hidden' && <EyeOff className="size-3.5" aria-hidden />}
                {label}
              </h4>
              <ol className={cn(position === 'hidden' && '@xl:grid @xl:grid-cols-3 @xl:gap-x-2 @2xl:block')}>
                {items.map((item, index) => {
                  const name = TASKBAR_ITEMS[item].label;
                  const actions = [
                    { label: 'Move up', icon: ArrowUp, disabled: index === 0, target: { position, before: items[index - 1] } },
                    { label: 'Move down', icon: ArrowDown, disabled: index === items.length - 1, target: { position, before: items[index + 2] } },
                    ...TASKBAR_ITEM_POSITIONS.filter((group) => group !== position).map((group) => ({
                      label: group === 'hidden' ? 'Hide' : `Move to ${labels[group]}`,
                      icon: group === 'hidden' ? EyeOff : undefined,
                      disabled: false,
                      target: { position: group },
                    })),
                  ];
                  const menuItems = (Item: typeof DropdownMenuItem | typeof ContextMenuItem, Separator: typeof DropdownMenuSeparator) =>
                    actions.map(({ label, icon: Icon, disabled, target }, actionIndex) => (
                      <div key={label} className="contents">
                        {actionIndex === 2 && <Separator />}
                        <Item disabled={disabled} onSelect={() => move(item, target, true)}>
                          {Icon && <Icon aria-hidden />}
                          {label}
                        </Item>
                      </div>
                    ));
                  const rowDrop = (event: DragEvent) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    const before = event.clientY < rect.top + rect.height / 2 ? item : items[index + 1];
                    return dropHandlers({ position, before });
                  };
                  return (
                    <ContextMenu key={item}>
                      <ContextMenuTrigger asChild>
                        <li
                          data-taskbar-layout-item={item}
                          onDragOver={(event) => rowDrop(event).onDragOver(event)}
                          onDrop={(event) => rowDrop(event).onDrop(event)}
                          className={cn(
                            'relative flex min-h-8 items-center gap-2 rounded-md pr-0.5 hover:bg-foreground/5',
                            active && slot.before === item && 'before:absolute before:inset-x-1 before:top-0 before:h-0.5 before:rounded-full before:bg-ring',
                            dragged === item && 'opacity-50',
                          )}
                        >
                          <span
                            aria-hidden
                            draggable
                            title={`Drag ${name}`}
                            className="grid size-8 shrink-0 cursor-grab place-items-center text-muted-foreground active:cursor-grabbing"
                            onDragStart={(event) => {
                              event.dataTransfer.effectAllowed = 'move';
                              event.dataTransfer.setData('application/x-din-taskbar-item', item);
                              setDragged(item);
                            }}
                            onDragEnd={clearDrag}
                          >
                            <GripVertical className="pointer-events-none size-4" />
                          </span>
                          <span className="min-w-0 flex-1 text-sm">{name}</span>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <ToolButton size="sm" label={`Move ${name}`}><MoreHorizontal aria-hidden /></ToolButton>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="z-[10000]" onContextMenu={(event) => event.stopPropagation()}>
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
              </ol>
              <div className={cn(
                'mx-1 rounded px-1 text-xs leading-8 text-muted-foreground',
                active && !slot.before && 'ring-1 ring-ring/70 ring-inset',
                items.length > 0 && !dragged && 'hidden',
              )}>
                {items.length > 0 ? 'Drop at end' : 'Drop items here'}
              </div>
            </section>
          );
        })}
      </div>
    </section>
  );
}

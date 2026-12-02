import type { AppConfig } from '@/contexts/AppContext';

export const TASKBAR_ALIGNMENTS = ['start', 'center', 'end'] as const;
export type TaskbarAlignment = (typeof TASKBAR_ALIGNMENTS)[number];
export const TASKBAR_ITEM_POSITIONS = [...TASKBAR_ALIGNMENTS, 'hidden'] as const;
export type TaskbarItemPosition = (typeof TASKBAR_ITEM_POSITIONS)[number];

// The catalog is in the original taskbar's display order.
export const TASKBAR_ITEMS = {
  start: { label: 'Start menu', alignment: 'start' },
  apps: { label: 'App buttons', alignment: 'start' },
  recording: { label: 'Screen recording', alignment: 'end' },
  studio: { label: 'Studio', alignment: 'end' },
  'screen-share': { label: 'Screen sharing', alignment: 'end' },
  workspaces: { label: 'Workspaces', alignment: 'end' },
  tray: { label: 'App tray icons', alignment: 'end' },
  assistant: { label: 'Assistant', alignment: 'end' },
  keyboard: { label: 'Keyboard', alignment: 'end' },
  airplay: { label: 'AirPlay', alignment: 'end' },
  brightness: { label: 'Brightness', alignment: 'end' },
  volume: { label: 'Volume', alignment: 'end' },
  battery: { label: 'Battery', alignment: 'end' },
  bluetooth: { label: 'Bluetooth', alignment: 'end' },
  wifi: { label: 'Wi-Fi', alignment: 'end' },
  account: { label: 'Account', alignment: 'end' },
  clock: { label: 'Clock', alignment: 'end' },
} as const satisfies Record<string, { label: string; alignment: TaskbarAlignment }>;

export type TaskbarItem = keyof typeof TASKBAR_ITEMS;
export type TaskbarLayout = Record<TaskbarItemPosition, readonly TaskbarItem[]>;
export const TASKBAR_ITEM_IDS = Object.keys(TASKBAR_ITEMS) as TaskbarItem[];

export function legacyTaskbarLayout(positions: Partial<Record<TaskbarItem, TaskbarItemPosition>>): TaskbarLayout {
  const grouped = Object.groupBy(TASKBAR_ITEM_IDS, (item) => positions[item] ?? TASKBAR_ITEMS[item].alignment);
  const start = grouped.start ?? [];
  // The old layout always put the app strip after the other items on the left.
  return {
    start: start.includes('apps') ? [...start.filter((item) => item !== 'apps'), 'apps'] : start,
    center: grouped.center ?? [],
    end: grouped.end ?? [],
    hidden: grouped.hidden ?? [],
  };
}

export const DEFAULT_TASKBAR_LAYOUT = legacyTaskbarLayout({});

export function taskbarItemPosition(layout: TaskbarLayout, item: TaskbarItem): TaskbarItemPosition {
  return TASKBAR_ITEM_POSITIONS.find((position) => layout[position].includes(item)) ?? TASKBAR_ITEMS[item].alignment;
}

export function moveTaskbarItem(layout: TaskbarLayout, item: TaskbarItem, to: TaskbarItemPosition, before?: TaskbarItem): TaskbarLayout {
  const from = taskbarItemPosition(layout, item);
  if (before === item) return layout;
  const destination = layout[to].filter((id) => id !== item);
  const index = before ? destination.indexOf(before) : destination.length;
  if (index < 0 || (from === to && layout[to][index] === item)) return layout;
  destination.splice(index, 0, item);
  return { ...layout, [from]: layout[from].filter((id) => id !== item), [to]: destination };
}

export function resetTaskbarItem(layout: TaskbarLayout, item: TaskbarItem): TaskbarLayout {
  const position = TASKBAR_ITEMS[item].alignment;
  const defaults = DEFAULT_TASKBAR_LAYOUT[position];
  const before = defaults.slice(defaults.indexOf(item) + 1).find((id) => layout[position].includes(id));
  return moveTaskbarItem(layout, item, position, before);
}

export function resetTaskbarLayout(config: Partial<AppConfig>): Partial<AppConfig> {
  const next = { ...config };
  delete next.taskbarLayout;
  return next;
}

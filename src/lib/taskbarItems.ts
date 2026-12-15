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
export type BarLayout<Item extends string> = Record<TaskbarItemPosition, readonly Item[]>;
export type TaskbarLayout = BarLayout<TaskbarItem>;
export const TASKBAR_ITEM_IDS = Object.keys(TASKBAR_ITEMS) as TaskbarItem[];

export type MenuBarItem = Exclude<TaskbarItem, 'start' | 'apps'> | 'launcher' | 'app-menus';
export type MenuBarLayout = BarLayout<MenuBarItem>;
export type BarItem = TaskbarItem | MenuBarItem;
export type BarLayoutField = 'taskbarLayout' | 'menuBarLayout';

export const DEFAULT_MENU_BAR_LAYOUT: MenuBarLayout = {
  start: ['launcher', 'app-menus'],
  center: ['clock'],
  end: ['recording', 'studio', 'screen-share', 'workspaces', 'tray', 'assistant',
    'keyboard', 'airplay', 'brightness', 'volume', 'battery', 'bluetooth', 'wifi', 'account'],
  hidden: [],
};
export const MENU_BAR_ITEM_IDS = Object.values(DEFAULT_MENU_BAR_LAYOUT).flat();

export function barItemLabel(item: BarItem): string {
  switch (item) {
    case 'launcher': return 'App launcher';
    case 'app-menus': return 'Application menus';
    default: return TASKBAR_ITEMS[item].label;
  }
}

export const DEFAULT_TASKBAR_LAYOUT: TaskbarLayout = {
  start: ['start', 'apps'],
  center: [],
  end: TASKBAR_ITEM_IDS.filter((item) => TASKBAR_ITEMS[item].alignment === 'end'),
  hidden: [],
};

/**
 * Each bar's items, its default layout, and what it never hides: the
 * taskbar's buttons are how its windows come back, and the menu bar's
 * account menu is its only way to lock, log out or shut down.
 */
export const BARS = {
  taskbarLayout: { ids: TASKBAR_ITEM_IDS, defaults: DEFAULT_TASKBAR_LAYOUT, alwaysShown: ['apps'] },
  menuBarLayout: { ids: MENU_BAR_ITEM_IDS, defaults: DEFAULT_MENU_BAR_LAYOUT, alwaysShown: ['account'] },
} as const satisfies Record<BarLayoutField, { ids: readonly BarItem[]; defaults: BarLayout<BarItem>; alwaysShown: readonly BarItem[] }>;

/** Whether a bar lets an item be hidden. */
export function canHideBarItem(field: BarLayoutField, item: BarItem): boolean {
  return !(BARS[field].alwaysShown as readonly BarItem[]).includes(item);
}

/**
 * A saved layout made whole for the items there are now: ones Din no longer
 * has, and repeats, are dropped; ones it didn't know of (an item added since)
 * go where the default layout has them, beside the same neighbours; and one a
 * bar never hides comes back to its default place. A layout saved before an
 * item came or went keeps the rest of the user's arrangement.
 */
export function normalizeBarLayout<Item extends string>(
  saved: Partial<Record<TaskbarItemPosition, readonly unknown[]>>,
  ids: readonly Item[],
  defaults: BarLayout<Item>,
  alwaysShown: readonly string[] = [],
): BarLayout<Item> {
  const known = new Set<unknown>(ids);
  const seen = new Set<unknown>();
  let layout = {} as BarLayout<Item>;
  for (const position of TASKBAR_ITEM_POSITIONS) {
    layout[position] = (saved[position] ?? []).filter((item): item is Item => {
      if (!known.has(item) || seen.has(item)) return false;
      if (position === 'hidden' && alwaysShown.includes(item as string)) return false;
      seen.add(item);
      return true;
    });
  }
  for (const position of TASKBAR_ITEM_POSITIONS) {
    for (const item of defaults[position]) {
      if (!seen.has(item)) layout = resetBarItem(layout, defaults, item);
    }
  }
  return layout;
}

export function barItemPosition<Item extends string>(layout: BarLayout<Item>, item: Item): TaskbarItemPosition {
  return TASKBAR_ITEM_POSITIONS.find((position) => layout[position].includes(item)) ?? 'hidden';
}

export function moveBarItem<Item extends string>(layout: BarLayout<Item>, item: Item, to: TaskbarItemPosition, before?: Item): BarLayout<Item> {
  const from = barItemPosition(layout, item);
  if (before === item) return layout;
  const destination = layout[to].filter((id) => id !== item);
  const index = before ? destination.indexOf(before) : destination.length;
  if (index < 0 || (from === to && layout[to][index] === item)) return layout;
  destination.splice(index, 0, item);
  return { ...layout, [from]: layout[from].filter((id) => id !== item), [to]: destination };
}

export function resetBarItem<Item extends string>(layout: BarLayout<Item>, defaultLayout: BarLayout<Item>, item: Item): BarLayout<Item> {
  const position = barItemPosition(defaultLayout, item);
  const defaults = defaultLayout[position];
  const before = defaults.slice(defaults.indexOf(item) + 1).find((id) => layout[position].includes(id));
  return moveBarItem(layout, item, position, before);
}

export function resetBarLayout(config: Partial<AppConfig>, field: BarLayoutField): Partial<AppConfig> {
  const next = { ...config };
  delete next[field];
  return next;
}

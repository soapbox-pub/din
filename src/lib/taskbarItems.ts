import type { AppConfig } from '@/contexts/AppContext';

export const TASKBAR_ALIGNMENTS = ['start', 'center', 'end'] as const;
export type TaskbarAlignment = (typeof TASKBAR_ALIGNMENTS)[number];

// The display order of the status indicators also sets their order in Settings.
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
export type TaskbarItemPositions = Partial<Record<TaskbarItem, TaskbarAlignment>>;
export const TASKBAR_ITEM_IDS = Object.keys(TASKBAR_ITEMS) as TaskbarItem[];

export function taskbarItemAlignment(positions: TaskbarItemPositions | undefined, item: TaskbarItem): TaskbarAlignment {
  return positions?.[item] ?? TASKBAR_ITEMS[item].alignment;
}

export function moveTaskbarItem(positions: TaskbarItemPositions | undefined, item: TaskbarItem, alignment: TaskbarAlignment) {
  const next = { ...positions };
  if (alignment === TASKBAR_ITEMS[item].alignment) delete next[item];
  else next[item] = alignment;
  return next;
}

export function resetTaskbarItems(config: Partial<AppConfig>): Partial<AppConfig> {
  const next = { ...config };
  delete next.taskbarItemPositions;
  return next;
}

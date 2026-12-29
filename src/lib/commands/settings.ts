import type { AppConfig } from '@/contexts/AppContext';
import { effectsFor } from '@/lib/effects';
import { COLOR_FILTERS } from '@/lib/accessibility';
import { CLICK_EFFECTS, TRAIL_EFFECTS } from '@/lib/cursorEffects';
import { getNotificationState, setDoNotDisturb } from '@/lib/notificationCenter';
import {
  barItemLabel, barItemPosition, canHideBarItem, DEFAULT_MENU_BAR_LAYOUT, DEFAULT_TASKBAR_LAYOUT, MENU_BAR_ITEM_IDS,
  moveBarItem, resetBarItem, resetBarLayout, TASKBAR_ALIGNMENTS, TASKBAR_ITEM_IDS, TASKBAR_ITEM_POSITIONS,
  type BarItem, type BarLayout, type BarLayoutField, type TaskbarItemPosition,
} from '@/lib/taskbarItems';
import { coerce } from './parse';
import { CommandError, type Area, type CommandContext, type Param } from './types';
import { command } from './util';

/**
 * `din settings`: Din's own preferences, by friendly keys, the way
 * `gsettings` does GNOME's. Each is what a switch or picker in Settings
 * changes. The system's (Wi-Fi, sound, the time zone…) have areas of their
 * own, which act rather than set.
 */

interface Setting {
  key: string;
  help: string;
  param: Omit<Param, 'name' | 'help' | 'positional'>;
  /** The AppConfig field it is, if it is one. */
  field?: keyof AppConfig;
  get?: (ctx: CommandContext) => unknown;
  set?: (ctx: CommandContext, value: unknown) => void;
  reset?: (ctx: CommandContext) => void;
  /** Values other than the choices it takes (an imported effect's id). */
  accepts?: (raw: string) => boolean;
}

const bool = { type: 'boolean' } as const;
const BAR_SETTINGS: { id: string; label: string; field: BarLayoutField; defaults: BarLayout<BarItem>; items: BarItem[] }[] = [
  { id: 'taskbar', label: 'taskbar', field: 'taskbarLayout', defaults: DEFAULT_TASKBAR_LAYOUT, items: TASKBAR_ITEM_IDS },
  { id: 'menu-bar', label: 'menu bar', field: 'menuBarLayout', defaults: DEFAULT_MENU_BAR_LAYOUT, items: MENU_BAR_ITEM_IDS },
];

const SETTINGS: Setting[] = [
  { key: 'appearance.theme', field: 'theme', help: 'Light, dark, or as the system prefers', param: { type: 'string', choices: ['light', 'dark', 'system'] } },
  { key: 'appearance.custom-theme', field: 'customThemeEnabled', help: 'Wear a custom theme of colors, fonts and a background', param: bool },
  { key: 'appearance.sync-profile-theme', field: 'syncProfileTheme', help: 'The custom theme is your profile theme, rather than this computer’s', param: bool },
  { key: 'appearance.glass', field: 'glass', help: 'Menus, panels and window frames of liquid or frosted glass (accessibility.reduce-transparency makes them solid)', param: { type: 'string', choices: ['liquid', 'frosted'] } },
  {
    key: 'appearance.effects', help: 'Windows, the Dock and menus animate and effects play (accessibility.reduce-motion, the other way round)', param: bool,
    get: (ctx) => !ctx.config.reduceMotion,
    set: (ctx, value) => ctx.updateConfig((current) => ({ ...current, reduceMotion: value !== true })),
  },
  { key: 'appearance.wobbly-windows', field: 'wobblyWindows', help: 'Windows wobble as they’re dragged', param: bool },
  { key: 'appearance.wobbly-pip', field: 'wobblyPip', help: 'Picture-in-Picture wobbles as it’s dragged on DinOS', param: bool },
  {
    key: 'appearance.minimize-effect', field: 'minimizeEffect', help: 'The effect windows minimize with',
    param: { type: 'string', choices: ['none', 'random', ...effectsFor('minimize').map((e) => e.id)] },
  },
  {
    key: 'appearance.close-effect', field: 'closeEffect', help: 'The effect windows close with',
    param: { type: 'string', choices: ['none', 'pop', 'random', ...effectsFor('close').map((e) => e.id)] },
  },
  {
    key: 'appearance.cursor-trail', field: 'cursorTrail', help: 'What the pointer leaves behind as it moves',
    param: { type: 'string', choices: ['none', ...TRAIL_EFFECTS.map((e) => e.id)] }, accepts: (raw) => raw.startsWith('cursorfx:'),
  },
  {
    key: 'appearance.cursor-click', field: 'cursorClick', help: 'What a click sets off',
    param: { type: 'string', choices: ['none', ...CLICK_EFFECTS.map((e) => e.id)] }, accepts: (raw) => raw.startsWith('cursorfx:'),
  },
  { key: 'appearance.cursor-theme-color', field: 'cursorThemeColor', help: 'Cursor effects take on the theme\'s color', param: bool },
  { key: 'appearance.show-mouse', field: 'cursorShowMouse', help: 'Super+Shift+K, or shaking the mouse, rings the pointer with light', param: bool },
  { key: 'appearance.shake-to-find', field: 'cursorShakeToFind', help: 'Shaking the mouse makes the pointer big for a moment', param: bool },
  { key: 'appearance.fire-paint', field: 'cursorFirePaint', help: 'Super+Shift and drag to draw in fire', param: bool },
  { key: 'appearance.water', field: 'cursorWater', help: 'Hold Super+Ctrl and move the mouse to stir the screen', param: bool },
  { key: 'appearance.power-mode', field: 'powerMode', help: 'Type a while without stopping and keystrokes throw sparks from the caret', param: bool },
  { key: 'appearance.power-mode-shake', field: 'powerModeShake', help: 'Power mode shakes the window being typed in', param: bool },
  {
    key: 'mouse.scroll-direction', field: 'mouseScrollDirection', help: 'Scrolling moves the page with the finger (natural), the way a wheel turns (traditional), or natural only where a finger slides (auto)',
    param: { type: 'string', choices: ['auto', 'natural', 'traditional'] },
  },
  { key: 'mouse.tracking-speed', field: 'mouseTrackingSpeed', help: 'How fast the pointer goes, from -1 to 1', param: { type: 'number', min: -1, max: 1 } },
  { key: 'mouse.scroll-speed', field: 'mouseScrollSpeed', help: 'How far a scroll goes (1 as it comes)', param: { type: 'number', min: 0.25, max: 4 } },
  { key: 'mouse.secondary-click', field: 'mouseSecondaryClick', help: 'The secondary click is the right button, the left one, or off', param: { type: 'string', choices: ['right', 'left', 'off'] } },
  { key: 'mouse.middle-click', field: 'mouseMiddleClick', help: 'A Magic Mouse’s middle clicks the middle button', param: bool },
  { key: 'mouse.swipe', field: 'mouseSwipe', help: 'Two fingers swiped sideways on a Magic Mouse go between pages, workspaces, or do nothing', param: { type: 'string', choices: ['pages', 'workspaces', 'off'] } },
  { key: 'mouse.touchpad-swipe', field: 'touchpadSwipe', help: 'Three fingers swiped sideways on a touchpad go to the workspace beside', param: bool },
  { key: 'windows.workspace-animation', field: 'workspaceAnimation', help: 'Going to another workspace, the windows slide across, fade, or just change', param: { type: 'string', choices: ['slide', 'fade', 'none'] } },
  { key: 'windows.tiling', field: 'tilingEnabled', help: 'Windows tile instead of floating', param: bool },
  { key: 'windows.focus-follows-pointer', field: 'focusFollowsPointer', help: 'While tiling, the window under the pointer takes the keyboard without a click', param: bool },
  { key: 'windows.gaps', field: 'tilingGap', help: 'Pixels between tiled windows', param: { type: 'integer', min: 0, max: 32 } },
  { key: 'windows.outer-gaps', field: 'tilingOuterGap', help: 'Pixels between tiled windows and the screen’s edges (as between them, until set)', param: { type: 'integer', min: 0, max: 32 }, get: (ctx) => ctx.config.tilingOuterGap ?? ctx.config.tilingGap },
  { key: 'sound.volume-feedback', field: 'volumeFeedback', help: 'The volume keys play a short tick at the new level as they turn it up or down', param: bool },
  { key: 'sound.startup-sound', field: 'startupSound', help: 'Din plays a chime as the desktop fades in when it starts', param: bool },
  { key: 'sound.pause-media', field: 'pauseMediaWhileRecording', help: 'What’s playing pauses while dictation or Record Audio listens, and plays again after', param: bool },
  { key: 'windows.reopen', field: 'restoreWindows', help: 'Din reopens your windows when it starts again', param: bool },
  { key: 'desktop.layout', field: 'desktopLayout', help: 'Menu bar and Dock, menu bar only, or taskbar', param: { type: 'string', choices: ['dock', 'menu-bar', 'taskbar'] } },
  { key: 'desktop.icons', field: 'desktopIcons', help: 'What’s in ~/Desktop shows as icons on the wallpaper', param: bool },
  { key: 'desktop.icon-size', field: 'desktopIconSize', help: 'How large desktop icons are', param: { type: 'string', choices: ['small', 'medium', 'large'] } },
  { key: 'dock.size', field: 'dockSize', help: 'The size of a Dock icon, in pixels', param: { type: 'integer', min: 32, max: 160 } },
  { key: 'dock.magnification', field: 'dockMagnification', help: 'Dock icons grow under the pointer', param: bool },
  { key: 'dock.magnification-scale', field: 'dockMagnificationScale', help: 'How much they grow (1.5 is half again)', param: { type: 'number', min: 1, max: 3 } },
  { key: 'dock.style', field: 'dockStyle', help: 'What the Dock sits on', param: { type: 'string', choices: ['none', 'modern', 'classic'] } },
  { key: 'dock.alignment', field: 'dockAlignment', help: 'Where the Dock sits along the bottom edge (start is left)', param: { type: 'string', choices: [...TASKBAR_ALIGNMENTS] } },
  { key: 'dock.show-running-apps', field: 'dockShowRunningApps', help: 'Show unpinned apps in the Dock while they are running', param: bool },
  { key: 'dock.all-workspaces', field: 'dockAllWorkspaces', help: 'The Dock and taskbar show the windows on every workspace, not only the ones on screen', param: bool },
  { key: 'taskbar.style', field: 'taskbarStyle', help: 'A tall taskbar (Windows 7) or a slim one (Windows Vista)', param: { type: 'string', choices: ['tall', 'slim'] } },
  { key: 'taskbar.position', field: 'taskbarPosition', help: 'The screen edge the taskbar runs along', param: { type: 'string', choices: ['bottom', 'top', 'left', 'right'] } },
  { key: 'taskbar.buttons', field: 'taskbarButtons', help: 'A taskbar button per app, its windows combined, or one per window', param: { type: 'string', choices: ['combine', 'separate'] } },
  ...BAR_SETTINGS.flatMap(({ id, label, field, defaults, items }) =>
    items.map((item): Setting => ({
      key: `${id}.items.${item}`,
      field,
      help: canHideBarItem(field, item)
        ? `Where ${barItemLabel(item).toLowerCase()} appears on the ${label}, or hidden`
        : `Where ${barItemLabel(item).toLowerCase()} appears on the ${label} (it can't be hidden)`,
      param: { type: 'string', choices: canHideBarItem(field, item) ? [...TASKBAR_ITEM_POSITIONS] : [...TASKBAR_ALIGNMENTS] },
      get: (ctx) => barItemPosition(ctx.config[field] ?? defaults, item),
      set: (ctx, value) => ctx.updateConfig((current) => {
        const layout = current[field] ?? defaults;
        const position = value as TaskbarItemPosition;
        if (barItemPosition(layout, item) === position) return current;
        return { ...current, [field]: moveBarItem(layout, item, position) };
      }),
      reset: (ctx) => ctx.updateConfig((current) => ({
        ...current,
        [field]: resetBarItem(current[field] ?? defaults, defaults, item),
      })),
    })),
  ),
  { key: 'display.zoom', field: 'zoomLevel', help: 'Scale everything on the desktop, in percent (reset for the display’s own); on DinOS each monitor has its own, din display set --zoom', param: { type: 'integer', min: 50, max: 200 } },
  { key: 'accessibility.reduce-motion', field: 'reduceMotion', help: 'Keep animation to what’s needed, in Din and its apps', param: bool },
  { key: 'accessibility.reduce-transparency', field: 'reduceTransparency', help: 'Solid panels, menus and windows instead of frosted glass (Themes’ Glass or Solid)', param: bool },
  { key: 'accessibility.increase-contrast', field: 'increaseContrast', help: 'Stronger borders, secondary text and focus rings; also reduces transparency', param: bool },
  { key: 'accessibility.text-size', field: 'textSize', help: 'Text size in percent, without zooming the rest', param: { type: 'integer', min: 100, max: 200 } },
  { key: 'accessibility.zoom-keys', field: 'screenZoomKeys', help: 'Super+Alt+8, = and - zoom the screen (DinOS)', param: bool },
  {
    key: 'accessibility.color-filter', field: 'colorFilter', help: 'A colour filter on the whole screen (DinOS)',
    param: { type: 'string', choices: [...COLOR_FILTERS] },
  },
  { key: 'accessibility.sticky-keys', field: 'stickyKeys', help: 'Modifiers pressed on their own stay down for the next key (DinOS)', param: bool },
  { key: 'accessibility.slow-keys', field: 'slowKeys', help: 'Keys only count once held a moment (DinOS)', param: bool },
  { key: 'accessibility.bounce-keys', field: 'bounceKeys', help: 'A key pressed again just after it came up is ignored (DinOS)', param: bool },
  { key: 'power.game-performance', field: 'gamePerformance', help: 'Performance power mode while a game is in full screen', param: bool },
  { key: 'datetime.clock-format', field: 'clockFormat', help: '12- or 24-hour time, or the locale’s', param: { type: 'string', choices: ['auto', '12', '24'] } },
  { key: 'datetime.show-date', field: 'clockShowDate', help: 'The menu bar shows the date beside the time', param: bool },
  { key: 'datetime.show-seconds', field: 'clockShowSeconds', help: 'The menu bar shows seconds', param: bool },
  { key: 'nostr.sync', field: 'syncToNostr', help: 'Sync Din’s settings and apps to your relays, encrypted', param: bool },
  { key: 'nostr.links-chooser', field: 'nostrLinkChooser', help: 'A nostr: link with no default app asks which app to open it in, rather than showing it in the Web Browser', param: bool },
  { key: 'nostr.app-blossom-servers', field: 'useAppBlossomServers', help: 'Upload to Din’s Blossom servers as well as yours', param: bool },
  { key: 'assistant.enabled', field: 'assistantEnabled', help: 'The Assistant is on', param: bool },
  { key: 'assistant.directory', field: 'assistantDirectory', help: 'The folder new conversations work in (empty for home)', param: { type: 'path' } },
  { key: 'assistant.colorful-replies', field: 'assistantColorfulReplies', help: 'Replies color their headings, code and links', param: bool },
  { key: 'assistant.browser-tabs', field: 'assistantBrowserTabs', help: 'The Assistant may see your Web Browser tabs and work in them (it always has the windows it opens itself)', param: bool },
  {
    key: 'assistant.speak-replies', field: 'assistantSpeakReplies', help: 'Read replies aloud: never, when you spoke the message (dictated), or always',
    param: { type: 'string', choices: ['never', 'dictated', 'always'] },
  },
  { key: 'assistant.voice', field: 'speechVoice', help: 'The voice Din speaks in (din speak --voices lists them; empty for the first)', param: { type: 'string' } },
  {
    key: 'phone.assistant-voice', field: 'phoneAssistantVoice', help: 'The voice the Assistant makes phone calls in: Din’s, or your own (mine), copied from the recording din phone voice --recording keeps',
    param: { type: 'string', choices: ['din', 'mine'] },
  },
  {
    key: 'phone.assistant-realtime', field: 'phoneAssistantRealtime',
    help: 'The Assistant’s calls go through OpenAI’s GPT-Live, which answers at once and stops when talked over, once OpenAI is connected with an API key (the call’s sound goes to OpenAI); off, they’re made on this computer',
    param: bool,
  },
  { key: 'phone.assistant-listen', field: 'phoneAssistantListen', help: 'Every call the Assistant makes plays on this computer from the start, both sides of it; the other side can’t hear you (din phone listen turns it on or off during one)', param: bool },
  { key: 'notifications.resource-alerts', field: 'resourceAlerts', help: 'The System Monitor warns when a program is slowing the computer down, and offers to stop it', param: bool },
  {
    key: 'notifications.do-not-disturb', help: 'Only urgent notifications pop up', param: bool,
    get: () => getNotificationState().doNotDisturb,
    set: (_ctx, value) => setDoNotDisturb(value === true),
  },
];

/**
 * AppConfig fields that aren't `din settings` keys, and why. The parity
 * test fails on a field in neither list.
 */
export const CONFIG_FIELDS_ELSEWHERE: Partial<Record<keyof AppConfig, string>> = {
  relayMetadata: 'din nostr relays',
  blossomServerMetadata: 'din nostr blossom',
  profileThemeMetadata: 'the profile theme itself, kept in step by the desktop',
  localTheme: 'the theme editor in Settings → Themes (not yet a command)',
  displayZoom: 'din display set <monitor> --zoom',
  hiddenBadges: 'din notifications hide-badge / show-badge',
  wmBindings: 'din shortcuts',
};

export const SETTING_FIELDS: (keyof AppConfig)[] = SETTINGS.flatMap((s) => (s.field ? [s.field] : []));

function find(key: string): Setting {
  const setting = SETTINGS.find((s) => s.key === key);
  if (!setting) throw new CommandError(`No setting ${key}; din settings list shows them`, 'usage');
  return setting;
}

function read(ctx: CommandContext, setting: Setting): unknown {
  if (setting.get) return setting.get(ctx);
  return setting.field ? ctx.config[setting.field] : undefined;
}

function shown(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return value === '' ? '""' : String(value);
}

const KEY: Param = { name: 'key', type: 'string', positional: true, help: 'The setting, e.g. appearance.theme' };

export const settingsArea: Area = {
  name: 'settings',
  summary: 'Din’s preferences: theme, effects, Dock or taskbar, tiling, accessibility, clock, sync…',
  commands: [
    command('settings', 'list', 'Every setting, with its value', [
      { name: 'prefix', type: 'string', positional: true, optional: true, help: 'Only those under it, e.g. dock' },
    ], (args, ctx) => {
      const prefix = args.optString('prefix');
      const rows = SETTINGS
        .filter((s) => !prefix || s.key === prefix || s.key.startsWith(`${prefix}.`))
        .map((s) => ({ key: s.key, value: read(ctx, s), about: s.help }));
      return {
        data: rows,
        text: rows.map((r) => `${r.key} = ${shown(r.value)}`).join('\n'),
      };
    }),
    command('settings', 'get', 'A setting’s value', [KEY], (args, ctx) => {
      const bar = BAR_SETTINGS.find(({ id }) => args.string('key') === `${id}.items`);
      if (bar) {
        const layout = ctx.config[bar.field] ?? bar.defaults;
        return { data: layout, text: TASKBAR_ITEM_POSITIONS.map((position) => `${position}: ${layout[position].join(', ')}`).join('\n') };
      }
      const value = read(ctx, find(args.string('key')));
      return { data: value, text: shown(value) };
    }),
    command('settings', 'describe', 'What a setting is, and the values it takes', [KEY], (args, ctx) => {
      const setting = find(args.string('key'));
      const { param } = setting;
      return {
        data: { key: setting.key, about: setting.help, value: read(ctx, setting), ...param },
        text: [
          `${setting.key}: ${setting.help}`,
          `value: ${shown(read(ctx, setting))}`,
          `takes: ${param.choices ? param.choices.join(', ') : param.type === 'boolean' ? 'on, off' : param.min !== undefined ? `${param.type} ${param.min} to ${param.max}` : param.type}`,
        ].join('\n'),
      };
    }),
    command('settings', 'set', 'Change a setting', [
      KEY,
      { name: 'value', type: 'string', positional: true, help: 'Its new value (on/off for a switch)' },
    ], (args, ctx) => {
      const setting = find(args.string('key'));
      const raw = args.string('value');
      const value = setting.accepts?.(raw) ? raw : coerce({ ...setting.param, name: setting.key, help: setting.help, positional: true }, raw, ctx.cwd);
      if (setting.set) setting.set(ctx, value);
      else if (setting.field) {
        const field = setting.field;
        ctx.updateConfig((current) => ({ ...current, [field]: value }));
      }
      return { data: value, text: `${setting.key} = ${shown(value)}` };
    }),
    ...BAR_SETTINGS.map(({ id, label, field, defaults, items }) => command('settings', `move-${id}-item`, `Move or reorder an item on the ${label}`, [
      { name: 'item', type: 'string', positional: true, choices: items, help: 'The item to move' },
      { name: 'position', type: 'string', positional: true, choices: [...TASKBAR_ITEM_POSITIONS], help: 'The destination group' },
      { name: 'before', type: 'string', optional: true, choices: items, help: 'Insert before this item in the destination group. Omit to put it last' },
    ], (args, ctx) => {
      const item = args.string('item') as BarItem;
      const position = args.string('position') as TaskbarItemPosition;
      const before = args.optString('before') as BarItem | undefined;
      const currentLayout: BarLayout<BarItem> = ctx.config[field] ?? defaults;
      if (position === 'hidden' && !canHideBarItem(field, item)) {
        throw new CommandError(`The ${label}'s ${barItemLabel(item).toLowerCase()} can't be hidden`, 'usage');
      }
      if (before && !currentLayout[position].includes(before)) {
        throw new CommandError(`${before} is not in the ${position} group`, 'usage');
      }
      ctx.updateConfig((current) => ({
        ...current,
        [field]: moveBarItem(current[field] ?? defaults, item, position, before),
      }));
    })),
    command('settings', 'reset', 'Put a setting back to its default', [KEY], (args, ctx) => {
      const key = args.string('key');
      const bar = BAR_SETTINGS.find(({ id }) => key === `${id}.items`);
      if (bar) {
        ctx.updateConfig((current) => resetBarLayout(current, bar.field));
        return;
      }
      const setting = find(key);
      if (setting.reset) setting.reset(ctx);
      else if (setting.field) {
        const field = setting.field;
        ctx.updateConfig((current) => {
          const next = { ...current };
          delete next[field];
          return next;
        });
      } else if (setting.key === 'appearance.effects') {
        ctx.updateConfig((current) => {
          const next = { ...current };
          delete next.reduceMotion;
          return next;
        });
      } else if (setting.key === 'notifications.do-not-disturb') {
        setDoNotDisturb(false);
      }
    }),
  ],
};

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { AppConfigSchema } from '@/lib/appConfigSchema';
import { DEFAULT_MENU_BAR_LAYOUT, DEFAULT_TASKBAR_LAYOUT } from '@/lib/taskbarItems';
import type { AppConfig } from '@/contexts/AppContext';
import { AREAS, SECTION_AREAS, runCommandLine, runStructured } from './index';
import { CONFIG_FIELDS_ELSEWHERE, SETTING_FIELDS } from './settings';
import type { CommandContext } from './types';

/** What Din reads back from local storage. */
const stored = (value: unknown) => AppConfigSchema.partial().parse(value);

function context(config: Partial<AppConfig> = {}): CommandContext & { config: AppConfig } {
  const ctx = {
    config: { tilingGap: 8, dockSize: 64, theme: 'light', ...config } as AppConfig,
    updateConfig: vi.fn((updater: (current: Partial<AppConfig>) => Partial<AppConfig>) => {
      ctx.config = updater(ctx.config) as AppConfig;
    }),
    windows: [],
    actions: {} as CommandContext['actions'],
    apps: {} as CommandContext['apps'],
    setAppPinned: vi.fn(),
    replacePin: vi.fn(),
    widgets: {} as CommandContext['widgets'],
    desktopIcons: {} as CommandContext['desktopIcons'],
    workspaces: {},
    monitors: [],
    pubkey: undefined,
    publish: vi.fn(),
    upload: vi.fn(async () => []),
    query: vi.fn(async () => []),
    openUrl: vi.fn(),
    confirm: vi.fn(async () => false),
    cwd: '/home/din',
  };
  return ctx;
}

describe('the din command covers Din', () => {
  it('has an area, or a reason, for every Settings section', () => {
    const source = readFileSync('src/lib/settingsSections.ts', 'utf8');
    const union = /type SectionId =([^;]+);/.exec(source)?.[1] ?? '';
    const sections = [...union.matchAll(/'([a-z-]+)'/g)].map((m) => m[1]);
    expect(sections.length).toBeGreaterThan(10);
    for (const section of sections) {
      const area = SECTION_AREAS[section];
      expect(area, `Settings → ${section} has no din command area`).toBeDefined();
      if (typeof area === 'string') expect(AREAS.some((a) => a.name === area), `no area ${area}`).toBe(true);
    }
  });

  it('has a setting, or a reason, for every AppConfig field', () => {
    for (const field of Object.keys(AppConfigSchema.shape)) {
      const covered = SETTING_FIELDS.includes(field as keyof AppConfig) || field in CONFIG_FIELDS_ELSEWHERE;
      expect(covered, `AppConfig.${field} isn't a din setting`).toBe(true);
    }
  });

  it('names each command once, with unique params', () => {
    const paths = AREAS.flatMap((area) => area.commands.map((c) => c.path.join(' ')));
    expect(new Set(paths).size).toBe(paths.length);
    for (const area of AREAS) {
      expect(area.commands.filter((c) => c.bare).length).toBeLessThanOrEqual(1);
      for (const command of area.commands) {
        expect(command.path[0]).toBe(area.name);
        const names = command.params.map((p) => p.name);
        expect(new Set(names).size).toBe(names.length);
      }
    }
  });
});

describe('runCommandLine', () => {
  it('sets and reads a setting', async () => {
    const ctx = context();
    expect(await runCommandLine(['settings', 'set', 'dock.size', '80'], ctx)).toMatchObject({ ok: true, data: 80 });
    expect(ctx.config.dockSize).toBe(80);
    expect(await runCommandLine(['settings', 'get', 'windows.tiling'], context({ tilingEnabled: true }))).toMatchObject({ ok: true, text: 'on' });
    expect(await runCommandLine(['settings', 'set', 'windows.tiling', 'off'], ctx)).toMatchObject({ ok: true });
    expect(ctx.config.tilingEnabled).toBe(false);
  });

  it('moves, hides, and resets taskbar items independently', async () => {
    const ctx = context(stored({ taskbarLayout: { start: ['start', 'workspaces', 'apps'], hidden: ['wifi'] } }));
    expect(ctx.config.taskbarLayout.start).toEqual(['start', 'workspaces', 'apps']);
    expect(ctx.config.taskbarLayout.hidden).toEqual(['wifi']);
    expect(await runCommandLine(['settings', 'get', 'taskbar.items.clock'], ctx)).toMatchObject({ ok: true, data: 'end' });
    expect(await runCommandLine(['settings', 'set', 'taskbar.items.clock', 'center'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'move-taskbar-item', 'apps', 'center', '--before', 'clock'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'move-taskbar-item', 'clock', 'center', '--before', 'apps'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'get', 'taskbar.items'], ctx)).toMatchObject({ ok: true, data: { center: ['clock', 'apps'] } });
    expect(await runCommandLine(['settings', 'move-taskbar-item', 'clock', 'center', '--before', 'workspaces'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'set', 'taskbar.items.clock', 'hidden'], ctx)).toMatchObject({ ok: true });
    const persisted = stored(JSON.parse(JSON.stringify(ctx.config)));
    expect(persisted.taskbarLayout).toMatchObject({ start: ['start', 'workspaces'], center: ['apps'], hidden: ['wifi', 'clock'] });
    expect(await runCommandLine(['settings', 'get', 'taskbar.items.clock'], ctx)).toMatchObject({ ok: true, data: 'hidden' });
    expect(await runCommandLine(['settings', 'reset', 'taskbar.items.clock'], ctx)).toMatchObject({ ok: true });
    expect(ctx.config.taskbarLayout.hidden).toEqual(['wifi']);
    expect(await runCommandLine(['settings', 'get', 'taskbar.items.clock'], ctx)).toMatchObject({ ok: true, data: 'end' });
    expect(await runCommandLine(['settings', 'reset', 'taskbar.items'], ctx)).toMatchObject({ ok: true });
    expect(ctx.config.taskbarLayout).toBeUndefined();
    expect(await runCommandLine(['settings', 'get', 'taskbar.items.workspaces'], ctx)).toMatchObject({ ok: true, data: 'end' });
  });

  it('keeps a saved layout when items come and go', () => {
    const { taskbarLayout, menuBarLayout } = stored({
      // Saved before an item was dropped (an unknown id) and with one twice;
      // the clock and the battery came after it was saved.
      taskbarLayout: {
        start: ['start', 'clock-old', 'apps'],
        center: ['workspaces'],
        end: ['recording', 'studio', 'screen-share', 'tray', 'assistant', 'keyboard', 'airplay', 'brightness', 'volume', 'bluetooth', 'wifi', 'account', 'workspaces'],
        hidden: ['wifi'],
      },
      menuBarLayout: { ...DEFAULT_MENU_BAR_LAYOUT, end: DEFAULT_MENU_BAR_LAYOUT.end.filter((item) => item !== 'account'), hidden: ['account'] },
    });
    expect(taskbarLayout).toEqual({
      start: ['start', 'apps'],
      center: ['workspaces'],
      end: ['recording', 'studio', 'screen-share', 'tray', 'assistant', 'keyboard', 'airplay', 'brightness', 'volume', 'battery', 'bluetooth', 'wifi', 'account', 'clock'],
      hidden: [],
    });
    // The menu bar never hides its account menu, and the taskbar its buttons.
    expect(menuBarLayout).toEqual(DEFAULT_MENU_BAR_LAYOUT);
    expect(stored({ taskbarLayout: { ...DEFAULT_TASKBAR_LAYOUT, start: ['start'], hidden: ['apps'] } }).taskbarLayout).toEqual(DEFAULT_TASKBAR_LAYOUT);
    expect(stored({ taskbarLayout: 'nonsense' }).taskbarLayout).toEqual(DEFAULT_TASKBAR_LAYOUT);
  });

  it('won’t hide what a bar always shows', async () => {
    const ctx = context();
    expect(await runCommandLine(['settings', 'set', 'taskbar.items.apps', 'hidden'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'move-taskbar-item', 'apps', 'hidden'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'set', 'menu-bar.items.account', 'hidden'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'set', 'taskbar.items.account', 'hidden'], ctx)).toMatchObject({ ok: true });
    expect(ctx.updateConfig).toHaveBeenCalledTimes(1);
  });

  it('customizes the menu bar and Dock without changing the taskbar layout', async () => {
    const ctx = context();
    expect(await runCommandLine(['settings', 'set', 'desktop.layout', 'menu-bar'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'set', 'dock.alignment', 'end'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'set', 'dock.show-running-apps', 'off'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'move-menu-bar-item', 'clock', 'start', '--before', 'launcher'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'set', 'menu-bar.items.wifi', 'hidden'], ctx)).toMatchObject({ ok: true });
    expect(stored(ctx.config)).toMatchObject({
      desktopLayout: 'menu-bar',
      dockAlignment: 'end',
      dockShowRunningApps: false,
      menuBarLayout: { start: ['clock', 'launcher', 'app-menus'], center: [], hidden: ['wifi'] },
    });
    expect(await runCommandLine(['settings', 'get', 'taskbar.items.clock'], ctx)).toMatchObject({ ok: true, data: 'end' });
    expect(await runCommandLine(['settings', 'reset', 'menu-bar.items'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['settings', 'get', 'menu-bar.items.clock'], ctx)).toMatchObject({ ok: true, data: 'center' });
  });

  it('pins and unpins the same tile used by the app launcher', async () => {
    const base = context();
    const app = { id: 'editor', name: 'Editor', icon: '', component: () => null, dockAs: 'suite' };
    const ctx = { ...base, apps: { ...base.apps, apps: [app] } };
    expect(await runCommandLine(['apps', 'pin', 'Editor'], ctx)).toMatchObject({ ok: true });
    expect(base.setAppPinned).toHaveBeenLastCalledWith('suite', true);
    expect(await runCommandLine(['apps', 'unpin', 'editor'], ctx)).toMatchObject({ ok: true });
    expect(base.setAppPinned).toHaveBeenLastCalledWith('suite', false);
  });

  it('turns away values a setting doesn’t take', async () => {
    const ctx = context();
    expect(await runCommandLine(['settings', 'set', 'dock.size', '9000'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'set', 'appearance.theme', 'purple'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['settings', 'set', 'no.such', '1'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(ctx.updateConfig).not.toHaveBeenCalled();
  });

  it('gives help, and usage errors for what it doesn’t know', async () => {
    const ctx = context();
    expect(await runCommandLine([], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['help', 'wifi'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['wifi'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['wifi', 'connect', '--help'], ctx)).toMatchObject({ ok: true });
    expect(await runCommandLine(['nope'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['wifi', 'nope'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['wifi', 'connect'], ctx)).toMatchObject({ ok: false, usage: true });
    expect(await runCommandLine(['wifi', 'connect', 'Home', '--nope'], ctx)).toMatchObject({ ok: false, usage: true });
  });

  it('runs an area’s own command bare', async () => {
    const ctx = context();
    expect(await runCommandLine(['open', 'https://example.com'], ctx)).toMatchObject({ ok: true });
    expect(ctx.openUrl).toHaveBeenCalledWith('https://example.com');
  });

  it('says a system part is missing rather than throwing', async () => {
    expect(await runCommandLine(['wifi', 'status'], context())).toMatchObject({ ok: false, usage: false, error: 'Wi-Fi isn’t available here' });
  });

  it('asks before restarting, and stops if told no', async () => {
    const ctx = context();
    const reboot = vi.fn();
    window.dinos = { ...window.dinos, power: { reboot } as unknown as NonNullable<Dinos['power']> } as Dinos;
    expect(await runCommandLine(['power', 'restart'], ctx)).toMatchObject({ ok: false });
    expect(ctx.confirm).toHaveBeenCalled();
    expect(reboot).not.toHaveBeenCalled();
  });
});

describe('runStructured', () => {
  it('checks structured arguments as the command line’s', async () => {
    const ctx = context();
    expect(await runStructured(['settings', 'set'], { key: 'dock.size', value: 100 }, ctx)).toMatchObject({ ok: true });
    expect(ctx.config.dockSize).toBe(100);
    expect(await runStructured(['settings', 'set'], { key: 'dock.size', value: 100, extra: 1 }, ctx)).toMatchObject({ ok: false, usage: true });
  });
});

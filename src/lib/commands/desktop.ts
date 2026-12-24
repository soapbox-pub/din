import { activeWorkspace, isShown, SCRATCHPAD, WORKSPACE_COUNT, type WindowState } from '@/hooks/useWindows';
import {
  getBrowserBridge, siteOriginOf, VIDEO_DOWNLOAD_FORMATS, type DownloadInfo, type SiteCapability, type VideoDownloadFormat,
} from '@/lib/browser';
import { SITE_CAPABILITIES } from '@/lib/siteCapabilities';
import { listTabAudio, setTabMuted } from '@/lib/tabAudio';
import { DAILY_MINUTES, describeLimit, formatSpent, getSiteLimitsBridge, type SiteLimitMode } from '@/lib/siteLimits';
import { getSearchEngine, SEARCH_ENGINES, setSearchEngine, type SearchEngineId } from '@/lib/searchEngine';
import { getDrawPages, setDrawPages } from '@/lib/browserPages';
import { getAskWhereToSave, setAskWhereToSave } from '@/lib/downloadSettings';
import { SNAP_ZONES, type SnapZone } from '@/lib/monitors';
import type { Direction } from '@/lib/wmBindings';
import { getFsBridge } from '@/lib/fs';
import { openPath } from '@/lib/openPath';
import { DESKTOP_ICON_SORTS, type DesktopIconSort } from '@/lib/desktopIcons';
import {
  activateNotification, appMutedUntil, clearNotifications, closeNotification, getNotificationState, muteApp, notify,
} from '@/lib/notificationCenter';
import { MUTE_DURATIONS, muteUntil, mutedLabel, type MuteDuration } from '@/lib/muteDurations';
import { getScreenshotBridge, saveScreenshot, dataUrlToBytes } from '@/lib/screenshot';
import {
  getScreenRecorderBridge, startRecording, stopRecording, type RecordingAudio, type RecordingRequest,
} from '@/lib/screenRecorder';
import { builtinWidget, builtinWidgets, widgetTitle, WIDGET_SIZES, type WidgetSize } from '@/lib/widgets';
import { websiteLabel } from '@/lib/nsiteApps';
import { inspectAppImage, installAppImage } from '@/lib/appImages';
import { getNativeAppsBridge, resetWindowsApps, WINDOWS_RESET_CONSEQUENCE } from '@/lib/nativeApps';
import { reopenSkippedSession } from '@/lib/windowSession';
import { getAppsBridge } from '@/lib/dinApps';
import { addFileApp, fileAppEntry, folderError, type OpenedFolder } from '@/lib/fileApps';
import { PERMISSION_LABELS, requestedAccess } from '@/lib/launchedApps';
import { hiddenBadges, withBadgeHidden } from '@/lib/hiddenBadges';
import { APP_KIND_LABELS, appFacts, appNotificationsState, nostrLinksLabel, notifiesBySite, setAppNotifications } from '@/lib/appInfo';
import { windowTile } from '@/lib/apps';
import { APP_INFO_APP_ID, appInfoParams } from '@/lib/settingsWindows';
import { getPeriodicSyncBridge, tagSummary } from '@/lib/periodicSync';
import { resolvePath } from './parse';
import { appZoom, isZoomableApp, MAX_ZOOM, MIN_ZOOM, setAppZoom, stepAppZoom } from '@/lib/appZoom';
import { CommandError, type Area, type CommandContext, type Param } from './types';
import { bare, call, command, need, pick } from './util';
import { bookmarkCommands } from './bookmarks';
import { browserTabCommands } from './browserTabs';
import { pageCommentCommands } from './pageComments';
import { flatpakCommands } from './flatpaks';

/**
 * `din apps`, `din windows`, `din workspace`, `din widgets`, `din desktop-icons`,
 * `din notifications`, `din screenshot`, `din browser`, `din open`: what the
 * Dock, the apps menu, window chrome, the menu bar and the Web Browser do.
 */

function appRow(ctx: CommandContext, id: string) {
  const app = ctx.apps.getApp(id);
  return app?.name ?? id;
}

/** When a muted app is heard again, as data: a date, `always`, or null when it isn't muted. */
function mutedData(id: string): string | null {
  const until = appMutedUntil(id);
  return until === null ? null : until === Infinity ? 'always' : new Date(until).toISOString();
}

function mutedNote(id: string): string {
  const until = appMutedUntil(id);
  return until === null ? '' : ` (${mutedLabel(until)})`;
}

function windowRow(ctx: CommandContext, w: WindowState) {
  return {
    id: w.id,
    app: w.appId,
    title: w.title ?? appRow(ctx, w.appId),
    workspace: w.workspace === SCRATCHPAD ? 'scratchpad' : w.workspace,
    state: w.minimized ? 'minimized' : w.maximized ? 'maximized' : w.snapped ? `tiled ${w.snapped}` : w.away ? 'other workspace' : 'shown',
    layout: w.pinned ? 'pinned' : w.zoomed && w.tiled ? 'zoomed' : w.tiled ? (w.pseudo ? 'pseudotiled' : 'tiled') : 'floating',
    focused: false,
    x: Math.round(w.x), y: Math.round(w.y), width: Math.round(w.width), height: Math.round(w.height),
  };
}

function live(ctx: CommandContext): WindowState[] {
  // Not the Assistant's, out of sight: din browser has those.
  return ctx.windows.filter((w) => !w.closing && !w.assistant);
}

/** A window by its id, or by its app's id or name or its title when only one matches. */
function findWindow(ctx: CommandContext, query: string): WindowState {
  return pick(live(ctx), query, (w) => [w.id, w.appId, w.title, ctx.apps.getApp(w.appId)?.name], 'window');
}

const WINDOW: Param = { name: 'window', type: 'string', positional: true, help: 'Its id (din windows list), or its app or title' };

export const appsArea: Area = {
  name: 'apps',
  summary: 'Apps: list, open, install (Linux apps from Nostr too), remove, and your own: run one (din apps run) or add its folder (din apps add-folder)',
  commands: [
    command('apps', 'list', 'Every app on the desktop', [
      { name: 'installed', type: 'boolean', optional: true, help: 'Only those you installed (web apps, nsites, folders)' },
    ], (args, ctx) => {
      const apps = ctx.apps.apps
        .filter((app) => !args.optBool('installed') || ctx.apps.canUninstall(app.id))
        .map((app) => ({ id: app.id, name: app.name, kind: app.native ? 'linux' : ctx.apps.canUninstall(app.id) ? 'installed' : 'built-in' }));
      return { data: apps };
    }),
    command('apps', 'open', 'Open an app, with files if you like', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
      { name: 'files', type: 'path', positional: true, rest: true, help: 'Files to open in it' },
    ], async (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      const files = args.list('files');
      // An installed app (Linux's, a Windows program) opens each file itself, as Open With does.
      if (app.native && files.length > 0) {
        const native = need(getNativeAppsBridge(), 'Installed apps');
        for (const file of files) await call(native.openFile(app.id, file));
        return { text: `Opened ${files.length === 1 ? files[0] : `${files.length} files`} in ${app.name}` };
      }
      const id = ctx.actions.open(app.id, files.length === 1 ? { path: files[0] } : files.length > 1 ? { paths: files } : undefined);
      return { data: { window: id ?? null }, text: id ? `Opened ${app.name} (${id})` : `Started ${app.name}` };
    }),
    command('apps', 'open-with', 'The installed apps (Linux apps, Windows programs) that open a file, as Open With lists them', [
      { name: 'file', type: 'path', positional: true, help: 'The file' },
    ], async (args) => {
      const native = need(getNativeAppsBridge(), 'Installed apps');
      const apps = await call(native.fileHandlers(args.string('file')));
      return { data: apps.map((app) => ({ id: app.id, name: app.name })), text: apps.map((app) => `${app.id}\t${app.name}`).join('\n') || 'No installed app opens it' };
    }),
    command('apps', 'zoom', 'An app’s zoom, or zoom its windows in, out or back to 100% as Ctrl+Shift+=, Ctrl+Shift+- and Ctrl+Shift+0 do (not the Web Browser’s, whose tabs zoom, or Linux apps’)', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
      { name: 'level', type: 'string', positional: true, optional: true, help: `in, out, reset, or a percent (${MIN_ZOOM * 100}–${MAX_ZOOM * 100})` },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (entry) => [entry.id, entry.name], 'app');
      if (!isZoomableApp(app)) {
        throw new CommandError(
          app.native
            ? `${app.name} is a Linux app, which draws itself: zoom it in its own settings`
            : `${app.name}’s tabs each have their own zoom, which Ctrl+= and Ctrl+- (with Shift too) change in the tab`,
        );
      }
      const level = args.optString('level')?.trim().toLowerCase().replace(/%$/, '');
      let zoom = appZoom(app.id);
      if (level === 'in' || level === 'out') zoom = stepAppZoom(app.id, level === 'in' ? 1 : -1);
      else if (level === 'reset') zoom = setAppZoom(app.id, 1);
      else if (level !== undefined) {
        const percent = Number(level);
        if (!level || !Number.isFinite(percent)) throw new CommandError('The level is in, out, reset, or a percent', 'usage');
        zoom = setAppZoom(app.id, percent / 100);
      }
      const percent = Math.round(zoom * 100);
      return { data: { app: app.id, zoom: percent }, text: `${app.name} is at ${percent}%` };
    }),
    ...(['pin', 'unpin'] as const).map((verb) => command('apps', verb, verb === 'pin'
      ? 'Keep an app in the Dock or taskbar'
      : 'Remove an app from the Dock or taskbar pins', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps.filter((entry) => !entry.hidden), args.string('app'), (entry) => [entry.id, entry.name], 'app');
      ctx.setAppPinned(app.dockAs ?? app.id, verb === 'pin');
    })),
    command('apps', 'install', 'Install a website as an app', [
      { name: 'url', type: 'string', positional: true, help: 'Its https URL' },
      { name: 'name', type: 'string', optional: true, help: 'What to call it (default: its host)' },
    ], (args, ctx) => {
      const url = args.string('url');
      let name = args.optString('name');
      try {
        name ??= new URL(url).hostname;
      } catch {
        throw new CommandError(`Not a URL: ${url}`, 'usage');
      }
      const app = ctx.apps.installWebApp({ name, url });
      if (!app) throw new CommandError(`Can’t install ${url}: it needs to be https`);
      return { data: app, text: `Installed ${app.name} (${app.id})` };
    }),
    command('apps', 'install-nsite', 'Install an nsite as an app', [
      { name: 'host', type: 'string', positional: true, help: 'Its canonical host' },
      { name: 'name', type: 'string', optional: true, help: 'What to call it' },
    ], (args, ctx) => {
      const app = ctx.apps.installNsiteApp(args.string('host'), args.optString('name'));
      if (!app) throw new CommandError('That isn’t an nsite’s canonical host, or nsites can’t run here');
      return { data: app };
    }),
    command('apps', 'add-folder', 'Add an app from a folder to the launcher, as the App Store’s Add an App from a Folder… does (asks on screen first if it asks for permissions)', [
      { name: 'folder', type: 'path', positional: true, help: 'A folder with an index.html (or a project whose dist/ has one)' },
      { name: 'open', type: 'boolean', optional: true, help: 'Open it once it’s added' },
    ], async (args, ctx) => {
      const bridge = need(getAppsBridge(), 'Apps from folders');
      const folder = args.string('folder').replace(/\/+$/, '') || '/';
      let opened: OpenedFolder;
      try {
        opened = await bridge.folder(folder);
      } catch (error) {
        // A project rather than its build: the build in its dist/, as `din apps run .` takes it.
        const reason = folderError(error);
        if (!reason.startsWith('No index.html')) throw new CommandError(reason);
        opened = await bridge.folder(`${folder}/dist`).catch(() => {
          throw new CommandError(`No index.html in ${folder} (or its dist/)`);
        });
      }
      const entry = fileAppEntry(opened);
      const name = entry.manifest.short_name ?? entry.manifest.name;
      const already = ctx.apps.fileApps.some((e) => e.appId === opened.appId);
      if (!already) {
        const { permissions, folders } = requestedAccess(entry.manifest);
        const asks = [
          ...permissions.map((p) => PERMISSION_LABELS[p]),
          ...(folders.length ? [`Read and change files in ${folders.join(', ')}`] : []),
        ];
        if (asks.length) {
          const ok = await ctx.confirm({
            title: `Add ${name}?`,
            description: `A command asked to add the app in ${opened.path} to the launcher. Adding it allows it to: ${asks.map((a) => a.charAt(0).toLowerCase() + a.slice(1)).join('; ')}. Add it only if you trust whoever wrote it.`,
            action: 'Add',
          });
          if (!ok) throw new CommandError('You didn’t allow it');
        }
        addFileApp(ctx.apps.installFileApp, opened);
      } else {
        // Already there: read its manifest afresh, as opening it does.
        ctx.apps.refreshFileApp(opened);
      }
      if (args.optBool('open')) ctx.actions.open(opened.appId);
      return {
        data: { id: opened.appId, name, path: opened.path, added: !already },
        text: already ? `${name} is already in the launcher (${opened.appId})` : `Added ${name} (${opened.appId}) from ${opened.path}`,
      };
    }),
    command('apps', 'install-appimage', 'Install an AppImage from a file, or update the installed one with it, as Install in its window does (asks on screen first only if the installed one is signed and this one isn’t by the same key)', [
      { name: 'file', type: 'path', positional: true, help: 'The .AppImage; one in Downloads moves from there, one anywhere else is copied' },
      { name: 'replace-launcher', type: 'boolean', optional: true, help: 'Replace a launcher you made for the app yourself (uninstalling the app brings it back)' },
      { name: 'inspect', type: 'boolean', optional: true, help: 'Only say what it is, who signed it and what installing it would do' },
      { name: 'open', type: 'boolean', optional: true, help: 'Open it once it’s installed' },
    ], async (args, ctx) => {
      need(getNativeAppsBridge(), 'AppImages');
      const info = await call(inspectAppImage(args.string('file')));
      const { icon: _icon, ...data } = info;
      if (args.optBool('inspect')) return { data };
      if (info.problem) throw new CommandError(info.problem);
      const appId = `native:${info.id}`;
      const version = info.version ? ` ${info.version}` : '';
      if (info.installed?.same) {
        if (args.optBool('open')) ctx.actions.open(appId);
        return { data: { id: appId, name: info.name, version: info.version }, text: `${info.name}${version} is already installed (${appId})` };
      }
      const replaceLauncher = args.optBool('replace-launcher') ?? false;
      if (info.launcher?.required && !replaceLauncher) {
        throw new CommandError(`You have your own launcher for ${info.launcher.name} (it runs ${info.launcher.command}) where this one goes; --replace-launcher puts this one in its place`);
      }
      if (info.installed?.signerChanged) {
        const ok = await ctx.confirm({
          title: `Replace ${info.installed.name}?`,
          description: `A command asked to replace it with ${info.path}. The ${info.installed.name} you have is signed, and this one isn’t signed with the same key, so it may not be from the same people.`,
          action: 'Replace',
          destructive: true,
        });
        if (!ok) throw new CommandError('You didn’t allow it');
      }
      const done = await call(installAppImage({ file: info.path, sha256: info.sha256, replaceLauncher, allowSignerChange: info.installed?.signerChanged }));
      if (done.replaced) {
        ctx.replacePin(done.replaced, done.appId);
        ctx.actions.replaceApp(done.replaced, done.appId);
      }
      if (args.optBool('open')) ctx.actions.open(done.appId);
      const kept = info.launcher && !replaceLauncher ? `. Your own launcher for ${info.launcher.name} is still there too; --replace-launcher replaces it` : '';
      return {
        data: { id: done.appId, name: done.name, version: info.version },
        text: `${info.installed ? 'Replaced' : 'Installed'} ${done.name}${version} (${done.appId})${kept}`,
      };
    }),
    command('apps', 'info', 'An app’s info, as its App Info window shows it: what it is, where it’s from, what it may do, what it does while closed and what it opens', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
      { name: 'window', type: 'boolean', optional: true, help: 'Open its App Info window instead' },
    ], async (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      if (args.optBool('window')) {
        ctx.actions.open(APP_INFO_APP_ID, appInfoParams(app.id));
        return { text: `Opened ${app.name}’s App Info` };
      }
      const native = app.native ? (await getNativeAppsBridge()?.list().catch(() => null))?.apps.find((n) => n.id === app.id) : undefined;
      const facts = appFacts(app, ctx.apps, native);
      const browser = getBrowserBridge();
      const site = notifiesBySite(facts) && facts.origin && browser
        ? await browser.getSiteInfo(facts.origin, false).catch(() => null)
        : null;
      const sync = getPeriodicSyncBridge();
      const status = facts.origin && sync ? await sync.status().catch(() => null) : null;
      const background = status?.sites.find((s) => s.origin === facts.origin);
      const windows = live(ctx).filter((w) => windowTile(w, ctx.apps.getApp) === app.id).length;
      const data = {
        ...facts,
        windows,
        notifications: appNotificationsState(facts, site),
        mutedUntil: mutedData(app.id),
        badgeHidden: hiddenBadges(ctx.config).includes(app.id),
        sitePermissions: site?.permissions ?? null,
        background: background
          ? { paused: background.paused, allowed: background.allowed, tags: background.tags.map((t) => ({ tag: t.tag, summary: tagSummary(t, background, status!.enabled) })) }
          : null,
      };
      const lines = [
        `${facts.name} (${facts.id})`,
        APP_KIND_LABELS[facts.kind] + (windows ? `, ${windows} window${windows === 1 ? '' : 's'} open` : ''),
        facts.description,
        facts.address && `From: ${facts.address}`,
        `Notifications: ${appNotificationsState(facts, site)}${mutedNote(app.id)}`,
        facts.installedAt !== null && `Installed: ${new Date(facts.installedAt).toLocaleDateString()}`,
        facts.permissions.length > 0 && `Permissions: ${facts.permissions.join(', ')}`,
        facts.folders.length > 0 && `Folders: ${facts.folders.join(', ')}`,
        site && Object.keys(site.permissions).length > 0 && `Allowed: ${Object.entries(site.permissions).map(([c, on]) => `${SITE_CAPABILITIES[c as SiteCapability].name} ${on ? 'allowed' : 'blocked'}`).join(', ')}`,
        background && `In the background: ${background.paused ? 'paused' : background.tags.map((t) => tagSummary(t, background, status!.enabled)).join('; ') || 'nothing scheduled'}`,
        nostrLinksLabel(facts.nostrKinds) && `nostr: links: ${nostrLinksLabel(facts.nostrKinds)}`,
        facts.fileTypes.length > 0 && `Files: ${facts.fileTypes.join(', ')}`,
        facts.takesShares && 'Takes shares',
        facts.uninstallable && 'Can be uninstalled (din apps remove)',
      ].filter((line): line is string => typeof line === 'string' && line.length > 0);
      return { data, text: lines.join('\n') };
    }),
    command('apps', 'remove', 'Uninstall an app you installed', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      if (!ctx.apps.canUninstall(app.id)) throw new CommandError(`${app.name} can’t be removed`);
      ctx.apps.uninstallApp(app.id);
      return { text: `Removed ${app.name}` };
    }),
    ...flatpakCommands,
    command('apps', 'reset-windows', 'Start Windows apps over: delete every Windows program installed, and its settings', [], async (_args, ctx) => {
      const ok = await ctx.confirm({
        title: 'Reset Windows apps?',
        description: `A command asked to reset them. ${WINDOWS_RESET_CONSEQUENCE}`,
        action: 'Reset',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await resetWindowsApps();
      return { text: 'Windows apps start over: the next Windows program sets them up anew' };
    }),
    command('apps', 'links', 'Websites whose links an installed nsite opens, because the website names it as its own', [], (_args, ctx) => ({
      data: ctx.apps.linkedWebsites.map((website) => ({
        website: websiteLabel(website),
        app: website.appId,
        name: appRow(ctx, website.appId),
        on: website.on,
      })),
    })),
    command('apps', 'open-links', 'Let an nsite open the links of websites that name it, or stop it', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
      { name: 'on', type: 'boolean', positional: true, help: 'on or off' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      const websites = ctx.apps.linkedWebsites.filter((website) => website.appId === app.id);
      if (websites.length === 0) throw new CommandError(`No website names ${app.name} as its own`);
      const on = args.bool('on');
      ctx.apps.setOpensLinks(app.id, on);
      const list = websites.map(websiteLabel).join(', ');
      return { text: on ? `${list} links open in ${app.name}` : `${list} links open in the Web Browser` };
    }),
    {
      path: ['apps', 'run'],
      summary: 'Run a web app from a folder or a dev server in a window, its console here',
      client: true,
      params: [
        { name: 'folder', type: 'path', positional: true, optional: true, help: 'A folder with an index.html (or a project whose dist/ has one)' },
        { name: 'files', type: 'path', positional: true, rest: true, help: 'Files to open in it' },
        { name: 'url', type: 'string', optional: true, help: 'A dev server to run it from instead' },
        { name: 'origin', type: 'string', optional: true, help: 'Run at din://NAME/ and keep its storage' },
        { name: 'detach', type: 'boolean', optional: true, help: 'Return once its window is open' },
        { name: 'quiet', type: 'boolean', optional: true, help: 'Don’t print its console' },
      ],
      run: () => {
        throw new CommandError('din apps run runs in the din command');
      },
    },
  ],
};

export const windowsArea: Area = {
  name: 'windows',
  summary: 'Windows: list, focus, move, resize, maximize, close',
  commands: [
    command('windows', 'list', 'Open windows, front to back', [], (_args, ctx) => {
      const windows = [...live(ctx)].sort((a, b) => b.z - a.z);
      const front = windows.find(isShown);
      return { data: windows.map((w) => ({ ...windowRow(ctx, w), focused: w === front })) };
    }),
    command('windows', 'focus', 'Bring a window to the front', [WINDOW], (args, ctx) => {
      ctx.actions.focus(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'close', 'Close a window', [WINDOW], (args, ctx) => {
      ctx.actions.close(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'minimize', 'Minimize a window', [WINDOW], (args, ctx) => {
      ctx.actions.minimize(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'maximize', 'Maximize a window, or restore it', [WINDOW], (args, ctx) => {
      ctx.actions.toggleMaximize(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'tile', 'Snap a window to half or a quarter of the screen', [
      WINDOW,
      { name: 'zone', type: 'string', positional: true, choices: [...SNAP_ZONES], help: 'Which half or quarter' },
    ], (args, ctx) => {
      ctx.actions.tile(findWindow(ctx, args.string('window')).id, args.string('zone') as SnapZone);
    }),
    command('windows', 'move', 'Move a window', [
      WINDOW,
      { name: 'x', type: 'integer', positional: true, help: 'Its left edge' },
      { name: 'y', type: 'integer', positional: true, help: 'Its top edge' },
    ], (args, ctx) => {
      ctx.actions.move(findWindow(ctx, args.string('window')).id, args.number('x'), args.number('y'));
    }),
    command('windows', 'resize', 'Resize a window', [
      WINDOW,
      { name: 'width', type: 'integer', positional: true, min: 1, help: 'Its width' },
      { name: 'height', type: 'integer', positional: true, min: 1, help: 'Its height' },
    ], (args, ctx) => {
      const w = findWindow(ctx, args.string('window'));
      ctx.actions.resize(w.id, { x: w.x, y: w.y, width: args.number('width'), height: args.number('height') });
    }),
    command('windows', 'workspace', 'Send a window to another workspace', [
      WINDOW,
      { name: 'n', type: 'integer', positional: true, min: 1, max: WORKSPACE_COUNT, help: 'The workspace' },
      { name: 'follow', type: 'boolean', optional: true, help: 'Go there with it' },
    ], (args, ctx) => {
      ctx.actions.moveToWorkspace(findWindow(ctx, args.string('window')).id, args.number('n'), args.optBool('follow') ?? false);
    }),
    command('windows', 'scratchpad', 'Move a window to the scratchpad', [WINDOW], (args, ctx) => {
      ctx.actions.moveToScratchpad(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'float', 'Float a tiled window, or tile a floating one (while windows tile)', [WINDOW], (args, ctx) => {
      ctx.actions.toggleFloating(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'fullscreen', 'Toggle full screen on the monitor, or inside the current tile', [
      WINDOW, { name: 'tiled', type: 'boolean', optional: true, help: 'Keep the current tile size' },
    ], (args, ctx) => ctx.actions.present(findWindow(ctx, args.string('window')).id, args.optBool('tiled') ? 'client' : 'screen')),
    command('windows', 'pseudo', 'Keep a tiled window its own size inside its tile, or let it fill the tile again', [WINDOW], (args, ctx) => {
      ctx.actions.togglePseudo(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'zoom', 'Give a tiled window its whole layout, gaps kept, or put it back', [WINDOW], (args, ctx) => {
      ctx.actions.toggleZoom(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'pin', 'Show a window on every workspace of its monitor, above the others, or stop', [WINDOW], (args, ctx) => {
      ctx.actions.togglePin(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'pop', 'Pop a window out, floating in the middle of its monitor on every workspace, or put it back', [WINDOW], (args, ctx) => {
      ctx.actions.togglePop(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'split', 'Turn the split a tiled window sits in the other way', [WINDOW], (args, ctx) => {
      ctx.actions.toggleSplit(findWindow(ctx, args.string('window')).id);
    }),
    command('windows', 'grow', 'Resize a window by pixels: a floating one around its middle; a tiled one has the splits beside it moved right and down', [
      WINDOW,
      { name: 'dx', type: 'integer', positional: true, help: 'Pixels across (negative: left)' },
      { name: 'dy', type: 'integer', positional: true, help: 'Pixels down (negative: up)' },
    ], (args, ctx) => {
      ctx.actions.resizeBy(findWindow(ctx, args.string('window')).id, args.number('dx'), args.number('dy'));
    }),
    command('windows', 'reopen', 'Reopen the windows from before Din started, when it left them closed after a failed start', [], () => {
      if (!reopenSkippedSession()) throw new CommandError('There are no windows to reopen');
    }),
  ],
};

export const workspaceArea: Area = {
  name: 'workspace',
  summary: 'Workspaces: which one each monitor shows',
  commands: [
    command('workspace', 'status', 'The workspace each monitor shows', [], (_args, ctx) => ({
      data: ctx.monitors.map((monitor) => ({ monitor, workspace: activeWorkspace(ctx.workspaces, monitor) })),
    })),
    command('workspace', 'switch', 'Show a workspace', [
      { name: 'n', type: 'integer', positional: true, min: 1, max: WORKSPACE_COUNT, help: 'The workspace' },
    ], (args, ctx) => {
      ctx.actions.showWorkspace(args.number('n'));
    }),
    command('workspace', 'send', 'Move the workspace on screen, windows and layout, to the monitor beside it', [
      { name: 'direction', type: 'string', positional: true, choices: ['left', 'right', 'up', 'down'], help: 'Which way the monitor is' },
    ], (args, ctx) => {
      ctx.actions.moveWorkspaceToMonitor(args.string('direction') as Direction);
    }),
    command('workspace', 'monitor', 'Focus the next monitor', [
      { name: 'back', type: 'boolean', optional: true, help: 'Focus the previous monitor' },
    ], (args, ctx) => ctx.actions.focusMonitor(args.optBool('back') ? -1 : 1)),
    command('workspace', 'scratchpad', 'Show or hide the scratchpad', [], (_args, ctx) => {
      ctx.actions.toggleScratchpad();
    }),
  ],
};

const SIZES = Object.keys(WIDGET_SIZES) as WidgetSize[];

export const widgetsArea: Area = {
  name: 'widgets',
  summary: 'Desktop widgets: list, add, remove, resize, and add your own (din widgets add-folder)',
  commands: [
    command('widgets', 'list', 'The widgets on the desktop', [], (_args, ctx) => ({
      data: ctx.widgets.widgets.map((w) => ({
        id: w.id, widget: widgetTitle(w.source), kind: w.source.type, size: `${w.cols}x${w.rows}`, monitor: w.monitor,
        ...(w.source.type === 'file' ? { folder: w.source.path } : {}),
      })),
    })),
    command('widgets', 'available', 'Din’s own widgets, to add', [], () => ({
      data: [...builtinWidgets().entries()].map(([id, manifest]) => ({ id, name: manifest.name, about: manifest.description })),
    })),
    command('widgets', 'add', 'Put one of Din’s widgets on the desktop', [
      { name: 'widget', type: 'string', positional: true, help: 'Its id, from din widgets available' },
      { name: 'size', type: 'string', optional: true, choices: SIZES, help: 'Its size' },
    ], (args, ctx) => {
      const id = args.string('widget');
      if (!builtinWidget(id)) throw new CommandError(`No widget ${id}; din widgets available lists them`);
      ctx.widgets.add({ type: 'builtin', id }, args.has('size') ? { size: args.string('size') as WidgetSize } : undefined);
    }),
    command('widgets', 'remove', 'Take a widget off the desktop', [
      { name: 'widget', type: 'string', positional: true, help: 'Its id, from din widgets list' },
    ], (args, ctx) => {
      const widget = pick(ctx.widgets.widgets, args.string('widget'), (w) => [w.id, widgetTitle(w.source)], 'widget');
      ctx.widgets.remove(widget.id);
    }),
    command('widgets', 'resize', 'Make a widget another size', [
      { name: 'widget', type: 'string', positional: true, help: 'Its id, from din widgets list' },
      { name: 'size', type: 'string', positional: true, choices: SIZES, help: 'Its new size' },
    ], (args, ctx) => {
      const widget = pick(ctx.widgets.widgets, args.string('widget'), (w) => [w.id, widgetTitle(w.source)], 'widget');
      ctx.widgets.resize(widget.id, args.string('size') as WidgetSize);
    }),
    {
      path: ['widgets', 'add-folder'],
      summary: 'Put a folder’s widget on the desktop, once you allow what it asks for; it reloads as the folder changes',
      client: true,
      params: [
        { name: 'folder', type: 'path', positional: true, help: 'A folder with a napplet’s index.html' },
        { name: 'size', type: 'string', optional: true, choices: SIZES, help: 'The size it starts at' },
      ],
      run: () => {
        throw new CommandError('din widgets add-folder runs in the din command');
      },
    },
  ],
};

const ICON: Param = { name: 'icon', type: 'string', positional: true, help: 'Its file name, or what it’s called on the desktop' };

function findIcon(ctx: CommandContext, query: string) {
  return pick(ctx.desktopIcons.icons, query, (i) => [i.name, i.label], 'desktop icon');
}

function needIcons(ctx: CommandContext): string {
  if (!ctx.desktopIcons.dir) throw new CommandError('Desktop icons need the filesystem, which isn’t here');
  return ctx.desktopIcons.dir;
}

export const desktopIconsArea: Area = {
  name: 'desktop-icons',
  summary: 'Desktop icons: what’s in ~/Desktop, shortcuts to apps, arranging them (showing them and their size are din settings desktop.*)',
  commands: [
    command('desktop-icons', 'list', 'The icons on the desktop, and where they are', [], (_args, ctx) => {
      needIcons(ctx);
      return {
        data: ctx.desktopIcons.icons.map((i) => {
          const place = ctx.desktopIcons.places.get(i.name);
          return {
            name: i.name, label: i.label, kind: i.entry ? 'shortcut' : i.kind,
            ...(i.entry?.app ? { app: i.entry.app } : {}),
            monitor: place?.area.id ?? '', col: place?.col ?? null, row: place?.row ?? null,
          };
        }),
      };
    }),
    command('desktop-icons', 'open', 'Open an icon, as double-clicking it does', [ICON], async (args, ctx) => {
      needIcons(ctx);
      await call(ctx.desktopIcons.open([findIcon(ctx, args.string('icon')).name]));
    }),
    command('desktop-icons', 'add-app', 'Put a shortcut to an app on the desktop', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], async (args, ctx) => {
      needIcons(ctx);
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      const name = await call(ctx.desktopIcons.addApp(app.id));
      return { data: { name }, text: `Added ${app.name} to the desktop (${name})` };
    }),
    command('desktop-icons', 'add', 'Copy files or folders onto the desktop', [
      { name: 'paths', type: 'path', positional: true, rest: true, help: 'What to put there' },
      { name: 'move', type: 'boolean', optional: true, help: 'Move them there instead of copying' },
    ], async (args, ctx) => {
      needIcons(ctx);
      const paths = args.list('paths');
      if (paths.length === 0) throw new CommandError('Name something to add', 'usage');
      const names = await call(ctx.desktopIcons.addPaths(paths, { move: args.optBool('move') ?? false }));
      return { data: { names } };
    }),
    command('desktop-icons', 'new-folder', 'Make a folder on the desktop', [
      { name: 'name', type: 'string', positional: true, optional: true, help: 'What to call it (default: New Folder)' },
    ], async (args, ctx) => {
      needIcons(ctx);
      const made = await call(ctx.desktopIcons.newFolder());
      ctx.desktopIcons.setRenaming(null);
      const name = args.optString('name');
      if (name && name !== made) await call(ctx.desktopIcons.rename(made, name));
      return { data: { name: name ?? made }, text: name ?? made };
    }),
    command('desktop-icons', 'rename', 'Rename an icon’s file', [
      ICON,
      { name: 'name', type: 'string', positional: true, help: 'Its new name' },
    ], async (args, ctx) => {
      needIcons(ctx);
      await call(ctx.desktopIcons.rename(findIcon(ctx, args.string('icon')).name, args.string('name')));
    }),
    command('desktop-icons', 'remove', 'Move an icon’s file to the Trash', [ICON], async (args, ctx) => {
      needIcons(ctx);
      const icon = findIcon(ctx, args.string('icon'));
      await call(ctx.desktopIcons.trash([icon.name]));
      return { text: `Moved ${icon.name} to the Trash` };
    }),
    command('desktop-icons', 'arrange', 'Lay the icons out again from the top-left corner', [
      { name: 'by', type: 'string', optional: true, choices: DESKTOP_ICON_SORTS.map((s) => s.value), help: 'Sorted by this (default: as they are, closing the gaps)' },
    ], (args, ctx) => {
      needIcons(ctx);
      ctx.desktopIcons.arrange(args.optString('by') as DesktopIconSort | undefined);
    }),
  ],
};

export const notificationsArea: Area = {
  name: 'notifications',
  summary: 'Notifications: list, send, dismiss, mute an app for a while or turn its off, hide an app’s badge (Do Not Disturb is under din settings)',
  commands: [
    command('notifications', 'list', 'Notifications in the list, newest first', [], () => ({
      data: getNotificationState().notifications.map((n) => ({
        id: n.id, from: n.source.name, title: n.title, body: n.body, read: n.read,
        actions: n.onScreenOnly ? '' : n.actions.map((a) => a.id).join(' '),
      })),
    })),
    command('notifications', 'send', 'Show a notification', [
      { name: 'title', type: 'string', positional: true, help: 'Its title' },
      { name: 'body', type: 'string', positional: true, optional: true, help: 'Its text' },
      { name: 'urgency', type: 'string', optional: true, choices: ['low', 'normal', 'critical'], help: 'Critical ones pop up through Do Not Disturb' },
    ], (args) => {
      const id = notify({
        source: { name: 'din' },
        title: args.string('title'),
        body: args.optString('body') ?? '',
        urgency: (args.optString('urgency') ?? 'normal') as 'low' | 'normal' | 'critical',
      });
      return { data: { id }, text: id };
    }),
    command('notifications', 'activate', 'Click a notification, or one of its buttons', [
      { name: 'id', type: 'string', positional: true, help: 'Its id' },
      { name: 'action', type: 'string', optional: true, help: 'The button’s id (default: the notification itself)' },
    ], (args) => {
      const id = args.string('id');
      if (getNotificationState().notifications.find((n) => n.id === id)?.onScreenOnly) {
        throw new CommandError('Only you can answer this one, on screen');
      }
      activateNotification(id, args.optString('action') ?? 'default');
    }),
    command('notifications', 'dismiss', 'Dismiss a notification', [
      { name: 'id', type: 'string', positional: true, help: 'Its id' },
    ], (args) => {
      const id = args.string('id');
      if (getNotificationState().notifications.find((n) => n.id === id)?.ongoing) {
        throw new CommandError('That’s an app’s running task: stop it with din background stop');
      }
      closeNotification(id);
    }),
    command('notifications', 'clear', 'Dismiss them all', [], () => {
      clearNotifications();
    }),
    command('notifications', 'mute', 'Mute an app for a while, as its Dock menu does: its notifications reach the list without popping up, but for urgent ones', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
      { name: 'for', type: 'string', positional: true, choices: MUTE_DURATIONS.map((d) => d.id), help: 'How long' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      const until = muteUntil(args.string('for') as MuteDuration);
      muteApp(app.id, until);
      return { data: { id: app.id, mutedUntil: mutedData(app.id) }, text: `${app.name}: ${mutedLabel(until)}` };
    }),
    command('notifications', 'unmute', 'Let a muted app’s notifications pop up again', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      muteApp(app.id, null);
      return { text: `${app.name} is unmuted` };
    }),
    command('notifications', 'muted-apps', 'The apps that are muted, and until when', [], (_args, ctx) => {
      const rows = Object.keys(getNotificationState().appsMuted)
        .filter((id) => appMutedUntil(id) !== null)
        .map((id) => ({ id, name: appRow(ctx, id), until: mutedData(id) }));
      return { data: rows, text: rows.map((r) => `${r.id}\t${r.name}\t${r.until}`).join('\n') || 'No app is muted' };
    }),
    command('notifications', 'off', 'Turn an app’s notifications off, as its App Info does: a website or nsite is blocked, anything else isn’t heard from', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], async (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      await call(setAppNotifications(appFacts(app, ctx.apps), false));
      return { text: `${app.name}’s notifications are off` };
    }),
    command('notifications', 'on', 'Turn an app’s notifications back on (a website or nsite is allowed)', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], async (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      await call(setAppNotifications(appFacts(app, ctx.apps), true));
      return { text: `${app.name}’s notifications are on` };
    }),
    command('notifications', 'apps', 'The apps that notify, on or off, as Settings → Notifications lists them (websites’ and nsites’ are in din browser site-permissions)', [], (_args, ctx) => {
      const { appsHeard, appsOff } = getNotificationState();
      const rows = appsHeard
        .map((id) => ctx.apps.getApp(id))
        .filter((app): app is NonNullable<typeof app> => !!app && !notifiesBySite(appFacts(app, ctx.apps)))
        .map((app) => ({ id: app.id, name: app.name, on: !appsOff.includes(app.id) }));
      return { data: rows, text: rows.map((r) => `${r.id}\t${r.name}\t${r.on ? 'on' : 'off'}`).join('\n') || 'No app has notified' };
    }),
    command('notifications', 'off-apps', 'The apps whose notifications are turned off (websites’ and nsites’ are in din browser site-permissions)', [], (_args, ctx) => {
      const rows = getNotificationState().appsOff.map((id) => ({ id, name: appRow(ctx, id) }));
      return { data: rows, text: rows.map((r) => `${r.id}\t${r.name}`).join('\n') || 'No app’s notifications are off' };
    }),
    command('notifications', 'hide-badge', 'Stop showing an app’s badge on its Dock or taskbar icon (its notifications still come)', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], (args, ctx) => {
      const app = pick(ctx.apps.apps, args.string('app'), (a) => [a.id, a.name], 'app');
      ctx.updateConfig((c) => withBadgeHidden(c, app.id, true));
      return { text: `${app.name}’s badge is hidden` };
    }),
    command('notifications', 'show-badge', 'Show an app’s badge again', [
      { name: 'app', type: 'string', positional: true, help: 'Its id or name' },
    ], (args, ctx) => {
      const hidden = hiddenBadges(ctx.config);
      const app = pick(
        [...ctx.apps.apps.filter((a) => hidden.includes(a.id)), ...hidden.filter((id) => !ctx.apps.getApp(id)).map((id) => ({ id, name: id }))],
        args.string('app'), (a) => [a.id, a.name], 'app with a hidden badge',
      );
      ctx.updateConfig((c) => withBadgeHidden(c, app.id, false));
      return { text: `${app.name}’s badge shows again` };
    }),
    command('notifications', 'hidden-badges', 'The apps whose badge is hidden', [], (_args, ctx) => {
      const rows = hiddenBadges(ctx.config).map((id) => ({ id, name: appRow(ctx, id) }));
      return { data: rows, text: rows.map((r) => `${r.id}\t${r.name}`).join('\n') || 'No badges are hidden' };
    }),
  ],
};

export const screenshotArea: Area = {
  name: 'screenshot',
  summary: 'Take a screenshot of the desktop, or record it',
  commands: [
    bare(command('screenshot', 'take', 'Save the desktop as a PNG (default: in ~/Pictures/Screenshots)', [
      { name: 'file', type: 'path', positional: true, optional: true, help: 'Where to save it' },
    ], async (args) => {
      const shot = await call(need(getScreenshotBridge(), 'Screenshots').capture());
      const fs = need(getFsBridge(), 'Saving files');
      const file = args.optString('file');
      if (file) await call(fs.writeFile(file, dataUrlToBytes(shot.dataUrl)));
      const path = file ?? await call(saveScreenshot(fs, shot));
      return { data: { path, width: shot.width, height: shot.height }, text: path };
    })),
    command('screenshot', 'record', 'Start recording the screen to an MP4 (default: in ~/Videos/Screen Recordings); `din screenshot stop` ends it', [
      { name: 'file', type: 'path', positional: true, optional: true, help: 'Where to save it' },
      { name: 'sound', type: 'string', optional: true, choices: ['none', 'system', 'microphone'], help: 'The computer’s sound or the microphone (default: none)' },
      { name: 'area', type: 'string', optional: true, help: 'Just this part of the screen, as X,Y,WIDTHxHEIGHT (default: the main display)' },
    ], async (args) => {
      const area = args.optString('area');
      let region: RecordingRequest['region'];
      if (area !== undefined) {
        const m = area.match(/^\s*(\d+)\s*,\s*(\d+)\s*[, ]\s*(\d+)\s*x\s*(\d+)\s*$/i);
        if (!m) throw new CommandError('Give the area as X,Y,WIDTHxHEIGHT, e.g. 0,0,1280x720', 'usage');
        region = { x: Number(m[1]), y: Number(m[2]), width: Number(m[3]), height: Number(m[4]) };
      }
      need(getScreenRecorderBridge(), 'Screen recording');
      const status = await call(startRecording({
        path: args.optString('file'),
        audio: args.optString('sound') as RecordingAudio | undefined,
        region,
      }));
      const path = status.recording?.path ?? '';
      return { data: { path }, text: `Recording to ${path}` };
    }),
    command('screenshot', 'stop', 'Stop recording the screen and save the video', [], async () => {
      need(getScreenRecorderBridge(), 'Screen recording');
      const finished = await call(stopRecording());
      if (!finished) throw new CommandError('The screen isn’t being recorded');
      if (!finished.path) throw new CommandError(finished.error ?? 'Nothing was recorded');
      return { data: { path: finished.path, seconds: Math.round(finished.durationMs / 1000) }, text: finished.path };
    }),
  ],
};

const SITE_CAPABILITY_NAMES = Object.keys(SITE_CAPABILITIES) as SiteCapability[];

function siteOrigin(site: string): string {
  const origin = siteOriginOf(site);
  if (!origin) throw new CommandError(`Not a website’s URL: ${site}`, 'usage');
  return origin;
}

export const browserArea: Area = {
  name: 'browser',
  summary:
    'The Web Browser. Using its tabs, as a person would: the user’s open tabs and pages opened out of their sight in windows of the Assistant’s (tabs, open), read (snapshot, text, screenshot) and worked in (click, type, select, upload, press, scroll, wait, goto), put in front of the user (show) or left to them for what’s theirs (hand-off), as paying always is. And its settings: bookmarks (list, add, edit, move, remove, import and export bookmarks.html, the bookmarks bar), its search engine, Picture-in-Picture, pages’ Nostr comments (read them, draft one), downloading a page’s video, the tabs making sound and muting them, site data, what each site may do, and the sites the user limited for their own sake',
  commands: [
    ...browserTabCommands,
    ...bookmarkCommands,
    ...pageCommentCommands,
    command('browser', 'clear-site-data', 'Delete a site’s cookies and storage, as its site info’s Delete site data (asks on screen first)', [
      { name: 'site', type: 'string', positional: true, help: 'The site’s URL, e.g. https://example.com' },
    ], async (args, ctx) => {
      const site = args.string('site');
      const origin = siteOriginOf(site);
      if (!origin) throw new CommandError(`Not a website’s URL: ${site}`, 'usage');
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const name = origin.slice(origin.indexOf('//') + 2);
      const ok = await ctx.confirm({
        title: `Delete ${name}’s data?`,
        description: `A command asked to delete ${name}’s cookies and everything it saved on this computer, signing you out of it.`,
        action: 'Delete',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(browser.clearSiteData(origin, false));
      return { text: `Deleted ${name}’s data` };
    }),
    command('browser', 'download-video', 'Save a page’s video (or audio) to Downloads, as the Web Browser’s Download Video does, from any site yt-dlp knows (YouTube’s included), with the browser’s cookies for it; waits until it’s saved', [
      { name: 'url', type: 'string', positional: true, help: 'The page’s address, e.g. https://www.youtube.com/watch?v=…' },
      { name: 'format', type: 'string', optional: true, help: 'The best quality (default), video up to a height, or the sound alone as an M4A', choices: VIDEO_DOWNLOAD_FORMATS.map((f) => f.format) },
      { name: 'no-wait', type: 'boolean', optional: true, help: 'Start it and return, without waiting for it to finish' },
    ], async (args) => {
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const url = args.string('url');
      if (!/^https?:\/\//i.test(url)) throw new CommandError(`Not a website’s address: ${url}`, 'usage');
      const format = (args.optString('format') ?? 'best') as VideoDownloadFormat;
      const wait = !args.optBool('no-wait');
      // Reports can come before the id does: keep them until it's known.
      const seen = new Map<number, DownloadInfo>();
      let settle: ((info: DownloadInfo) => void) | null = null;
      let id: number | null = null;
      const unsubscribe = wait
        ? browser.onDownload((info) => {
          if (info.state === 'progressing') return;
          if (id === null) seen.set(info.id, info);
          else if (info.id === id) settle?.(info);
        })
        : () => {};
      try {
        id = await call(browser.downloadVideo({ url, format }));
        if (id === null) throw new CommandError('The video couldn’t be downloaded');
        if (!wait) return { data: { id }, text: 'Downloading to Downloads' };
        const started = id;
        const done = seen.get(started) ?? (await new Promise<DownloadInfo>((resolve) => { settle = resolve; }));
        if (done.state === 'completed') return { data: { path: done.savePath, bytes: done.receivedBytes }, text: done.savePath };
        if (done.state === 'cancelled') throw new CommandError('The download was canceled');
        throw new CommandError(done.error ?? 'The video couldn’t be downloaded');
      } finally {
        unsubscribe();
      }
    }),
    command('browser', 'pip', 'Float a tab’s playing video above every workspace, or return it to the page', [
      { name: 'tab', type: 'number', positional: true, help: 'The tab’s id (din browser audio lists tabs making sound)' },
      { name: 'off', type: 'boolean', optional: true, help: 'Return the video to the page' },
    ], async (args) => {
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const exit = !!args.optBool('off');
      if (!(await call(browser.setPictureInPicture(args.number('tab'), exit)))) {
        throw new CommandError(exit ? 'That tab has no Picture-in-Picture video' : 'No playing video in that tab could enter Picture-in-Picture');
      }
      return { text: exit ? 'Returned the video to its tab' : 'Opened the video in Picture-in-Picture' };
    }),
    command('browser', 'audio', 'The tabs making sound, and those muted, as the speakers on their tabs show', [], async () => {
      const states = await call(listTabAudio());
      if (states === null) throw new CommandError('Tabs’ sound needs Din’s Electron host');
      const rows = states.map((s) => ({ id: s.wcId, state: s.muted ? 'muted' : 'playing', title: s.title, url: s.url }));
      return { data: rows, text: rows.length ? rows.map((r) => `${r.id}\t${r.state}\t${r.title || r.url}`).join('\n') : 'No tab is making sound' };
    }),
    command('browser', 'mute', 'Mute a tab, or unmute it, as the speaker on the tab does', [
      { name: 'tab', type: 'string', positional: true, rest: true, help: 'Its id (din browser audio), or words of its title or address' },
      { name: 'off', type: 'boolean', optional: true, help: 'Unmute it instead' },
    ], async (args) => {
      const query = args.string('tab').trim();
      const muted = !args.optBool('off');
      let wcId = /^\d+$/.test(query) ? Number(query) : null;
      if (wcId === null) {
        const states = (await call(listTabAudio())) ?? [];
        const words = query.toLowerCase();
        const matches = states.filter((s) => `${s.title} ${s.url}`.toLowerCase().includes(words));
        if (matches.length === 0) throw new CommandError(`No tab making sound matches “${query}” (din browser audio)`);
        if (matches.length > 1) throw new CommandError(`More than one tab matches “${query}”: give its id (din browser audio)`);
        wcId = matches[0].wcId;
      }
      if (!(await call(setTabMuted(wcId, muted)))) throw new CommandError(`No tab ${wcId}`);
      return { text: muted ? 'Muted' : 'Unmuted' };
    }),
    command('browser', 'search-engine', 'The search engine the address bar and a page’s right-click Search use, as Browser Settings → Search engine has it; or choose another', [
      { name: 'engine', type: 'string', positional: true, optional: true, choices: SEARCH_ENGINES.map((e) => e.id), help: 'The engine to use; without it, the one chosen' },
    ], async (args) => {
      const id = args.optString('engine') as SearchEngineId | undefined;
      if (id) setSearchEngine(id);
      const engine = getSearchEngine();
      return { data: { id: engine.id, name: engine.name, url: engine.url }, text: id ? `The browser searches with ${engine.name}` : engine.name };
    }),
    command('browser', 'draw-pages', 'Whether Din draws your own tabs’ pages itself, so nothing the Assistant does can take your keyboard, as Browser Settings → Draw pages in Din has it; or change that (for tabs opened from then on; the Assistant’s always are)', [
      { name: 'draw', type: 'string', positional: true, optional: true, choices: ['on', 'off'], help: 'on: Din draws them; off: they’re embedded as before. Without it, how it is' },
    ], async (args) => {
      const choice = args.optString('draw');
      if (choice) setDrawPages(choice === 'on');
      const on = getDrawPages();
      return { data: { on }, text: on ? 'Din draws your tabs’ pages itself' : 'Your tabs’ pages are embedded' };
    }),
    command('browser', 'ask-where-to-save', 'Whether a download asks where to save it in Din’s picker, or goes straight to ~/Downloads, as Browser Settings → Ask where to save each download has it; or change that', [
      { name: 'ask', type: 'string', positional: true, optional: true, choices: ['on', 'off'], help: 'on: ask for each download; off: save to ~/Downloads. Without it, how it is' },
    ], async (args) => {
      const choice = args.optString('ask');
      if (choice) await call(setAskWhereToSave(choice === 'on'));
      const ask = await getAskWhereToSave();
      return { data: { ask }, text: ask ? 'Each download asks where to save it' : 'Downloads go straight to ~/Downloads' };
    }),
    command('browser', 'site-permissions', 'What a site may do, as its site info shows: camera, microphone, location, notifications, background refresh, the clipboard, and the devices (WebHID, WebUSB, serial) chosen for it', [
      { name: 'site', type: 'string', positional: true, help: 'The site’s URL, e.g. https://example.com' },
    ], async (args) => {
      const origin = siteOrigin(args.string('site'));
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const { permissions, devices } = await call(browser.getSiteInfo(origin, false));
      const rows = SITE_CAPABILITY_NAMES.map((capability) => ({
        capability,
        name: SITE_CAPABILITIES[capability].name,
        answer: permissions[capability] === undefined ? 'ask' : permissions[capability] ? 'allow' : 'block',
      }));
      // Each device it was given is a row of its own, allowed.
      const deviceRows = devices.map(({ type, name, detail }) => ({ capability: 'device', name, answer: 'allow', type, detail }));
      return {
        data: [...rows, ...deviceRows],
        text: [
          ...rows.map((r) => `${r.capability}\t${r.answer}`),
          ...deviceRows.map((d) => `device\t${d.name}${d.detail ? ` (${d.detail})` : ''}`),
        ].join('\n'),
      };
    }),
    command('browser', 'forget-device', 'Take back a device (WebHID, WebUSB, serial) chosen for a site in its device chooser, as its site info’s Forget does; the page keeps one it has open until it reloads', [
      { name: 'site', type: 'string', positional: true, help: 'The site’s URL, e.g. https://example.com' },
      { name: 'device', type: 'string', positional: true, optional: true, help: 'Part of the device’s name or USB ids, as din browser site-permissions lists it; without it, every device' },
    ], async (args) => {
      const origin = siteOrigin(args.string('site'));
      const query = args.optString('device')?.toLowerCase();
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const { devices } = await call(browser.getSiteInfo(origin, false));
      const matches = query ? devices.filter((d) => `${d.name} ${d.detail}`.toLowerCase().includes(query)) : devices;
      const site = origin.slice(origin.indexOf('//') + 2);
      if (matches.length === 0) {
        throw new CommandError(query ? `${site} has no device matching “${args.optString('device')}”` : `${site} has no devices`);
      }
      for (const device of matches) await call(browser.forgetSiteDevice(origin, device.key, false));
      return {
        data: matches.map(({ type, name, detail }) => ({ type, name, detail })),
        text: `Forgot ${matches.map((d) => d.name).join(', ')} for ${site}`,
      };
    }),
    command('browser', 'site-permission', 'Allow or block something for a site, or have it ask again, as its site info does (asks on screen first to allow)', [
      { name: 'site', type: 'string', positional: true, help: 'The site’s URL, e.g. https://example.com' },
      { name: 'capability', type: 'string', positional: true, help: 'What it may do', choices: SITE_CAPABILITY_NAMES },
      { name: 'answer', type: 'string', positional: true, help: 'Allow it, block it, or have the site ask', choices: ['allow', 'block', 'ask'] },
    ], async (args, ctx) => {
      const origin = siteOrigin(args.string('site'));
      const capability = args.string('capability') as SiteCapability;
      const answer = args.string('answer');
      const browser = need(getBrowserBridge(), 'The Web Browser');
      const name = origin.slice(origin.indexOf('//') + 2);
      const { name: what, label } = SITE_CAPABILITIES[capability];
      if (answer === 'allow') {
        const action = `${label.charAt(0).toLowerCase()}${label.slice(1)}`;
        const ok = await ctx.confirm({
          title: `Let ${name} ${action}?`,
          description: `A command asked to let ${name} ${action} without asking you first. You can change it from the icon beside its address.`,
          action: 'Allow',
        });
        if (!ok) throw new CommandError('You didn’t allow it');
      }
      await call(browser.setSitePermission(origin, capability, answer === 'ask' ? null : answer === 'allow', false));
      return { text: `${what} for ${name}: ${answer}` };
    }),
    command('browser', 'site-limits', 'The sites the user limited (a pause before opening, a daily allowance, or a block), and their time on each today', [], async () => {
      const limits = need(getSiteLimitsBridge(), 'Site limits');
      const settings = await call(limits.get());
      const rows = settings.limits.map((limit) => ({
        site: limit.site,
        mode: limit.mode,
        ...(limit.mode === 'daily' ? { minutes: limit.minutes } : {}),
        secondsToday: Math.round(settings.usage[limit.site]?.seconds ?? 0),
        triesToday: settings.usage[limit.site]?.attempts ?? 0,
      }));
      return {
        data: rows,
        text: settings.limits.length
          ? settings.limits
            .map((l) => `${l.site}\t${describeLimit(l)}\t${formatSpent(settings.usage[l.site]?.seconds ?? 0)} today`)
            .join('\n')
          : 'No sites are limited',
      };
    }),
    command('browser', 'site-limit', 'Limit a site, as its site info’s Limit this site does: pause before opening it, give it some minutes a day, or block it; or lift its limit (changing or lifting one asks on screen first)', [
      { name: 'site', type: 'string', positional: true, help: 'The site, e.g. reddit.com (its subdomains are covered too)' },
      { name: 'limit', type: 'string', positional: true, help: 'Pause before opening it, a daily allowance, block it, or none to lift its limit', choices: ['pause', 'daily', 'block', 'none'] },
      { name: 'minutes', type: 'integer', optional: true, help: `The daily allowance in minutes: ${DAILY_MINUTES.join(', ')} (default 30)` },
    ], async (args, ctx) => {
      const limits = need(getSiteLimitsBridge(), 'Site limits');
      const choice = args.string('limit');
      const minutes = args.optNumber('minutes') ?? 30;
      if (choice === 'daily' && !DAILY_MINUTES.includes(minutes)) {
        throw new CommandError(`The minutes a day are one of ${DAILY_MINUTES.join(', ')}`, 'usage');
      }
      let host: string;
      try {
        host = new URL(/^[a-z]+:\/\//i.test(args.string('site')) ? args.string('site') : `https://${args.string('site')}`).hostname;
      } catch {
        throw new CommandError(`Not a website: ${args.string('site')}`, 'usage');
      }
      const current = await call(limits.status(host));
      const next = choice === 'none' ? null : { mode: choice as SiteLimitMode, minutes };
      // The user set their limits for themselves: a command doesn't get to
      // loosen one without them.
      if (current.limit) {
        const ok = await ctx.confirm({
          title: next ? `Change the limit on ${current.site}?` : `Remove the limit on ${current.site}?`,
          description: next
            ? `A command asked to change ${current.site} from “${describeLimit(current.limit)}” to “${describeLimit({ mode: next.mode, minutes })}”.`
            : `A command asked to lift your limit on ${current.site} (“${describeLimit(current.limit)}”).`,
          action: next ? 'Change' : 'Remove',
        });
        if (!ok) throw new CommandError('You didn’t allow it');
      } else if (!next) {
        return { text: `${current.site} isn’t limited` };
      }
      const site = await call(limits.set(host, next));
      return { text: next ? `${site}: ${describeLimit({ mode: next.mode, minutes })}` : `${site} is no longer limited` };
    }),
  ],
};

export const openArea: Area = {
  name: 'open',
  summary: 'Open a file, folder or link in the app that opens it',
  commands: [
    bare(command('open', 'open', 'Open files, folders, URLs, nostr:, blossom:, mailto:, magnet:, bitcoin:, monero: and other links', [
      { name: 'targets', type: 'string', positional: true, rest: true, help: 'What to open' },
    ], async (args, ctx) => {
      const targets = args.list('targets');
      if (targets.length === 0) throw new CommandError('Name something to open', 'usage');
      for (const target of targets) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
          ctx.openUrl(target);
          continue;
        }
        const fs = need(getFsBridge(), 'Files');
        const path = resolvePath(target, ctx.cwd);
        const stat = await call(fs.stat(path));
        await call(openPath(path, stat.kind, { open: ctx.actions.open, openUrl: ctx.openUrl, getApp: ctx.apps.getApp }));
      }
    })),
  ],
};

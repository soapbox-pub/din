// Built-in apps at din://<id>/ (docs/README.md, docs/security-model.md), and
// apps from folders at din+file://<hash>/ (din-file-apps.mts serves those).
//
// Each app window is a <webview> in its own session (persist:din-apps), at an
// origin of its own, in a process of its own. This module serves the apps'
// files on that session, makes the ports that connect each app to the
// desktop (and, for apps granted fs or pty, straight to main), and
// keeps app guests pinned to their own origin.
// Apps print with the web's print(), as pages do (print-preload.cjs, on this
// session too).
//
// Trust: an app's preload may ask for its desktop port, and gets one only
// from a main frame in a webview the shell hosts, in this session; the app id
// is the host of the frame's origin, never anything the app says. System
// ports (fs, pty) are made only when the shell asks (dinos.apps.grant), bound to one
// app and one permission, and every call on them is checked against both.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ipcMain, MessageChannelMain, net, session, webContents } from 'electron';
import { LOCAL_FILE_SCHEME, serveLocalFile, trashedFrom } from './files.mts';
import { invokeHandlers, sendHandlers } from './ipc-registry.mts';
import { argsForDin, argsFromDin, valueForDin } from './windows-paths.mts';
import { fetchAbort, fetchAbortAll, fetchRead, fetchStart, type NappFetchRequest } from './napp-fetch.mts';
import { ptyRoutes } from './pty-routes.mts';
import type { VolumesState } from './volumes.mts';
import { fullscreenGuestFrame } from './guest-fullscreen.mts';
import type { MessagePortMain } from 'electron';

export const DIN_SCHEME = 'din';
/** Apps from folders the user added (electron/din-file-apps.mts). */
export const DIN_FILE_SCHEME = 'din+file';
export const DIN_APPS_PARTITION = 'persist:din-apps';

/** What a din:// app's id may look like: the host of its origin. */
const APP_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A din+file:// app's host: the sha256 of its folder's path, in base32. */
const FILE_HOST = /^[a-z2-7]{52}$/;

/** What a din+file://<host>/ app's id is: `file-<host>`. */
const FILE_APP_PREFIX = 'file-';

/** Whether an app id is a din+file:// app's (no din:// app may have one). */
export function isFileAppId(id: string): boolean {
  return id.startsWith(FILE_APP_PREFIX) && FILE_HOST.test(id.slice(FILE_APP_PREFIX.length));
}

/** The id of the app from a folder at din+file://<host>/. */
export function fileAppId(host: string): string {
  return FILE_APP_PREFIX + host;
}

/** An app's origin: din+file://<host> for one from a folder, else din://<id>. */
export function appOrigin(appId: string): string {
  return isFileAppId(appId) ? `${DIN_FILE_SCHEME}://${appId.slice(FILE_APP_PREFIX.length)}` : `${DIN_SCHEME}://${appId}`;
}

/** The permissions whose bridges get a port straight to main, and the IPC channels each reaches. */
const SYSTEM_PERMISSIONS = {
  fs: /^fs:[a-zA-Z]+$/,
  pty: /^pty:(spawn|write|resize|kill|release|adopt)$/,
  assistant: /^assistant:(status|setEnabled|install|restart|checkUpdate|upgrade|recentModels|request|claude|claudeInstall|claudeLogin|claudeCode|claudeCancel|claudeUsage|git)$/,
  // Answering sudo in a conversation: the Assistant's own cards, never an app
  // that only talks to the agent (askpass.mts).
  'assistant-sudo': /^assistant:(passwords|answerPassword|approve)$/,
  indd: /^indd:convert$/,
  volumes: /^volumes:(state|mount|unlock|eject)$/,
  // Checking on Din Drive and turning it on; its trash stays the desktop's.
  drive: /^drive:(state|setup)$/,
  mail: /^mail:(accounts|discover|addAccount|updateAccount|removeAccount|mailboxes|messages|message|conversation|attachment|attachmentPreview|setFlags|labels|createLabel|updateLabel|deleteLabel|setLabels|markAllRead|avatar|avatarLookups|setAvatarLookups|inboxTabs|setInboxTabs|tabCounts|tabRules|setTabRule|move|remove|send|saveDraft|subscriptions|unsubscribe|unsubscribeMessage|rules|saveRule|deleteRule|orderRules|block|unblock|applyRules|syncRules|rulesScript)$/,
  // The GnuPG keyring, beside the vault in Passwords: listing, making,
  // importing (bytes from a file the user handed the app), a key's public
  // half, removing (file-signatures.mts). Never signing, or a path.
  gpg: /^file-signatures:(keyring|create-key|preview-key-data|import-key-data|public-key|remove-key)$/,
  passwords: /^passwords:(state|create|createWithComputerPassword|unlock|lock|setAutoUnlock|forgetNever|changePassword|list|get|save|batch|setFavorite|move|trash|restore|removePasskey|deleteForever|emptyTrash|createGroup|renameGroup|deleteGroup|import|generate|copy)$/,
  phone: /^phone:(state|conversations|messages|contacts|send|markRead|deleteConversation|refresh)$/,
  vms: /^vms:(status|list|create|install|retryInstall|cancelInstall|update|remove|start|shutdown|forceStop|pause|resume|reset|setCdrom|resizeDisk|snapshots|takeSnapshot|restoreSnapshot|deleteSnapshot|openDisplay|displayWrite|closeDisplay)$/,
  games: /^games:(status|library|play|stop|setFavorite|setVersion|resumeImage|forgetResume)$/,
  // Writing disk images to USB drives; usb-flasher.mts and its helper check
  // the drive, and the image is read as the user.
  flasher: /^flasher:(status|inspect|flash|cancel|reset)$/,
  // Trezor hardware wallets and the wallets kept watch-only (trezor.mts).
  // The device's own screen and buttons confirm what it signs or changes.
  trezor: /^trezor:(state|refresh|openHidden|publicKeys|address|signTx|signMessage|verifyMessage|applySettings|changePin|setup|backup|recover|wipe|lock|answer|cancel|saveWallet|removeWallet|setLabel|setServer|pair|unpair)$/,
  // BitTorrent transfers, by Din's own Transmission (torrents.mts).
  torrents: /^torrents:(status|list|detail|inspect|add|start|stop|verify|reannounce|remove|setFiles|setLocation|setSettings|testPort|reveal|open)$/,
  // Servers: Umbrel apps, from app stores or the user's folders, by rootless Podman (servers.mts).
  servers: /^servers:(status|list|catalog|stores|addStore|removeStore|install|addFile|publishable|start|stop|restart|update|detach|configure|approve|logs|stats|remove)$/,
  // Installing the optional feature something of the app's needs (Studio's
  // transcripts, Files' archives), as Settings → Optional Features does.
  features: /^features:(state|install)$/,
  capture: /^capture:(status|pointer|pointerImage|takes|take|rename|projects|project|createProject|openProject|updateProject|importBegin|importEnd|begin|end|open|write|close|transcribe|destinations|saveDestination|removeDestination|streamStart|streamWrite|streamStop)$/,
  // din.fetch: requests without CORS to the hosts the manifest's `din.fetch`
  // names (napp-fetch.mts, answered here, not by an IPC handler).
  fetch: /^fetch:(start|read|abort)$/,
} as const;
export type SystemPermission = keyof typeof SYSTEM_PERMISSIONS;

/** Events main pushes to the shell on a bridge's channels, which granted apps hear too. */
const SYSTEM_PUSHES: Record<SystemPermission, RegExp | null> = {
  fs: /^fs:changed$/,
  // A pty's output goes to the sender that spawned it.
  pty: null,
  assistant: /^assistant:(status|event)$/,
  'assistant-sudo': null,
  indd: null,
  volumes: /^volumes:(changed|event)$/,
  drive: null,
  mail: /^mail:changed$/,
  gpg: /^file-signatures:changed$/,
  passwords: /^passwords:changed$/,
  phone: /^phone:(changed|messages|incoming)$/,
  // A screen's bytes go to the sender that opened it.
  vms: /^vms:changed$/,
  games: /^games:changed$/,
  flasher: /^flasher:changed$/,
  trezor: /^trezor:changed$/,
  torrents: /^torrents:changed$/,
  servers: /^servers:(changed|catalog)$/,
  capture: /^capture:(state|changed|projectChanged|streamEnded)$/,
  fetch: null,
  features: /^features:changed$/,
};

/**
 * Events made here for calls arriving on a granted bridge port. The shell's
 * sender check accepts them (isBridgeEvent), which is safe because only
 * channels the port's permission covers are ever dispatched with one.
 */
const bridgeEvents = new WeakMap<object, string>();

/** Whether an IPC event stands for a call on a granted bridge port. */
export function isBridgeEvent(event: unknown): boolean {
  return typeof event === 'object' && event !== null && bridgeEvents.has(event);
}

/** Fixed volumes are for the desktop and Files, not other apps with a volumes grant. */
export function canManageFixedVolumes(event: Electron.IpcMainInvokeEvent): boolean {
  const appId = bridgeEvents.get(event);
  return appId === undefined || appId === 'file-browser';
}

export function removableVolumes(state: VolumesState): VolumesState {
  return { ...state, volumes: state.volumes.filter((volume) => volume.removable) };
}

// ---------------------------------------------------------------------------
// Guests
// ---------------------------------------------------------------------------

/** The apps' session. */
export function appsSession(): Electron.Session {
  return session.fromPartition(DIN_APPS_PARTITION);
}

/**
 * The app id of a din:// or din+file:// URL or origin, or null. Compares
 * scheme and host, never `URL.origin` ('null' for custom schemes).
 */
export function appIdOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === `${DIN_FILE_SCHEME}:`) return FILE_HOST.test(parsed.hostname) ? fileAppId(parsed.hostname) : null;
    if (parsed.protocol !== `${DIN_SCHEME}:`) return null;
    return APP_ID.test(parsed.hostname) && !isFileAppId(parsed.hostname) ? parsed.hostname : null;
  } catch {
    return null;
  }
}

/** Whether a built-in app has this id. */
export function isBuiltInApp(id: string): boolean {
  if (!options || !APP_ID.test(id)) return false;
  const dir = options.devUrl
    ? path.resolve(import.meta.dirname, '..', 'src', 'apps', id)
    : path.join(options.distDir, 'src', 'apps', id);
  return fs.existsSync(path.join(dir, 'index.html'));
}

/** Whether a WebContents is a built-in app's window. */
export function isAppGuest(contents: Electron.WebContents | null | undefined): boolean {
  return !!contents && !contents.isDestroyed() && contents.getType() === 'webview' && contents.session === appsSession();
}

interface Options {
  /** The built web app (dist/): apps are under src/apps/<id>/ in it. */
  distDir: string;
  /** The Vite dev server, in development: app files are fetched from it. */
  devUrl: string | undefined;
  /** The shell's WebContents, if it's up. */
  shell: () => Electron.WebContents | null;
  assertShellSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  isShellSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => boolean;
  /** Paths no granted fs bridge may touch (Din's own profile, with the desktop's storage). */
  protectedPaths: () => string[];
  /** An app the `din` command runs (electron/din-launch.mts) answers for its own files; null for any other id. */
  serveLaunched: (appId: string, request: Request) => Promise<Response> | null;
}

let options: Options | null = null;

/** Serve the apps, and answer their preloads and the shell. Call once the app is ready. */
export function registerDinApps(opts: Options, preloadPath: string): void {
  options = opts;
  const s = appsSession();
  s.protocol.handle(DIN_SCHEME, (request) => serve(request));
  s.protocol.handle(LOCAL_FILE_SCHEME, (request) => serveFileUrl(request));
  s.registerPreloadScript({ id: 'din-app', type: 'frame', filePath: preloadPath });
  // Apps get what a document app needs and nothing that would prompt. An
  // app granted capture (Studio) has the camera, the microphone and the
  // screen too: the whole screen, as the shell draws it, with no picker,
  // since choosing to record in the app is the choice. One granted camera
  // (Camera) has the camera and the microphone, never the screen:
  // getDisplayMedia arrives as 'media' naming no device, so a request must
  // name only video and audio. One granted microphone (the Assistant) has
  // the microphone alone: a request must name only audio.
  const allowed = new Set(['clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock']);
  const captures = (contents: Electron.WebContents | null | undefined) => !!contents && grants.get(contents.id)?.has('capture') === true;
  const cameras = (contents: Electron.WebContents | null | undefined) => !!contents && cameraGrants.has(contents.id);
  const microphones = (contents: Electron.WebContents | null | undefined) => !!contents && microphoneGrants.has(contents.id);
  const devicesOnly = (types: readonly string[]) => types.length > 0 && types.every((t) => t === 'video' || t === 'audio');
  const audioOnly = (types: readonly string[]) => types.length > 0 && types.every((t) => t === 'audio');
  // A page an app previews in a frame (a server on this computer, a page's
  // folder) is none of the app: it gets none of the app's permissions.
  const previewedPage = (url: string | undefined) => !!url && (/^https?:/i.test(url) || url.startsWith(`${LOCAL_FILE_SCHEME}:`));
  s.setPermissionRequestHandler((contents, permission, callback, details) => {
    const types = 'mediaTypes' in details ? (details.mediaTypes ?? []) : [];
    if (previewedPage(details.requestingUrl)) return callback(false);
    if (permission === 'fullscreen') {
      void fullscreenGuestFrame(opts.shell(), contents, details).then(() => callback(true));
      return;
    }
    callback(
      allowed.has(permission) ||
        ((permission === 'media' || permission === 'display-capture') && captures(contents)) ||
        (permission === 'media' && cameras(contents) && devicesOnly(types)) ||
        (permission === 'media' && microphones(contents) && audioOnly(types)),
    );
  });
  s.setPermissionCheckHandler(
    (contents, permission, origin, details) =>
      !previewedPage(origin) &&
      !previewedPage(details.requestingUrl) &&
      (allowed.has(permission) ||
        (permission === 'media' && captures(contents)) ||
        (permission === 'media' && cameras(contents) && (details.mediaType === 'video' || details.mediaType === 'audio')) ||
        (permission === 'media' && microphones(contents) && details.mediaType === 'audio')),
  );
  s.setDisplayMediaRequestHandler((request, callback) => {
    const requester = request.frame ? webContents.fromFrame(request.frame) : undefined;
    const shell = opts.shell();
    // Din's whole frame, which Studio crops to the primary display itself
    // (capture.mts's screenRect): never the Assistant's area beside it.
    if (!shell || !request.videoRequested || !captures(requester)) callback({});
    else callback({ video: shell.mainFrame });
  });

  // An app's preload asking for its port to the desktop.
  ipcMain.on('din-app:connect', (event) => {
    const contents = event.sender;
    const frame = event.senderFrame;
    const shell = opts.shell();
    if (!frame || frame !== contents.mainFrame || !isAppGuest(contents) || !shell) return;
    if (contents.hostWebContents !== shell) return;
    const appId = appIdOf(frame.origin);
    if (!appId) return;
    // A reload reconnects: the old document's grants go with it.
    revokeAll(contents.id);
    const { port1, port2 } = new MessageChannelMain();
    shell.postMessage('dinos-apps:port', { webContentsId: contents.id, appId }, [port1]);
    frame.postMessage('din-app:port', null, [port2]);
  });

  ipcMain.handle('dinos-apps:grant', (event, wcId, permission, roots) => {
    opts.assertShellSender(event);
    if (typeof permission !== 'string' || !(permission in SYSTEM_PERMISSIONS)) throw new Error('Unknown permission');
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    // fetch: only to these hosts, which the manifest names.
    if (permission === 'fetch') {
      const hosts = Array.isArray(roots) ? roots.filter((h): h is string => typeof h === 'string' && FETCH_HOST.test(h)).map((h) => h.toLowerCase()) : [];
      if (hosts.length === 0) throw new Error('fetch needs the hosts it reaches');
      grant(contents, 'fetch', null, new Set(hosts));
      return null;
    }
    // fs, scoped: only under these folders (and those added later).
    let scope: Map<string, boolean> | null = null;
    if (permission === 'fs' && Array.isArray(roots)) {
      scope = new Map();
      for (const r of roots) {
        const { path: root, writable } = (r ?? {}) as { path?: unknown; writable?: unknown };
        if (typeof root === 'string') addRoot(scope, root, writable === true);
      }
    }
    grant(contents, permission as SystemPermission, scope);
    // An app with fs reaches files by path anyway: it gets a URL base to
    // load any of them from (din-file://<token>/<absolute path>), so a
    // folder of thumbnails costs no round trip each.
    if (permission === 'fs') {
      const token = randomUUID();
      const appId = appIdOf(contents.getURL());
      if (appId) fsUrlBases.set(token, { wcId: contents.id, appId });
      return `${LOCAL_FILE_SCHEME}://${token}`;
    }
    return null;
  });

  // `background`: the window may give its app a schedule (registration.periodicSync,
  // din-app-workers.mts), and with `notifications` its worker may notify. No port:
  // what the app's page asks is checked against this.
  ipcMain.handle('dinos-apps:grantBackground', (event, wcId, grantOptions) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    const appId = appIdOf(contents.getURL());
    if (!appId) throw new Error('Not an app');
    const notifications = (grantOptions as { notifications?: unknown } | null)?.notifications === true;
    backgroundGrants.set(contents.id, { appId, notifications });
    appBackgroundGrants.set(appId, { notifications });
  });

  // `nostr`: the app's service worker gets self.nostr, the signer its windows
  // have as window.nostr (din-app-workers.mts). Kept for the app, not the
  // window, until Din quits: the worker signs with every window closed.
  ipcMain.handle('dinos-apps:grantNostr', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    const appId = appIdOf(contents.getURL());
    if (!appId) throw new Error('Not an app');
    nostrApps.add(appId);
  });

  // `camera`: the camera and the microphone in the app's page. No port: the
  // permission handlers above check it.
  ipcMain.handle('dinos-apps:grantCamera', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    cameraGrants.add(contents.id);
  });

  // `microphone`: the microphone alone in the app's page, as `camera` is checked.
  ipcMain.handle('dinos-apps:grantMicrophone', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    microphoneGrants.add(contents.id);
  });

  // `preview`: frames of a server on this computer and of pages it's given
  // URLs for (pageUrl). No port: navigation is checked against this.
  ipcMain.handle('dinos-apps:grantPreview', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    previewGrants.add(contents.id);
  });

  // An app whose manifest has `din.ownsZoomKeys`: Ctrl+Shift+=, Ctrl+Shift+-
  // and Ctrl+Shift+0 are its own (Superscript, a terminal's font size), not
  // the desktop's app zoom (forwardAppZoom in main.mts).
  ipcMain.handle('dinos-apps:ownZoomKeys', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || contents.hostWebContents !== opts.shell()) throw new Error('Not an app');
    zoomKeyOwners.add(contents.id);
  });

  // A URL an app granted `preview` can frame a web page from: the HTML file
  // the desktop checked it may read, under a token whose files are only
  // those in the page's own folder, so its scripts, styles and pictures load
  // and nothing beside them does. Never a folder holding home or Din's own
  // files: the page would reach all of it.
  ipcMain.handle('dinos-apps:pageUrl', (event, wcId, file) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || !previewGrants.has(contents.id)) throw new Error('Not an app that previews pages');
    if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || isProtectedPath(file)) throw new Error('No such file');
    let real: string;
    try {
      real = fs.realpathSync.native(file);
      if (!fs.statSync(real).isFile()) throw new Error('Not a file');
    } catch {
      throw new Error('No such file');
    }
    const root = path.dirname(real);
    if (holdsHomeOrProtected(root)) throw new Error('Put the page in a folder of its own: its whole folder is shown with it');
    const appId = appIdOf(contents.getURL());
    if (!appId) throw new Error('Not an app');
    const token = randomUUID();
    pageUrls.set(token, { root, wcId: contents.id });
    return `${LOCAL_FILE_SCHEME}://${token}/${encodeURIComponent(path.basename(real))}`;
  });

  ipcMain.handle('dinos-apps:revoke', (event, wcId, permission) => {
    opts.assertShellSender(event);
    if (typeof wcId === 'number' && typeof permission === 'string') revoke(wcId, permission as SystemPermission);
  });

  // Another folder a scoped fs grant reaches (the folder of a file the user
  // handed the app, for apps with file-folders), writable or not.
  ipcMain.handle('dinos-apps:addFsRoot', (event, wcId, root, writable) => {
    opts.assertShellSender(event);
    const entry = typeof wcId === 'number' ? grants.get(wcId)?.get('fs') : undefined;
    if (!entry?.roots || typeof root !== 'string') return;
    addRoot(entry.roots, root, writable === true);
  });

  // Whether an app's fs grant reaches each of these paths (for writing, with
  // `write`), as its own calls on the bridge would be checked: what the
  // desktop asks before handing an app a path it named itself.
  ipcMain.handle('dinos-apps:reaches', (event, wcId, paths, write) => {
    opts.assertShellSender(event);
    const entry = typeof wcId === 'number' ? grants.get(wcId)?.get('fs') : undefined;
    if (!Array.isArray(paths)) return [];
    return paths.map((p: unknown) => !!entry && typeof p === 'string' && path.isAbsolute(p) && !p.includes('\0') && reaches(entry, p, write === true));
  });

  // Each path as it resolves now, whether it's Din's own (no app may reach
  // it), and whether it holds home or something of Din's: what the desktop
  // checks a file handle against when it's handed over and each time it's
  // used, so a handle whose file became a link elsewhere reaches nothing.
  ipcMain.handle('dinos-apps:resolve', (event, paths) => {
    opts.assertShellSender(event);
    if (!Array.isArray(paths)) return [];
    return paths.map((p: unknown) => {
      if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) return { real: '', protected: true, holds: true };
      return { real: realish(p), protected: isProtectedPath(p), holds: holdsHomeOrProtected(p) };
    });
  });

  // A URL an app can load a file it was granted from (media, big pictures),
  // streamed with Range support instead of sent whole over its port.
  ipcMain.handle('dinos-apps:fileUrl', (event, wcId, file) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents) || typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('No such file');
    if (isProtectedPath(file)) throw new Error('No such file');
    const appId = appIdOf(contents.getURL());
    if (!appId) throw new Error('Not an app');
    const token = randomUUID();
    fileUrls.set(token, { file: path.resolve(file), real: realish(file), wcId: contents.id, appId });
    return `${LOCAL_FILE_SCHEME}://${token}/${encodeURIComponent(path.basename(file))}`;
  });

  // How long ago the user last pressed a key or clicked in an app window:
  // what the desktop asks before handing over something only a gesture
  // should (the file clipboard).
  ipcMain.handle('dinos-apps:sinceInput', (event, wcId) => {
    opts.assertShellSender(event);
    const at = typeof wcId === 'number' ? lastInput.get(wcId) : undefined;
    return at === undefined ? null : Date.now() - at;
  });

  // Force quit: SIGKILL reaches a renderer stuck in a loop at once, where
  // forcefullyCrashRenderer() waits on it for seconds.
  ipcMain.handle('dinos-apps:kill', (event, wcId) => {
    opts.assertShellSender(event);
    const contents = typeof wcId === 'number' ? webContents.fromId(wcId) : undefined;
    if (!contents || !isAppGuest(contents)) return;
    const pid = contents.getOSProcessId();
    try {
      if (pid > 0) process.kill(pid, 'SIGKILL');
      else contents.forcefullyCrashRenderer();
    } catch {
      contents.forcefullyCrashRenderer();
    }
  });
}

/** Per-guest policy, from main's web-contents-created. */
export function attachAppGuest(contents: Electron.WebContents, src: string, send: (channel: string, payload: unknown) => void): void {
  const appId = appIdOf(src);
  // A blob: URL the app made is its own too (blob:din://<id>/<uuid>): a
  // frame showing a file it holds, as printFile prints a PDF or a picture.
  const home = (url: string) =>
    appId !== null && (appIdOf(url) === appId || (/^blob:/i.test(url) && appIdOf(url.slice(5)) === appId));
  // Pinned to its own origin: scheme and host, top frame and subframes. An
  // app granted `preview` frames pages beside its own: a server on this
  // computer, or a page it was given a URL for (pageUrl), never a top frame.
  const previewed = (url: string, isMainFrame: boolean) => !isMainFrame && previewGrants.has(contents.id) && previewable(url, contents.id);
  contents.on('will-frame-navigate', (event) => {
    if (home(event.url) || previewed(event.url, event.isMainFrame)) return;
    event.preventDefault();
    if (event.isMainFrame && (/^(https?|nsite):\/\//i.test(event.url) || /^(blossom|magnet):/i.test(event.url))) send('crx:openTab', { url: event.url });
  });
  contents.on('will-redirect', (event) => {
    if (!home(event.url) && !previewed(event.url, event.isMainFrame)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|nsite):\/\//i.test(url) || /^(blossom|magnet):/i.test(url)) send('crx:openTab', { url });
    return { action: 'deny' };
  });
  contents.on('unresponsive', () => send('dinos-apps:responsive', { webContentsId: contents.id, responsive: false }));
  contents.on('responsive', () => send('dinos-apps:responsive', { webContentsId: contents.id, responsive: true }));
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) revokeAll(contents.id);
  });
  contents.on('input-event', (_event, input) => {
    if (GESTURES.has(input.type)) lastInput.set(contents.id, Date.now());
  });
  const id = contents.id;
  contents.once('destroyed', () => {
    revokeAll(id);
    lastInput.delete(id);
  });
}

/** When each app window last had a key pressed or a click, by webContents id. */
const lastInput = new Map<number, number>();
const GESTURES = new Set(['rawKeyDown', 'keyDown', 'mouseDown', 'contextMenu', 'gestureTap', 'touchStart']);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } });
}

/**
 * A request from an opaque origin (a sandboxed frame of Din's own build in
 * an app's window, src/frames) may read the answer: Din's built files are
 * the same in every app, and any app reads them from its own origin anyway.
 * Another app's origin is never answered so (no header, so CORS refuses
 * it), and an app the `din` command runs from a folder never.
 */
async function serve(request: Request): Promise<Response> {
  const appId = appIdOf(request.url);
  const launched = options && appId ? options.serveLaunched(appId, request) : null;
  if (launched) return launched;
  const response = await serveBuilt(request);
  if (request.headers.get('origin') !== 'null' || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set('access-control-allow-origin', '*');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function serveBuilt(request: Request): Promise<Response> {
  const opts = options;
  const url = new URL(request.url);
  const appId = appIdOf(request.url);
  if (!opts || !appId) return notFound();
  const pathname = decodeURIComponent(url.pathname);

  if (opts.devUrl) {
    // Vite serves everything: the app's page, its modules, the dev client.
    // Its own module paths are absolute (/@vite/client, /src/…,
    // /node_modules/…); anything else is relative to the app's page first
    // (./main.tsx), then Din's public files (/icons/…).
    // Main asks for it itself: the page's Origin (din://…) and Sec-Fetch-*
    // headers would read to Vite as a cross-site page fetching its source.
    const accept = request.headers.get('accept');
    // The path set on the dev server's URL, never parsed against it: a path
    // of //host/x would otherwise fetch http://host/x for the page to read.
    const fetchDev = (target: string) => {
      const dev = new URL(opts.devUrl!);
      dev.pathname = target;
      dev.search = url.search;
      return net.fetch(dev.toString(), { headers: accept ? { accept } : {} });
    };
    if (pathname === '/' || pathname === '/index.html') return fetchDev(`/src/apps/${appId}/index.html`);
    // Its service worker, which the build makes sw.js of (vite.config.ts).
    const appSrc = path.resolve(import.meta.dirname, '..', 'src', 'apps', appId);
    if (pathname === '/sw.js' && fs.existsSync(path.join(appSrc, 'sw.ts'))) return fetchDev(`/src/apps/${appId}/sw.ts`);
    if (/^\/(@|node_modules\/|src\/|__)/.test(pathname)) return fetchDev(pathname);
    // Decided by what's on disk: Vite answers a path it doesn't have with
    // its HTML fallback, status 200, so an icon from public/ came back as a
    // page.
    const appDir = path.resolve(import.meta.dirname, '..', 'src', 'apps', appId);
    const own = path.resolve(appDir, `.${pathname}`);
    return fetchDev(own.startsWith(appDir + path.sep) && fs.existsSync(own) ? `/src/apps/${appId}${pathname}` : pathname);
  }

  const appDir = path.join(opts.distDir, 'src', 'apps', appId);
  if (!fs.existsSync(path.join(appDir, 'index.html'))) return notFound();
  const candidates = pathname === '/' ? [path.join(appDir, 'index.html')] : [path.join(appDir, pathname), path.join(opts.distDir, pathname)];
  for (const file of candidates) {
    const resolved = path.resolve(file);
    // Within dist/, and never the desktop's own page.
    if (!resolved.startsWith(path.resolve(opts.distDir) + path.sep)) continue;
    if (path.dirname(resolved) === path.resolve(opts.distDir) && /^(index|404)\.html$/.test(path.basename(resolved))) continue;
    try {
      if (!fs.statSync(resolved).isFile()) continue;
    } catch {
      continue;
    }
    return net.fetch(pathToFileURL(resolved).toString());
  }
  return notFound();
}

/** Files granted to apps as URLs, by the token that is the URL's host. */
const fileUrls = new Map<string, { file: string; real: string; wcId: number; appId: string }>();

function serveFileUrl(request: Request): Promise<Response> | Response {
  let token: string;
  try {
    token = new URL(request.url).hostname;
  } catch {
    return notFound();
  }
  const page = pageUrls.get(token);
  if (page) return servePageFile(request, page.root);
  const grant = fileUrls.get(token);
  if (grant) {
    // Still the file it was, not a link swapped in since.
    if (isProtectedPath(grant.file) || realish(grant.file) !== grant.real) return notFound();
    return serveLocalFile(request, grant.file, { 'access-control-allow-origin': appOrigin(grant.appId) });
  }
  const base = fsUrlBases.get(token);
  const fsGrant = base ? grants.get(base.wcId)?.get('fs') : undefined;
  if (!base || !fsGrant) return notFound();
  let file: string;
  try {
    file = path.resolve(decodeURIComponent(new URL(request.url).pathname));
  } catch {
    return notFound();
  }
  if (isProtectedPath(file) || (fsGrant.roots && !withinRoots(fsGrant.roots, file))) return notFound();
  return serveLocalFile(request, file, { 'access-control-allow-origin': appOrigin(base.appId) });
}

/** Apps granted fs, by the token of the URL base they load files from. */
const fsUrlBases = new Map<string, { wcId: number; appId: string }>();

/** Pages apps preview, by the token of the folder their files come from. */
const pageUrls = new Map<string, { root: string; wcId: number }>();

/** Windows the desktop granted `preview`, by webContents id. */
const previewGrants = new Set<number>();
/** Apps' pages that keep Ctrl+Shift+=, Ctrl+Shift+- and Ctrl+Shift+0 for themselves (`din.ownsZoomKeys`). */
const zoomKeyOwners = new Set<number>();

/** Whether an app's page keeps the app zoom's keys for itself (its manifest's `din.ownsZoomKeys`). */
export function ownsZoomKeys(contents: Electron.WebContents): boolean {
  return zoomKeyOwners.has(contents.id);
}

/** http on this computer's loopback address, any port: a development server. */
function isLoopbackHttp(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
  } catch {
    return false;
  }
}

/** Whether a frame in this window may show `url`: a development server, or one of its own pages. */
function previewable(url: string, wcId: number): boolean {
  if (isLoopbackHttp(url)) return true;
  try {
    const u = new URL(url);
    return u.protocol === `${LOCAL_FILE_SCHEME}:` && pageUrls.get(u.hostname)?.wcId === wcId;
  } catch {
    return false;
  }
}

/**
 * A file of a previewed page, by its path under the page's folder (a
 * folder's index.html for a path ending in /). Readable by the page itself,
 * whose origin is opaque: nothing outside the folder is served.
 */
function servePageFile(request: Request, root: string): Promise<Response> | Response {
  let file: string;
  try {
    const pathname = decodeURIComponent(new URL(request.url).pathname);
    file = path.resolve(root, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`);
  } catch {
    return notFound();
  }
  const real = realish(file);
  if ((real !== root && !real.startsWith(root + path.sep)) || isProtectedPath(real)) return notFound();
  return serveLocalFile(request, real, { 'access-control-allow-origin': '*' }, { page: true });
}

// ---------------------------------------------------------------------------
// System bridge ports
// ---------------------------------------------------------------------------

interface Grant {
  port: MessagePortMain;
  /** The pty sessions this app spawned (or adopted); it may touch no others. */
  ptys: Set<number>;
  /** For a scoped fs grant, the folders it reaches, and whether it may write in each; null for the whole filesystem. */
  roots: Map<string, boolean> | null;
  /** Where the port's pushes go, as the handlers' sender does. */
  send: (channel: string, ...args: unknown[]) => void;
  /** The app it was granted to. */
  appId: string;
  /** For assistant, the conversations this app started (the Assistant app reaches all of them). */
  sessions: Set<string>;
  /** For fetch, the hosts it may reach. */
  hosts: Set<string> | null;
}

/** A host name an app's manifest may give `din.fetch`: a DNS name, no port, no wildcard. */
const FETCH_HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

/** The napp-fetch.mts site an app window's requests are counted against. */
function fetchSite(wcId: number): string {
  return `din-app:${wcId}`;
}

const grants = new Map<number, Map<SystemPermission, Grant>>();

/** Windows the desktop granted `background`, by webContents id. */
const backgroundGrants = new Map<number, { appId: string; notifications: boolean }>();

/** Apps one of whose windows the desktop granted `nostr` since Din started. */
const nostrApps = new Set<string>();

/** Whether an app's worker may use the signer: one of its windows had `nostr`. */
export function hasNostrGrant(appId: string): boolean {
  return nostrApps.has(appId);
}

/** Windows the desktop granted `camera`, by webContents id. */
const cameraGrants = new Set<number>();

/** Windows the desktop granted `microphone`, by webContents id. */
const microphoneGrants = new Set<number>();

/** What the desktop granted an app window for its worker, or null without `background`. */
export function backgroundGrant(wcId: number): { appId: string; notifications: boolean } | null {
  return backgroundGrants.get(wcId) ?? null;
}

/**
 * Apps the desktop granted `background` this session, by app id, with or
 * without `notifications`: what the app's worker may do once its windows
 * are closed.
 */
const appBackgroundGrants = new Map<string, { notifications: boolean }>();

/** What the desktop granted an app for its worker this session, or null without `background`. */
export function appBackgroundGrant(appId: string): { notifications: boolean } | null {
  return appBackgroundGrants.get(appId) ?? null;
}

/** How long ago the user last pressed a key or clicked in any window of an app, or Infinity. */
export function sinceAppInput(appId: string): number {
  let latest = -Infinity;
  for (const [wcId, at] of lastInput) {
    if (at <= latest) continue;
    const contents = webContents.fromId(wcId);
    if (contents && !contents.isDestroyed() && appIdOf(contents.getURL()) === appId) latest = at;
  }
  return Date.now() - latest;
}

function grant(
  contents: Electron.WebContents,
  permission: SystemPermission,
  roots: Map<string, boolean> | null = null,
  hosts: Set<string> | null = null,
): void {
  revoke(contents.id, permission);
  const { port1, port2 } = new MessageChannelMain();
  const entry: Grant = { port: port1, ptys: new Set(), roots, send: () => {}, appId: appIdOf(contents.getURL()) ?? '', sessions: new Set(), hosts };
  let byPermission = grants.get(contents.id);
  if (!byPermission) grants.set(contents.id, (byPermission = new Map()));
  byPermission.set(permission, entry);

  // What the handlers see as their sender: pushes go back down the port.
  const sender = {
    id: contents.id,
    isDestroyed: () => contents.isDestroyed() || grants.get(contents.id)?.get(permission) !== entry,
    send: (channel: string, ...args: unknown[]) => {
      if (!sender.isDestroyed()) port1.postMessage({ push: channel, args: argsForDin(channel, args) });
    },
    once: () => sender,
    on: () => sender,
  };
  entry.send = sender.send;

  port1.on('message', ({ data }) => {
    const { id, channel, args: sent } = (data ?? {}) as { id?: unknown; channel?: unknown; args?: unknown };
    const reply = (message: Record<string, unknown>) => {
      if (typeof id === 'number' && !sender.isDestroyed()) {
        port1.postMessage({ id, ...message, ...('result' in message ? { result: valueForDin(String(channel), message.result) } : {}) });
      }
    };
    if (typeof channel !== 'string' || !Array.isArray(sent) || !SYSTEM_PERMISSIONS[permission].test(channel)) {
      reply({ error: { name: 'DinPermissionError', message: `${String(channel)} isn't covered by ${permission}` } });
      return;
    }
    // Checked, and called, with its paths as the system names them.
    const args = argsFromDin(channel, sent);
    const refusal = checkCall(permission, channel, args, entry);
    if (refusal) {
      reply({ error: { name: 'DinPermissionError', message: refusal } });
      return;
    }
    if (permission === 'fetch') {
      const site = fetchSite(contents.id);
      const allowed = entry.hosts ?? new Set<string>();
      const fail = (error: unknown) => reply({ error: { name: 'TypeError', message: error instanceof Error ? error.message : String(error) } });
      if (channel === 'fetch:start') {
        fetchStart(site, sent[0] as NappFetchRequest, (host) => allowed.has(host)).then((result) => reply({ result }), fail);
      } else if (channel === 'fetch:read') {
        fetchRead(site, sent[0]).then((result) => reply({ result }), fail);
      } else {
        fetchAbort(site, sent[0]);
        reply({ result: null });
      }
      return;
    }
    if (channel === 'pty:release' || channel === 'pty:adopt') {
      try {
        const appId = appIdOf(contents.getURL()) ?? '';
        reply({ result: channel === 'pty:release' ? releasePty(entry, args[0] as number, appId) : adoptPty(entry, args[0], appId) });
      } catch (error) {
        reply({ error: { name: 'NotFoundError', message: error instanceof Error ? error.message : String(error) } });
      }
      return;
    }
    const event = { sender, senderFrame: null, ports: [], returnValue: undefined, reply: () => {} };
    bridgeEvents.set(event, entry.appId);
    const invoke = invokeHandlers.get(channel);
    const fire = sendHandlers.get(channel);
    if (invoke) {
      Promise.resolve()
        .then(() => invoke(event as unknown as Electron.IpcMainInvokeEvent, ...args))
        .then((result) => {
          if (channel === 'pty:spawn' && typeof result === 'number') entry.ptys.add(result);
          if (channel === 'assistant:request') noteSession(entry, args, result);
          reply({ result: permission === 'fs' ? withoutProtected(channel, args, result) : result });
        })
        .catch((error: unknown) => {
          const err = error instanceof Error ? error : new Error(String(error));
          reply({ error: { name: err.name, message: err.message } });
        });
    } else if (fire) {
      try {
        fire(event as unknown as Electron.IpcMainEvent, ...args);
      } catch {
        // Fire-and-forget, like ipcRenderer.send.
      }
      if (channel === 'pty:kill') entry.ptys.delete(args[0] as number);
    } else {
      reply({ error: { name: 'NotFoundError', message: `No handler for ${channel}` } });
    }
  });
  port1.start();
  contents.mainFrame.postMessage('din-app:system', { permission }, [port2]);
}

/** Why a call on a bridge port is refused, or null to let it through. */
function checkCall(permission: SystemPermission, channel: string, args: unknown[], entry: Grant): string | null {
  if (permission === 'pty' && channel !== 'pty:spawn' && channel !== 'pty:adopt' && !entry.ptys.has(args[0] as number)) {
    return 'Not one of this app\'s terminals';
  }
  if (permission === 'assistant' && entry.appId !== 'assistant') return assistantRefusal(channel, args, entry);
  // A disc image a virtual machine reads (setCdrom's, or a config's cdrom):
  // never one of Din's own files.
  if (permission === 'vms') {
    const values = args.flatMap((a) => (a && typeof a === 'object' ? Object.values(a) : [a]));
    const named = values.find((v) => typeof v === 'string' && path.isAbsolute(v) && isProtectedPath(v));
    if (named) return `${path.resolve(named as string)} belongs to Din`;
  }
  if (permission === 'fs') {
    if (entry.roots && !SCOPED_FS.has(channel)) return `${channel} reaches beyond this app's folders`;
    if (entry.roots && channel === 'fs:compress' && Array.isArray(args[1]) && args[1].some((n) => typeof n !== 'string' || n.includes('/'))) {
      return 'Names only, inside the folder';
    }
    if (channel === 'fs:restore') {
      const origin = trashedFrom(args[0]);
      if (!origin || isProtectedPath(origin) || holdsProtected(origin)) return 'Din doesn’t know where this came from';
      if (entry.roots) return `${channel} reaches beyond this app's folders`;
    }
    const written = WRITES[channel] ?? [];
    const whole = WHOLE_TREES.has(channel);
    const named = channel === 'fs:compress' && typeof args[0] === 'string' && Array.isArray(args[1])
      ? args[1].filter((n): n is string => typeof n === 'string').map((n) => path.join(args[0] as string, n))
      : [];
    for (const [i, arg] of [...args, ...named].entries()) {
      if (typeof arg !== 'string' || !path.isAbsolute(arg)) continue;
      if (isProtectedPath(arg)) return `${path.resolve(arg)} belongs to Din`;
      // Copying, moving, deleting or searching a folder above Din's own
      // reaches it as surely as naming it.
      if (whole && holdsProtected(arg)) return `${path.resolve(arg)} holds Din's own files`;
      if (!entry.roots) continue;
      if (!withinRoots(entry.roots, arg)) return `${path.resolve(arg)} is outside this app's folders`;
      if (written.includes(i) && !withinRoots(entry.roots, arg, true)) return `${path.resolve(arg)} is read-only for this app`;
    }
  }
  return null;
}

/**
 * Why an app other than the Assistant can't make an assistant call, or null.
 * One embedding a conversation (CAD) talks to conversations it started, in
 * a folder of its own under ~/.cache/din, and reads the models and agents:
 * not the user's other conversations, their credentials, or sudo's
 * approvals and passwords, which only the Assistant app answers.
 */
function assistantRefusal(channel: string, args: unknown[], entry: Grant): string | null {
  if (/^assistant:(status|recentModels|install|checkUpdate)$/.test(channel)) return null;
  if (channel !== 'assistant:request') return `Only the Assistant app can call ${channel}`;
  const [method, apiPath, body] = args;
  if (typeof method !== 'string' || typeof apiPath !== 'string' || apiPath.includes('..')) return 'Not an OpenCode API path';
  const at = apiPath.split('?')[0];
  if (method === 'GET' && /^\/api\/(session\/active|model|model\/default|agent|command|integration)$/.test(at)) return null;
  if (method === 'POST' && at === '/api/session') {
    const directory = (body as { location?: { directory?: unknown } } | null)?.location?.directory;
    const own = path.join(os.homedir(), '.cache', 'din', `${entry.appId}-assistant`);
    if (typeof directory === 'string' && path.isAbsolute(directory) && path.resolve(directory).startsWith(own + path.sep)) return null;
    return `A conversation of ${entry.appId}'s works in ${own}`;
  }
  const session = /^\/api\/(?:experimental\/)?session\/([^/]+)(\/[^/]+)?/.exec(at);
  if (session && entry.sessions.has(decodeURIComponent(session[1])) && session[2] !== '/move' && session[2] !== '/fork') return null;
  return `${method} ${at} reaches beyond ${entry.appId}'s own conversations`;
}

/** Remember a conversation an app started, so it can go on talking to it. */
function noteSession(entry: Grant, args: unknown[], result: unknown): void {
  if (entry.appId === 'assistant' || args[0] !== 'POST' || args[1] !== '/api/session') return;
  const id = (result as { ok?: unknown; data?: { data?: { id?: unknown } } } | null)?.data?.data?.id;
  if ((result as { ok?: unknown } | null)?.ok === true && typeof id === 'string') entry.sessions.add(id);
}

/** For the fs calls that change files, which of their arguments name what they change. */
const WRITES: Record<string, number[]> = {
  'fs:writeFile': [0], 'fs:mkdir': [0], 'fs:rename': [0, 1], 'fs:copyFile': [1], 'fs:rm': [0],
  'fs:copyInto': [1], 'fs:moveInto': [0, 1], 'fs:move': [0, 1], 'fs:trash': [0], 'fs:chmod': [0],
  'fs:extract': [1], 'fs:compress': [0],
};

/** The fs calls that act on all of a folder's contents, which mustn't take in Din's own files. */
const WHOLE_TREES = new Set([
  'fs:rename', 'fs:copyFile', 'fs:rm', 'fs:copyInto', 'fs:moveInto', 'fs:move', 'fs:trash', 'fs:chmod',
  'fs:extract', 'fs:compress',
]);

/**
 * A search's or listing's result for an app, without anything of Din's own:
 * searching home is fine, finding what's in Din's profile isn't. Its paths
 * are relative to the root searched (args[0]).
 */
function withoutProtected(channel: string, args: unknown[], result: unknown): unknown {
  const root = args[0];
  if (typeof root !== 'string' || !path.isAbsolute(root) || typeof result !== 'object' || result === null || !holdsProtected(root)) {
    return result;
  }
  const ok = (rel: unknown) => typeof rel === 'string' && !isProtectedPath(path.join(root, rel));
  const r = result as Record<string, unknown>;
  if (channel === 'fs:listFiles' && Array.isArray(r.files)) return { ...r, files: r.files.filter(ok) };
  if (channel === 'fs:search' && Array.isArray(r.files)) {
    return { ...r, files: r.files.filter((f) => ok((f as { path?: unknown } | null)?.path)) };
  }
  if (channel === 'fs:find' && Array.isArray(r.entries)) {
    return { ...r, entries: r.entries.filter((e) => ok((e as { name?: unknown } | null)?.name)) };
  }
  return result;
}

/** Whether an fs grant reaches a path (to write it, with `write`). */
function reaches(entry: Grant, file: string, write: boolean): boolean {
  if (isProtectedPath(file)) return false;
  return !entry.roots || withinRoots(entry.roots, file, write);
}

/**
 * What a scoped fs grant may call: everything that names its paths, and
 * nothing that reaches files by other means (the Trash's names, recent
 * files, search across home).
 */
const SCOPED_FS = new Set([
  'fs:homedir', 'fs:stat', 'fs:readdir', 'fs:readFile', 'fs:writeFile', 'fs:mkdir', 'fs:rename', 'fs:copyFile',
  'fs:rm', 'fs:copyInto', 'fs:moveInto', 'fs:move', 'fs:trash', 'fs:details', 'fs:du', 'fs:chmod', 'fs:extract',
  'fs:cancelExtract', 'fs:compress', 'fs:listArchive', 'fs:watch', 'fs:unwatch',
]);

/** A path with its symlinks resolved, as far as it exists (a link inside a root may point anywhere). */
function realish(file: string): string {
  let head = path.resolve(file);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(head), ...tail.reverse());
    } catch {
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(file);
      tail.push(path.basename(head));
      head = parent;
    }
  }
}

/** Whether a path is under one of a grant's roots (one it may write in, with `write`). */
function withinRoots(roots: Map<string, boolean>, file: string, write = false): boolean {
  const resolved = realish(file);
  for (const [root, writable] of roots) {
    if (write && !writable) continue;
    if (resolved === root || resolved.startsWith(root + path.sep)) return true;
  }
  return false;
}

/**
 * Add a folder to a scoped grant, writable or not (a folder added both ways
 * is writable). Never the root, home or a folder holding home, nor one with
 * Din's own files in or above it: a file handed over from there brings only
 * itself.
 */
function addRoot(roots: Map<string, boolean>, folder: string, writable: boolean): void {
  if (!path.isAbsolute(folder) || folder.includes('\0')) return;
  const root = realish(folder);
  const home = realish(os.homedir());
  const holds = (outer: string, inner: string) => inner === outer || inner.startsWith(outer === path.sep ? outer : outer + path.sep);
  if (holds(root, home) || isProtectedPath(root)) return;
  if ((options?.protectedPaths() ?? []).some((p) => holds(root, realish(p)))) return;
  roots.set(root, writable || roots.get(root) === true);
}

/** Terminals on their way between windows of an app, by hand-over token. */
const releasedPtys = new Map<string, { id: number; appId: string; held: [string, unknown[]][]; timer: NodeJS.Timeout }>();

/** How long a released terminal waits to be adopted before its shell ends. */
const PTY_HANDOVER_MS = 15_000;

/** Let go of a terminal for another window of the app to adopt; its output waits meanwhile. */
function releasePty(entry: Grant, id: number, appId: string): string {
  if (!entry.ptys.has(id)) throw new Error('Not one of this app\'s terminals');
  entry.ptys.delete(id);
  const token = randomUUID();
  const held: [string, unknown[]][] = [];
  ptyRoutes.set(id, (channel, ...args) => {
    if (held.length < 10_000) held.push([channel, args]);
  });
  const timer = setTimeout(() => {
    releasedPtys.delete(token);
    ptyRoutes.delete(id);
    const event = { sender: { id: -1, isDestroyed: () => true, send: () => {} } };
    bridgeEvents.set(event, appId);
    try {
      sendHandlers.get('pty:kill')?.(event as unknown as Electron.IpcMainEvent, id);
    } catch {
      // Already gone.
    }
  }, PTY_HANDOVER_MS);
  releasedPtys.set(token, { id, appId, held, timer });
  return token;
}

/** Take over a terminal another window of the same app let go of; resolves with its id. */
function adoptPty(entry: Grant, token: unknown, appId: string): number {
  const released = typeof token === 'string' ? releasedPtys.get(token) : undefined;
  if (!released || released.appId !== appId) throw new Error('No such terminal');
  releasedPtys.delete(token as string);
  clearTimeout(released.timer);
  entry.ptys.add(released.id);
  ptyRoutes.set(released.id, entry.send);
  // What it said in between, after the adopter has its id.
  setImmediate(() => {
    for (const [channel, args] of released.held) entry.send(channel, ...args);
  });
  return released.id;
}

/** Whether a folder holds one of the paths no app may reach (Din's own profile), so taking it whole would take that too. */
function holdsProtected(file: string): boolean {
  const resolved = realish(file);
  return (options?.protectedPaths() ?? []).some((p) => {
    const real = realish(p);
    return real === resolved || real.startsWith(resolved === path.sep ? resolved : resolved + path.sep);
  });
}

/** Whether a folder is home or holds it, or holds Din's own files. */
function holdsHomeOrProtected(file: string): boolean {
  const resolved = realish(file);
  const home = realish(os.homedir());
  return home === resolved || home.startsWith(resolved === path.sep ? resolved : resolved + path.sep) || holdsProtected(file);
}

/** Whether a path is one no app may reach, even with fs (Din's own profile). */
function isProtectedPath(file: string): boolean {
  const resolved = realish(file);
  return (options?.protectedPaths() ?? []).some((p) => {
    const real = realish(p);
    return resolved === real || resolved.startsWith(real + path.sep);
  });
}

function revoke(wcId: number, permission: SystemPermission): void {
  const byPermission = grants.get(wcId);
  const entry = byPermission?.get(permission);
  if (!entry) return;
  byPermission!.delete(permission);
  if (byPermission!.size === 0) grants.delete(wcId);
  entry.port.close();
  if (permission === 'fetch') fetchAbortAll(fetchSite(wcId));
  // An app's terminals end with its grant.
  const kill = sendHandlers.get('pty:kill');
  for (const id of entry.ptys) {
    ptyRoutes.delete(id);
    const event = { sender: { id: wcId, isDestroyed: () => true, send: () => {} } };
    bridgeEvents.set(event, entry.appId);
    try {
      kill?.(event as unknown as Electron.IpcMainEvent, id);
    } catch {
      // Already gone.
    }
  }
}

function revokeAll(wcId: number): void {
  for (const permission of Object.keys(SYSTEM_PERMISSIONS) as SystemPermission[]) revoke(wcId, permission);
  backgroundGrants.delete(wcId);
  cameraGrants.delete(wcId);
  microphoneGrants.delete(wcId);
  previewGrants.delete(wcId);
  zoomKeyOwners.delete(wcId);
  for (const [token, page] of pageUrls) {
    if (page.wcId === wcId) pageUrls.delete(token);
  }
  for (const [token, grant] of fileUrls) {
    if (grant.wcId === wcId) fileUrls.delete(token);
  }
  for (const [token, base] of fsUrlBases) {
    if (base.wcId === wcId) fsUrlBases.delete(token);
  }
}

/**
 * A push main sent the shell on a bridge's channel (fs:changed): granted
 * apps hear it too. pty pushes go to their own sender.
 */
export function forwardPushToGrants(channel: string, args: unknown[]): void {
  for (const byPermission of grants.values()) {
    for (const [permission, entry] of byPermission) {
      if (!SYSTEM_PUSHES[permission]?.test(channel)) continue;
      // An app other than the Assistant hears only of its own conversations.
      if (permission === 'assistant' && entry.appId !== 'assistant' && channel === 'assistant:event') {
        const event = (args[0] ?? {}) as { type?: unknown; sessionID?: unknown };
        if (event.type === 'din.passwords' || (typeof event.sessionID === 'string' && !entry.sessions.has(event.sessionID))) continue;
      }
      // A scoped grant hears only of its own folders.
      if (entry.roots && !(typeof args[0] === 'string' && withinRoots(entry.roots, args[0]))) continue;
      const payload = channel === 'volumes:changed' && entry.appId !== 'file-browser'
        ? [removableVolumes(args[0] as VolumesState)]
        : args;
      entry.port.postMessage({ push: channel, args: payload });
    }
  }
}

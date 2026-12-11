// The Assistant's own browser (window.dinos.agentBrowser, for `din web`):
// web pages the Assistant opens out of sight and works in, as a person would
// in a browser, while the user goes on with what they're doing. Types are
// src/lib/agentBrowser.ts; the commands are src/lib/commands/web.ts.
//
// Each page is a hidden window's contents, rendered offscreen: no <webview>,
// no window on the desktop, nothing in the Dock, nothing for the compositor
// to draw. Main drives it over its DevTools protocol connection, its own
// (these aren't guests, so guest-debugger.mts has no part in them): a
// snapshot of its accessibility tree, whose interactive elements carry refs
// (their DOM nodes' backend ids, which last as long as the node does), and
// clicks, typing, keys and scrolling as input events, as a person's are.
//
// A page is in a profile:
//   you      the Web Browser's own session (persist:webbrowser): the user's
//            sign-ins, cookies and saved sites, for acting as them
//   private  a session of the conversation's own, in memory, shared by that
//            conversation's private pages and cleared when the last closes;
//            never the Web Browser's private windows' session
//   tor      the Web Browser's Tor session, every request through Tor
//   <name>   a lasting profile of the Assistant's own (persist:din-agent-…),
//            for an identity that isn't the user's (a test account)
//
// What keeps it honest:
// - It's never secret. The menu bar shows the pages open, with their profile,
//   and any can be shown in a window (AssistantBrowserWindow), live: the page
//   itself, streamed from its offscreen frames, the user's pointer and keys
//   going to it. Nothing is copied to another session to show it.
// - Paying is the user's. A click (or Enter) on what commits a payment, and
//   typing into a card field, isn't done: the page is handed to the user, on
//   screen, to finish (paymentGuard). There's no way around that here.
// - A page can't reach the user's identity or computer: no NIP-07 (main's
//   Nostr bridge answers browser tabs alone), no permission prompts (camera,
//   notifications, location are refused), no links into other apps, no print
//   dialogs, and JavaScript dialogs don't open (alert does nothing, confirm
//   answers no). A page asking for a file gets only what `din web upload`
//   names, or what the user picks in Din's file picker when they asked for
//   it themselves (their click or key in the window showing it, or a page
//   handed to them).
// - Pages close themselves after a while unused, unless shown or handed over.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { app, BrowserWindow, ipcMain, session } from 'electron';
import { sayChrome } from './user-agent.mts';

type Profile = string;

interface Handoff {
  reason: string;
  at: number;
  waiters: ((outcome: 'handed-back' | 'closed' | 'timed-out') => void)[];
}

interface Page {
  id: string;
  profile: Profile;
  /** The conversation that opened it, if one did. */
  conversation: string | null;
  win: BrowserWindow;
  contents: Electron.WebContents;
  createdAt: number;
  usedAt: number;
  /** Opened by another page (window.open), by its id. */
  opener: string | null;
  /** Whether a window shows it now. */
  viewers: number;
  handoff: Handoff | null;
  downloads: { file: string; url: string; state: string }[];
  attached: Promise<void> | null;
  /**
   * Its viewport, kept here: a hidden window's own size can't be relied on
   * (it may say 1×1), and the page is told this one (setViewport).
   */
  size: { width: number; height: number };
  /** When it last sent the viewer a frame. */
  frameAt: number;
  frameTimer: NodeJS.Timeout | null;
  /**
   * The <input type=file> the page last asked for files for
   * (Page.fileChooserOpened), waiting on `din web upload`; gone when the
   * page navigates.
   */
  chooser: { backendNodeId: number; multiple: boolean } | null;
  /** Told when the page asks for files. */
  chooserWaiters: (() => void)[];
  /** When the user last pressed a button or key in the window showing it. */
  viewerInputAt: number;
  /**
   * Its cross-origin frames' DevTools sessions, by frame id: the frames
   * another process renders (site isolation), which an offscreen page's
   * input never reaches by way of the page (viewerTarget).
   */
  frames: Map<string, string>;
  /** The viewer's events, one at a time and in order. */
  viewerQueue: Promise<void>;
  /** Where the viewer's held button went, which gets the rest of the drag. */
  grab: ViewerTarget | null;
}

/** A frame's session (undefined for the page's own) and where it is in the page. */
interface ViewerTarget {
  session: string | undefined;
  dx: number;
  dy: number;
}

/** What the desktop is told about a page. */
export interface AgentPageInfo {
  id: string;
  profile: Profile;
  conversation: string | null;
  url: string;
  title: string;
  loading: boolean;
  createdAt: number;
  usedAt: number;
  opener: string | null;
  viewed: boolean;
  handoff: { reason: string; at: number } | null;
  width: number;
  height: number;
  /** It asked for files, which `din web upload` can give it. */
  fileChooser: { multiple: boolean } | null;
}

const PAGE_WIDTH = 1280;
const PAGE_HEIGHT = 800;
/** Pages open at once, all profiles. */
const MAX_PAGES = 12;
/** A page nobody has used, shown or been handed for this long closes. */
const IDLE_MS = 30 * 60_000;
/** How long a hand-off waits for the user before the command gives up waiting (the page stays). */
const HANDOFF_WAIT_MS = 15 * 60_000;
/** Frames a second to a viewer, at most. */
const VIEW_FPS = 24;

const NAMED_PROFILE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RESERVED_PROFILES = new Set(['you', 'private', 'tor']);

let browserSession: () => Electron.Session = () => session.defaultSession;
let torSession: () => Electron.Session = () => session.defaultSession;
let sendToShell: (channel: string, payload?: unknown) => void = () => {};
/** Ask the user for files in Din's picker, for an <input type=file> of these contents (main.mts). */
let pickFiles: ((contents: Electron.WebContents, backendNodeId: number, origin: string, multiple: boolean) => void) | null = null;

const pages = new Map<string, Page>();
/** Pages by their contents' id, for main's permission handlers. */
const pagesByContents = new Map<number, Page>();
let nextPage = 1;
/** Each conversation's private session, by conversation ('' for none). */
const privatePartitions = new Map<string, string>();
/** Sessions this module set up. */
const prepared = new WeakSet<Electron.Session>();
/** Sessions whose downloads are told to the pages that started them. */
const downloadWatched = new WeakSet<Electron.Session>();

/** Whether a WebContents is one of the Assistant's pages (main refuses their permission requests). */
export function isAgentBrowserContents(contents: Electron.WebContents | null | undefined): boolean {
  return !!contents && pagesByContents.has(contents.id);
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

function profilesFile(): string {
  return path.join(app.getPath('userData'), 'agent-browser-profiles.json');
}

interface NamedProfile {
  name: string;
  createdAt: number;
}

function readProfiles(): NamedProfile[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(profilesFile(), 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is NamedProfile =>
        !!p && typeof p.name === 'string' && NAMED_PROFILE.test(p.name) && typeof p.createdAt === 'number',
    );
  } catch {
    return [];
  }
}

function writeProfiles(list: NamedProfile[]): void {
  fs.mkdirSync(path.dirname(profilesFile()), { recursive: true });
  fs.writeFileSync(profilesFile(), JSON.stringify(list, null, 2));
}

function namedPartition(name: string): string {
  return `persist:din-agent-${name}`;
}

function checkProfile(raw: unknown): Profile {
  if (typeof raw !== 'string' || !raw) return 'private';
  const profile = raw.trim().toLowerCase();
  if (RESERVED_PROFILES.has(profile)) return profile;
  if (!NAMED_PROFILE.test(profile)) {
    throw new Error('A profile’s name is lowercase letters, digits and dashes, up to 32 of them');
  }
  return profile;
}

/** A private session's partition: in memory (no `persist:`), new for each conversation's first private page. */
function privatePartition(conversation: string | null): string {
  const key = conversation ?? '';
  let partition = privatePartitions.get(key);
  if (!partition) {
    partition = `din-agent-private-${randomBytes(6).toString('hex')}`;
    privatePartitions.set(key, partition);
  }
  return partition;
}

function sessionFor(profile: Profile, conversation: string | null): Electron.Session {
  if (profile === 'you') return browserSession();
  if (profile === 'tor') return torSession();
  const s =
    profile === 'private'
      ? session.fromPartition(privatePartition(conversation))
      : session.fromPartition(namedPartition(profile));
  prepareOwnSession(s);
  if (profile !== 'private' && !readProfiles().some((p) => p.name === profile)) {
    writeProfiles([...readProfiles(), { name: profile, createdAt: Date.now() }]);
  }
  return s;
}

/**
 * A session of the Assistant's own (private, or a named profile): it says
 * it's Chrome, as the Web Browser does, asks nothing of the user, and saves
 * downloads to ~/Downloads. The Web Browser's own sessions already do these
 * their way, and main refuses the Assistant's pages' permission requests there.
 */
function prepareOwnSession(s: Electron.Session): void {
  if (prepared.has(s)) return;
  prepared.add(s);
  sayChrome(s);
  s.setPermissionRequestHandler((_contents, permission, callback) => callback(PAGE_PERMISSIONS.has(permission)));
  s.setPermissionCheckHandler((_contents, permission) => PAGE_PERMISSIONS.has(permission));
  s.setDevicePermissionHandler(() => false);
  s.on('select-hid-device', (event, _details, callback) => {
    event.preventDefault();
    callback('');
  });
  s.on('select-serial-port', (event, _ports, _contents, callback) => {
    event.preventDefault();
    callback('');
  });
  s.on('select-usb-device', (event, _details, callback) => {
    event.preventDefault();
    callback('');
  });
  s.on('will-download', (_event, item) => {
    item.setSavePath(uniqueDownloadPath(item.getFilename()));
  });
}

/** What the Assistant's pages may do without asking: nothing that reaches the user or their devices. */
export const PAGE_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen', 'mediaKeySystem']);

function uniqueDownloadPath(filename: string): string {
  const dir = app.getPath('downloads');
  fs.mkdirSync(dir, { recursive: true });
  const safe = path.basename(filename) || 'download';
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length) || 'download';
  let candidate = path.join(dir, safe);
  for (let n = 1; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem} (${n})${ext}`);
  return candidate;
}

function listProfiles(): { name: string; kind: 'you' | 'private' | 'tor' | 'named'; createdAt?: number; pages: number }[] {
  const count = (profile: string) => [...pages.values()].filter((p) => p.profile === profile).length;
  return [
    { name: 'you', kind: 'you' as const, pages: count('you') },
    { name: 'private', kind: 'private' as const, pages: count('private') },
    { name: 'tor', kind: 'tor' as const, pages: count('tor') },
    ...readProfiles().map((p) => ({ name: p.name, kind: 'named' as const, createdAt: p.createdAt, pages: count(p.name) })),
  ];
}

async function removeProfile(raw: unknown): Promise<void> {
  const name = checkProfile(raw);
  if (RESERVED_PROFILES.has(name)) throw new Error(`“${name}” isn’t one of the Assistant’s own profiles`);
  if (!readProfiles().some((p) => p.name === name)) throw new Error(`There’s no profile called “${name}”`);
  for (const page of [...pages.values()]) if (page.profile === name) closePage(page);
  const s = session.fromPartition(namedPartition(name));
  await s.clearStorageData();
  await s.clearCache();
  writeProfiles(readProfiles().filter((p) => p.name !== name));
  await fsp.rm(path.join(app.getPath('userData'), 'Partitions', `din-agent-${name}`), { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function info(page: Page): AgentPageInfo {
  const { width, height } = page.size;
  return {
    id: page.id,
    profile: page.profile,
    conversation: page.conversation,
    url: page.contents.isDestroyed() ? '' : page.contents.getURL(),
    title: page.contents.isDestroyed() ? '' : page.contents.getTitle(),
    loading: !page.contents.isDestroyed() && page.contents.isLoading(),
    createdAt: page.createdAt,
    usedAt: page.usedAt,
    opener: page.opener,
    viewed: page.viewers > 0,
    handoff: page.handoff ? { reason: page.handoff.reason, at: page.handoff.at } : null,
    width,
    height,
    fileChooser: page.chooser ? { multiple: page.chooser.multiple } : null,
  };
}

let changedTimer: NodeJS.Timeout | null = null;
function changed(): void {
  if (changedTimer) return;
  changedTimer = setTimeout(() => {
    changedTimer = null;
    sendToShell('agent-browser:changed', [...pages.values()].map(info));
  }, 50);
}

function pageOf(id: unknown): Page {
  const page = typeof id === 'string' ? pages.get(id) : undefined;
  if (!page || page.contents.isDestroyed()) throw new Error(`There’s no page ${String(id)} open in the Assistant’s browser`);
  page.usedAt = Date.now();
  return page;
}

/** Web pages only: what the Assistant may open. */
function checkUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Give a web address');
  let text = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`Not a web address: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The Assistant’s browser opens http and https pages only');
  }
  return url.href;
}

function webPreferences(s: Electron.Session): Electron.WebPreferences {
  return {
    session: s,
    offscreen: true,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    backgroundThrottling: false,
    // alert() does nothing, confirm() answers no and prompt() null: nothing
    // pops up over the desktop, and nothing is agreed to on the user's behalf.
    disableDialogs: true,
    spellcheck: false,
    // As in the Web Browser's tabs: sites use <input type=file> instead.
    disableBlinkFeatures: 'FileSystemAccessLocal',
  };
}

function adopt(win: BrowserWindow, profile: Profile, conversation: string | null, opener: string | null): Page {
  const contents = win.webContents;
  const page: Page = {
    id: String(nextPage++),
    profile,
    conversation,
    win,
    contents,
    createdAt: Date.now(),
    usedAt: Date.now(),
    opener,
    viewers: 0,
    handoff: null,
    downloads: [],
    attached: null,
    size: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
    frameAt: 0,
    frameTimer: null,
    chooser: null,
    chooserWaiters: [],
    viewerInputAt: 0,
    frames: new Map(),
    viewerQueue: Promise.resolve(),
    grab: null,
  };
  pages.set(page.id, page);
  pagesByContents.set(contents.id, page);
  contents.setFrameRate(2);
  contents.setAudioMuted(true);

  // Pop-ups (a sign-in window, a payment provider's) are pages too, in the
  // same profile, with window.opener kept.
  contents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:/i.test(url) || pages.size >= MAX_PAGES) return { action: 'deny' };
    return {
      action: 'allow',
      overrideBrowserWindowOptions: { show: false, width: PAGE_WIDTH, height: PAGE_HEIGHT, webPreferences: webPreferences(contents.session) },
    };
  });
  contents.on('did-create-window', (child) => {
    adopt(child, profile, conversation, page.id);
    changed();
  });
  // Only web pages: a link to mailto:, nostr: or an app's own scheme goes nowhere.
  const keepToWeb = (event: Electron.Event, url: string) => {
    if (!/^(https?|about|data|blob):/i.test(url)) event.preventDefault();
  };
  contents.on('will-navigate', (event) => keepToWeb(event, event.url));
  contents.on('will-redirect', (event) => keepToWeb(event, event.url));
  // Leaving a page that asks "Leave site?" leaves it.
  contents.on('will-prevent-unload', (event) => event.preventDefault());
  contents.on('did-start-loading', changed);
  contents.on('did-stop-loading', changed);
  contents.on('page-title-updated', changed);
  contents.on('did-navigate', () => {
    page.chooser = null;
    changed();
  });
  contents.on('did-navigate-in-page', changed);
  contents.debugger.on('message', (_event, method, params, sessionId) => {
    if (method === 'Page.fileChooserOpened' && !sessionId) onFileChooser(page, params as { backendNodeId?: unknown; mode?: unknown });
    else if (method === 'Target.attachedToTarget') onFrameAttached(page, params as FrameAttached);
    else if (method === 'Target.detachedFromTarget') {
      const gone = (params as { sessionId?: unknown }).sessionId;
      for (const [frame, session] of page.frames) if (session === gone) page.frames.delete(frame);
      if (page.grab?.session === gone) page.grab = null;
    }
  });
  contents.on('cursor-changed', (_event, type) => {
    if (page.viewers > 0) sendToShell('agent-browser:cursor', { id: page.id, cursor: type });
  });
  contents.on('paint', (_event, _dirty, image) => onPaint(page, image));
  if (!downloadWatched.has(contents.session)) {
    downloadWatched.add(contents.session);
    contents.session.on('will-download', onDownload);
  }
  contents.on('render-process-gone', () => closePage(page));
  win.on('closed', () => forget(page));
  return page;
}

function onDownload(_event: Electron.Event, item: Electron.DownloadItem, contents: Electron.WebContents): void {
  const page = contents ? pagesByContents.get(contents.id) : undefined;
  if (!page) return;
  const entry = { file: '', url: item.getURL(), state: 'progressing' };
  page.downloads.push(entry);
  item.once('done', (_e, state) => {
    entry.file = item.getSavePath();
    entry.state = state;
  });
}

/** How soon after the user's own click or key a page's request for files is theirs. */
const USER_CHOOSER_MS = 2000;

/**
 * The page asked for files. If the user did that (their click or key in the
 * window showing it, or anything while it's handed to them), it's theirs to
 * answer, in Din's file picker; otherwise it waits for `din web upload`.
 */
function onFileChooser(page: Page, params: { backendNodeId?: unknown; mode?: unknown }): void {
  const { backendNodeId } = params;
  if (typeof backendNodeId !== 'number') return;
  const multiple = params.mode === 'selectMultiple';
  // `din web upload` waiting on its own click makes it the Assistant's.
  const theirs =
    page.chooserWaiters.length === 0 &&
    page.viewers > 0 &&
    (page.handoff !== null || Date.now() - page.viewerInputAt < USER_CHOOSER_MS);
  if (theirs && pickFiles) {
    let origin = '';
    try {
      origin = new URL(page.contents.getURL()).host;
    } catch {
      /* a blank page: the picker's title leaves it out */
    }
    pickFiles(page.contents, backendNodeId, origin, multiple);
    return;
  }
  page.chooser = { backendNodeId, multiple };
  const waiters = page.chooserWaiters.splice(0);
  for (const waiter of waiters) waiter();
  changed();
}

function forget(page: Page): void {
  if (!pages.has(page.id)) return;
  pages.delete(page.id);
  pagesByContents.delete(page.contents.id);
  if (page.frameTimer) clearTimeout(page.frameTimer);
  endHandoff(page, 'closed');
  // A conversation's private session goes with its last page.
  if (page.profile === 'private') {
    const key = page.conversation ?? '';
    const partition = privatePartitions.get(key);
    if (partition && ![...pages.values()].some((p) => p.profile === 'private' && (p.conversation ?? '') === key)) {
      privatePartitions.delete(key);
      const s = session.fromPartition(partition);
      void s.clearStorageData().catch(() => {});
      void s.clearCache().catch(() => {});
    }
  }
  sendToShell('agent-browser:closed', page.id);
  changed();
}

function closePage(page: Page): void {
  if (!page.win.isDestroyed()) page.win.destroy();
  forget(page);
}

/** The DevTools protocol, attached once per page with what every command needs. */
function cdp(page: Page): Promise<Electron.Debugger> {
  const dbg = page.contents.debugger;
  if (!page.attached) {
    page.attached = (async () => {
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('Page.enable');
      await dbg.sendCommand('DOM.enable');
      await dbg.sendCommand('Accessibility.enable');
      // A hidden page is never focused: let it act as if it were, so focus,
      // caret and :focus-within behave as on screen.
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      // A hidden offscreen view has no size of its own to hit-test against:
      // clicks land nowhere until the page is told its viewport.
      await setViewport(page);
      // No native file dialog over the desktop: a page asking for files
      // waits for `din web upload`, or for the user's pick (onFileChooser).
      await dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      // Nor a print dialog.
      await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: 'window.print = () => {};',
        runImmediately: true,
      });
      // Sessions for its cross-origin frames, for the viewer's input.
      await dbg.sendCommand('Target.setAutoAttach', FRAME_AUTO_ATTACH);
    })();
    dbg.on('detach', () => {
      page.attached = null;
      page.frames.clear();
      page.grab = null;
    });
  }
  return page.attached.then(() => dbg);
}

const FRAME_AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }] };

interface FrameAttached {
  sessionId?: unknown;
  targetInfo?: { type?: unknown; targetId?: unknown };
}

/** A cross-origin frame came (or was there): its session, and its own frames'. */
function onFrameAttached(page: Page, params: FrameAttached): void {
  const session = params.sessionId;
  const frame = params.targetInfo?.targetId;
  if (params.targetInfo?.type !== 'iframe' || typeof session !== 'string' || typeof frame !== 'string') return;
  page.frames.set(frame, session);
  const dbg = page.contents.debugger;
  void dbg.sendCommand('DOM.enable', {}, session).catch(() => {});
  void dbg.sendCommand('Target.setAutoAttach', FRAME_AUTO_ATTACH, session).catch(() => {});
}

function setViewport(page: Page): Promise<unknown> {
  const { width, height } = page.size;
  return page.contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

function send<T = unknown>(dbg: Electron.Debugger, method: string, params?: object): Promise<T> {
  return dbg.sendCommand(method, params) as Promise<T>;
}

function waitForLoad(page: Page, timeoutMs: number): Promise<void> {
  const contents = page.contents;
  if (!contents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      contents.removeListener('did-stop-loading', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    contents.once('did-stop-loading', done);
  });
}

/** After an action: a moment for what it set off, and for a load it started to end. */
async function settle(page: Page): Promise<void> {
  await new Promise((r) => setTimeout(r, 400));
  await waitForLoad(page, 10_000);
}

async function open(options: unknown): Promise<AgentPageInfo> {
  const o = (options ?? {}) as Record<string, unknown>;
  const url = checkUrl(o.url);
  const profile = checkProfile(o.profile);
  const conversation = typeof o.conversation === 'string' && o.conversation ? o.conversation.slice(0, 128) : null;
  if (pages.size >= MAX_PAGES) {
    throw new Error(`The Assistant’s browser has ${MAX_PAGES} pages open: close some first (din web close)`);
  }
  const s = sessionFor(profile, conversation);
  const win = new BrowserWindow({ show: false, width: PAGE_WIDTH, height: PAGE_HEIGHT, webPreferences: webPreferences(s) });
  const page = adopt(win, profile, conversation, null);
  // The protocol answers nothing until the page has a renderer, and must be
  // ready (print gone, file pickers intercepted) before the site's scripts run.
  await win.webContents.loadURL('about:blank').catch(() => {});
  await cdp(page).catch(() => {});
  changed();
  await load(page, url);
  // Back from the first page isn't the blank one it started on.
  page.contents.navigationHistory.clear();
  return info(page);
}

async function load(page: Page, url: string): Promise<void> {
  try {
    await page.contents.loadURL(url);
  } catch (error) {
    // A page that redirects, or is still loading its parts, isn't a failure.
    const code = (error as { code?: string }).code;
    if (code !== 'ERR_ABORTED') throw new Error(`Couldn’t open ${url}: ${(error as Error).message}`, { cause: error });
  }
  await waitForLoad(page, 20_000);
}

// ---------------------------------------------------------------------------
// Reading a page
// ---------------------------------------------------------------------------

interface AXValue {
  type?: string;
  value?: unknown;
}

interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: { name: string; value: AXValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'treeitem', 'listbox', 'ListBoxOption',
  'MenuListOption', 'MenuListPopup', 'PopUpButton', 'ToggleButton', 'DisclosureTriangle', 'gridcell', 'columnheader',
]);

/** Roles whose own line says nothing: their children stand in for them. */
const PASSTHROUGH = new Set([
  'generic', 'none', 'presentation', 'GenericContainer', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell',
  'RootWebArea', 'WebArea', 'paragraph', 'Section', 'div', 'Div', 'Pre', 'Abbr', 'Ruby', 'Mark', 'time', 'emphasis',
  'strong', 'subscript', 'superscript', 'code', 'deletion', 'insertion', 'LabelText', 'Canvas', 'Iframe',
  'IframePresentational',
]);

const SKIPPED = new Set(['InlineTextBox', 'LineBreak', 'ListMarker']);

const SHOWN_PROPERTIES = ['checked', 'selected', 'expanded', 'pressed', 'disabled', 'required', 'invalid', 'level', 'focused', 'readonly'];

function text(value: AXValue | undefined): string {
  const v = value?.value;
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : typeof v === 'number' ? String(v) : '';
}

function quote(s: string, max = 160): string {
  const cut = s.length > max ? `${s.slice(0, max)}…` : s;
  return JSON.stringify(cut);
}

/** What a person can press or fill in, in the page's markup: such an element has a ref whatever its role. */
const CONTROL_SELECTOR =
  'a[href],button,input,select,textarea,summary,label,[contenteditable=""],[contenteditable=true],' +
  '[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=menuitem],[role=menuitemcheckbox],' +
  '[role=menuitemradio],[role=option],[role=textbox],[role=searchbox],[role=combobox],[role=slider],[role=spinbutton],[role=treeitem]';

/**
 * The elements a page made clickable without saying so (a <div> with a
 * click handler, no role and no tabindex, as many sites' tabs and cards
 * are): the outermost element under a pointer cursor, or one with an
 * onclick attribute or a tabindex, that isn't a control and holds none.
 * The accessibility tree shows them as text, so they'd have no ref.
 */
const CLICKABLE_FUNCTION = `function (control, max) {
  const out = [];
  const labels = [];
  const all = document.body ? document.body.querySelectorAll('*') : [];
  for (const el of all) {
    if (out.length >= max) break;
    if (el.closest(control)) continue;
    const style = getComputedStyle(el);
    const parent = el.parentElement;
    const pointer = style.cursor === 'pointer' && (!parent || getComputedStyle(parent).cursor !== 'pointer');
    const tabbable = el.hasAttribute('tabindex') && el.tabIndex >= 0;
    if (!pointer && !tabbable && !el.hasAttribute('onclick')) continue;
    if (style.visibility === 'hidden' || el.querySelector(control)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    out.push(el);
    labels.push(String(el.getAttribute('aria-label') || el.innerText || el.title || '').replace(/\\s+/g, ' ').trim().slice(0, 160));
  }
  return { elements: out, labels };
}`;

/** Those elements' backend node ids, each with its text for a label. */
async function clickables(dbg: Electron.Debugger): Promise<Map<number, string>> {
  const found = new Map<number, string>();
  try {
    const doc = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.evaluate', { expression: 'document' });
    if (!doc.result.objectId) return found;
    const result = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: doc.result.objectId,
      functionDeclaration: CLICKABLE_FUNCTION,
      arguments: [{ value: CONTROL_SELECTOR }, { value: 300 }],
    });
    const holder = result.result.objectId;
    if (!holder) return found;
    const labels = await send<{ result: { value?: string[] } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: holder,
      functionDeclaration: 'function () { return this.labels; }',
      returnByValue: true,
    });
    const elements = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: holder,
      functionDeclaration: 'function () { return this.elements; }',
    });
    if (!elements.result.objectId) return found;
    const { result: props } = await send<{ result: { name: string; value?: { objectId?: string } }[] }>(dbg, 'Runtime.getProperties', {
      objectId: elements.result.objectId,
      ownProperties: true,
    });
    const texts = labels.result.value ?? [];
    await Promise.all(
      props.map(async (p) => {
        const objectId = p.value?.objectId;
        if (!/^\d+$/.test(p.name) || !objectId) return;
        const { node } = await send<{ node: { backendNodeId: number } }>(dbg, 'DOM.describeNode', { objectId });
        found.set(node.backendNodeId, texts[Number(p.name)] ?? '');
      }),
    );
    await send(dbg, 'Runtime.releaseObject', { objectId: holder }).catch(() => {});
  } catch {
    /* a page mid-navigation: its controls with roles still have refs */
  }
  return found;
}

async function snapshot(id: unknown, options: unknown): Promise<{ page: AgentPageInfo; text: string; truncated: boolean }> {
  const page = pageOf(id);
  const o = (options ?? {}) as Record<string, unknown>;
  const interactiveOnly = o.interactive === true;
  const maxChars = typeof o.maxChars === 'number' && o.maxChars > 1000 ? Math.min(o.maxChars, 400_000) : 60_000;
  const dbg = await cdp(page);
  await send(dbg, 'DOM.getDocument', { depth: 0 });
  const clickable = await clickables(dbg);
  const { nodes } = await send<{ nodes: AXNode[] }>(dbg, 'Accessibility.getFullAXTree');
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const root = nodes.find((n) => !n.parentId) ?? nodes[0];
  const lines: string[] = [];
  let size = 0;
  let truncated = false;

  const push = (line: string) => {
    if (truncated) return;
    if (size + line.length > maxChars) {
      truncated = true;
      return;
    }
    lines.push(line);
    size += line.length + 1;
  };

  const walk = (node: AXNode | undefined, depth: number, parentName: string) => {
    if (!node || truncated) return;
    const role = text(node.role);
    const children = () => {
      for (const child of node.childIds ?? []) walk(byId.get(child), depth, parentName);
    };
    const ownLabel = typeof node.backendDOMNodeId === 'number' && !INTERACTIVE.has(role) ? clickable.get(node.backendDOMNodeId) : undefined;
    if (ownLabel !== undefined) {
      // Clickable with no control role: it gets a ref all the same.
      const label = text(node.name) || ownLabel;
      const shown = node.ignored || PASSTHROUGH.has(role) || role === 'StaticText' ? 'clickable' : `${role} (clickable)`;
      push(`${'  '.repeat(depth)}- ${shown}${label ? ` ${quote(label)}` : ''} [ref=${node.backendDOMNodeId}]`);
      for (const child of node.childIds ?? []) walk(byId.get(child), depth + 1, label || parentName);
      return;
    }
    if (node.ignored || SKIPPED.has(role)) {
      if (!SKIPPED.has(role)) children();
      return;
    }
    const name = text(node.name);
    // A picture with no name says nothing.
    if (!name && (role === 'image' || role === 'img' || role === 'graphics-symbol' || role === 'SvgRoot')) return;
    if (role === 'StaticText') {
      if (!interactiveOnly && name && name !== parentName && !parentName.includes(name)) push(`${'  '.repeat(depth)}- text ${quote(name, 400)}`);
      return;
    }
    const interactive = INTERACTIVE.has(role) && typeof node.backendDOMNodeId === 'number';
    if (!interactive && (PASSTHROUGH.has(role) || (!name && (role === 'group' || role === 'region' || role === 'list' || role === 'listitem')))) {
      for (const child of node.childIds ?? []) walk(byId.get(child), depth, name || parentName);
      return;
    }
    if (interactiveOnly && !interactive) {
      for (const child of node.childIds ?? []) walk(byId.get(child), depth, name || parentName);
      return;
    }
    const parts = [`${'  '.repeat(depth)}- ${role}`];
    if (name) parts.push(quote(name));
    const value = text(node.value);
    if (value && value !== name) parts.push(`value=${quote(value, 200)}`);
    for (const prop of node.properties ?? []) {
      if (!SHOWN_PROPERTIES.includes(prop.name)) continue;
      const v = prop.value?.value;
      if (v === false || v === 'false' || v === undefined || v === null) continue;
      parts.push(v === true || v === 'true' ? `[${prop.name}]` : `[${prop.name}=${String(v)}]`);
    }
    if (interactive) parts.push(`[ref=${node.backendDOMNodeId}]`);
    push(parts.join(' '));
    for (const child of node.childIds ?? []) walk(byId.get(child), depth + 1, name);
  };
  walk(root, 0, '');
  return { page: info(page), text: lines.join('\n'), truncated };
}

async function pageText(id: unknown, options: unknown): Promise<{ page: AgentPageInfo; text: string; total: number }> {
  const page = pageOf(id);
  const o = (options ?? {}) as Record<string, unknown>;
  const from = typeof o.from === 'number' && o.from > 0 ? Math.floor(o.from) : 0;
  const max = typeof o.maxChars === 'number' && o.maxChars > 0 ? Math.min(o.maxChars, 400_000) : 40_000;
  const dbg = await cdp(page);
  const result = await send<{ result: { value?: unknown } }>(dbg, 'Runtime.evaluate', {
    expression: 'document.body ? document.body.innerText : ""',
    returnByValue: true,
  });
  const all = typeof result.result.value === 'string' ? result.result.value.replace(/\n{3,}/g, '\n\n') : '';
  return { page: info(page), text: all.slice(from, from + max), total: all.length };
}

async function screenshot(id: unknown, file: unknown): Promise<{ path: string; width: number; height: number }> {
  const page = pageOf(id);
  const dbg = await cdp(page);
  const shot = await send<{ data: string }>(dbg, 'Page.captureScreenshot', { format: 'png' });
  const bytes = Buffer.from(shot.data, 'base64');
  let target: string;
  if (typeof file === 'string' && file) {
    if (!path.isAbsolute(file)) throw new Error('Give the screenshot’s path in full');
    target = file;
  } else {
    const dir = path.join(os.tmpdir(), 'din-web');
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    target = path.join(dir, `page-${page.id}-${Date.now()}.png`);
  }
  await fsp.writeFile(target, bytes);
  const { width, height } = page.size;
  return { path: target, width, height };
}

// ---------------------------------------------------------------------------
// Acting on a page
// ---------------------------------------------------------------------------

interface Target {
  objectId: string;
  x: number;
  y: number;
}

async function resolve(dbg: Electron.Debugger, ref: unknown): Promise<{ objectId: string; backendNodeId: number }> {
  const backendNodeId = typeof ref === 'number' ? ref : typeof ref === 'string' ? Number(ref.replace(/^\[?ref=|\]$/g, '')) : NaN;
  if (!Number.isInteger(backendNodeId) || backendNodeId <= 0) throw new Error(`Not an element’s ref: ${String(ref)}`);
  try {
    await send(dbg, 'DOM.getDocument', { depth: 0 });
    const { object } = await send<{ object: { objectId?: string } }>(dbg, 'DOM.resolveNode', { backendNodeId });
    if (!object.objectId) throw new Error('gone');
    return { objectId: object.objectId, backendNodeId };
  } catch {
    throw new Error(`There’s no element [ref=${backendNodeId}] on the page now: take a new snapshot`);
  }
}

async function locate(dbg: Electron.Debugger, ref: unknown): Promise<Target> {
  const { objectId, backendNodeId } = await resolve(dbg, ref);
  await send(dbg, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
  let quads: number[][];
  try {
    quads = (await send<{ quads: number[][] }>(dbg, 'DOM.getContentQuads', { backendNodeId })).quads;
  } catch {
    quads = [];
  }
  const quad = quads.find((q) => q.length === 8);
  if (!quad) throw new Error(`Element [ref=${backendNodeId}] isn’t shown on the page (it may be hidden or collapsed)`);
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  return { objectId, x, y };
}

/** What would commit a payment, by what it says. */
const PAYING_WORDS =
  /\b(pay|pay now|place (my |your |the )?order|purchase(?!s| history| orders?| records?| details)|buy( it)? now|complete (my |your |the )?(purchase|order|payment|booking|reservation|checkout)|confirm (and pay|purchase|payment|order|booking|reservation)|submit (order|payment)|book and pay|donate|send money|send payment|subscribe and pay|start (my )?subscription)\b/i;
/** What commits a payment on a page that takes one. */
const COMMITTING_WORDS = /\b(book|reserve|confirm|complete|submit|checkout|check out|continue to payment|finish)\b/i;

interface ElementFacts {
  label: string;
  cardField: boolean;
  paymentFrame: boolean;
  isCardField: boolean;
  inPaymentForm: boolean;
}

const FACTS_FUNCTION = `function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return { label: '', cardField: false, paymentFrame: false, isCardField: false, inPaymentForm: false };
  const doc = el.ownerDocument;
  const CARD = 'input[autocomplete~="cc-number"],input[autocomplete~="cc-csc"],input[autocomplete~="cc-exp"],input[name*="cardnumber" i],input[name*="card_number" i],input[name*="card-number" i],input[id*="cardnumber" i],input[id*="card-number" i],input[name*="cvv" i],input[name*="cvc" i],input[name*="securitycode" i]';
  const FRAME = /stripe|braintree|adyen|paypal|checkout\\.com|squareup|klarna|affirm|recurly|chargebee|cybersource|worldpay|spreedly|authorize\\.net|paymentus|payments?\\b|card/i;
  const control = el.closest('button,a,input,[role=button],[role=link],[role=menuitem]') || el;
  const label = [control.getAttribute('aria-label'), control.innerText, control.value, control.title, control.textContent]
    .find((s) => typeof s === 'string' && s.trim()) || '';
  const frames = Array.from(doc.querySelectorAll('iframe'));
  const form = control.form || control.closest('form');
  return {
    label: String(label).replace(/\\s+/g, ' ').trim().slice(0, 200),
    cardField: !!doc.querySelector(CARD),
    paymentFrame: frames.some((f) => FRAME.test(f.src || '') || FRAME.test(f.title || '') || FRAME.test(f.name || '')),
    isCardField: control.matches(CARD),
    inPaymentForm: !!form && (!!form.querySelector(CARD) || Array.from(form.querySelectorAll('iframe')).some((f) => FRAME.test(f.src || '') || FRAME.test(f.title || ''))),
  };
}`;

async function facts(dbg: Electron.Debugger, objectId: string): Promise<ElementFacts> {
  const result = await send<{ result: { value?: ElementFacts } }>(dbg, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: FACTS_FUNCTION,
    returnByValue: true,
  });
  return result.result.value ?? { label: '', cardField: false, paymentFrame: false, isCardField: false, inPaymentForm: false };
}

/**
 * Whether pressing this would spend the user's money: its words say it pays,
 * or it commits a page that takes card details. Then it's the user's to do.
 */
function paysForSomething(f: ElementFacts): boolean {
  if (PAYING_WORDS.test(f.label)) return true;
  const takesPayment = f.cardField || f.paymentFrame || f.inPaymentForm;
  return takesPayment && (COMMITTING_WORDS.test(f.label) || /[$€£¥₹₿]\s?\d|\d[.,]\d{2}\b/.test(f.label));
}

class HandedOff extends Error {}

/** Hand the page to the user for something that's theirs to do. */
function guard(page: Page, reason: string): never {
  startHandoff(page, reason);
  throw new HandedOff(reason);
}

const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, super: 4, cmd: 4, shift: 8 };

interface KeyInfo {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyInfo> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

function parseKey(combo: string): { info: KeyInfo; modifiers: number } {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('Name a key, like Enter or Control+a');
  let modifiers = 0;
  for (const part of parts.slice(0, -1)) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (bit === undefined) throw new Error(`Not a modifier: ${part} (Control, Shift, Alt or Meta)`);
    modifiers |= bit;
  }
  const last = parts[parts.length - 1];
  const named = NAMED_KEYS[last.toLowerCase()];
  if (named) return { info: named, modifiers };
  if (/^f([1-9]|1[0-2])$/i.test(last)) {
    const n = Number(last.slice(1));
    return { info: { key: `F${n}`, code: `F${n}`, keyCode: 111 + n }, modifiers };
  }
  if ([...last].length !== 1) throw new Error(`Not a key: ${last}`);
  const upper = last.toUpperCase();
  const isLetter = /^[A-Z]$/.test(upper);
  const isDigit = /^[0-9]$/.test(last);
  const shifted = (modifiers & 8) !== 0;
  const key = isLetter ? (shifted ? upper : last.toLowerCase()) : last;
  return {
    info: {
      key,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${last}` : '',
      keyCode: isLetter || isDigit ? upper.charCodeAt(0) : 0,
      text: modifiers & ~8 ? undefined : key,
    },
    modifiers,
  };
}

async function pressKey(dbg: Electron.Debugger, info: KeyInfo, modifiers: number): Promise<void> {
  const base = { key: info.key, code: info.code, windowsVirtualKeyCode: info.keyCode, nativeVirtualKeyCode: info.keyCode, modifiers };
  const typed = info.text !== undefined && (modifiers & ~8) === 0;
  await send(dbg, 'Input.dispatchKeyEvent', { ...base, type: typed ? 'keyDown' : 'rawKeyDown', text: typed ? info.text : undefined, unmodifiedText: typed ? info.text : undefined });
  await send(dbg, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

async function clickAt(dbg: Electron.Debugger, x: number, y: number, options: { button?: string; count?: number }): Promise<void> {
  const button = options.button === 'right' || options.button === 'middle' ? options.button : 'left';
  const count = options.count === 2 ? 2 : 1;
  await send(dbg, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  for (let i = 1; i <= count; i++) {
    await send(dbg, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i });
    await send(dbg, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i });
  }
}

/**
 * The shown elements whose text (or aria-label, or value) is this, or else
 * holds it: the innermost of each, in page order.
 */
const BY_TEXT_FUNCTION = `function (want) {
  const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const w = norm(want);
  const exact = [];
  const partial = [];
  const all = document.body ? document.body.querySelectorAll('*') : [];
  for (const el of all) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(el.tagName)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1 || getComputedStyle(el).visibility === 'hidden') continue;
    const t = norm(el.getAttribute('aria-label') || el.innerText || el.value);
    if (t === w) exact.push(el);
    else if (t.includes(w)) partial.push(el);
  }
  const innermost = (list) => list.filter((el) => !list.some((o) => o !== el && el.contains(o)));
  return exact.length ? innermost(exact) : innermost(partial);
}`;

/** The element to click that says this: the nth (from 1) when more than one does. */
async function findByText(dbg: Electron.Debugger, want: string, nth: number | undefined): Promise<number> {
  const doc = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.evaluate', { expression: 'document' });
  if (!doc.result.objectId) throw new Error('The page isn’t ready: din web wait, then try again');
  const list = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.callFunctionOn', {
    objectId: doc.result.objectId,
    functionDeclaration: BY_TEXT_FUNCTION,
    arguments: [{ value: want }],
  });
  const listId = list.result.objectId;
  if (!listId) throw new Error(`Nothing shown on the page says “${want}”`);
  try {
    const count = await send<{ result: { value?: number } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: listId,
      functionDeclaration: 'function () { return this.length; }',
      returnByValue: true,
    });
    const n = count.result.value ?? 0;
    if (n === 0) throw new Error(`Nothing shown on the page says “${want}”`);
    if (nth === undefined && n > 1) throw new Error(`${n} things on the page say “${want}”: --nth 1 to ${n} picks one (in page order), or click its ref from din web snapshot`);
    const index = (nth ?? 1) - 1;
    if (index < 0 || index >= n) throw new Error(`Only ${n} thing${n === 1 ? '' : 's'} on the page say${n === 1 ? 's' : ''} “${want}”`);
    const el = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: listId,
      functionDeclaration: 'function (i) { return this[i]; }',
      arguments: [{ value: index }],
    });
    if (!el.result.objectId) throw new Error(`Nothing shown on the page says “${want}”`);
    const { node } = await send<{ node: { backendNodeId: number } }>(dbg, 'DOM.describeNode', { objectId: el.result.objectId });
    return node.backendNodeId;
  } finally {
    await send(dbg, 'Runtime.releaseObject', { objectId: listId }).catch(() => {});
  }
}

/** What's at a point of the page, in its CSS pixels (a screenshot's). */
async function atPoint(dbg: Electron.Debugger, page: Page, x: number, y: number): Promise<Target> {
  const { width, height } = page.size;
  if (!(x >= 0 && y >= 0 && x < width && y < height)) throw new Error(`That point isn’t on the page, which is ${width}×${height}`);
  await send(dbg, 'DOM.getDocument', { depth: 0 });
  const { backendNodeId } = await send<{ backendNodeId: number }>(dbg, 'DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y) });
  const { objectId } = await resolve(dbg, backendNodeId);
  return { objectId, x, y };
}

async function click(id: unknown, ref: unknown, options: unknown): Promise<AgentPageInfo> {
  const page = pageOf(id);
  const o = (options ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  const want = typeof o.text === 'string' && o.text.trim() ? o.text : null;
  const at = typeof o.x === 'number' && typeof o.y === 'number' ? { x: o.x, y: o.y } : null;
  if ([ref !== undefined && ref !== null && ref !== '', want !== null, at !== null].filter(Boolean).length !== 1) {
    throw new Error('Say what to click: a ref from din web snapshot, --text, or --at');
  }
  const target = at
    ? await atPoint(dbg, page, at.x, at.y)
    : await locate(dbg, want !== null ? await findByText(dbg, want, typeof o.nth === 'number' ? o.nth : undefined) : ref);
  const f = await facts(dbg, target.objectId);
  if (paysForSomething(f)) guard(page, `Pressing “${f.label || 'this'}” would pay for something: that’s for you to do`);
  await clickAt(dbg, target.x, target.y, { button: typeof o.button === 'string' ? o.button : undefined, count: o.double === true ? 2 : 1 });
  await settle(page);
  return info(page);
}

async function typeText(id: unknown, ref: unknown, value: unknown, options: unknown): Promise<AgentPageInfo> {
  const page = pageOf(id);
  if (typeof value !== 'string') throw new Error('Give the text to type');
  const o = (options ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  const { objectId, backendNodeId } = await resolve(dbg, ref);
  const f = await facts(dbg, objectId);
  if (f.isCardField) guard(page, 'Card details are for you to enter');
  await send(dbg, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
  await send(dbg, 'DOM.focus', { backendNodeId });
  if (o.append !== true) {
    await send(dbg, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function () {
        if (typeof this.select === 'function' && 'value' in this) this.select();
        else { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
      }`,
    });
    if (!value) await pressKey(dbg, NAMED_KEYS.backspace, 0);
  }
  if (value) await send(dbg, 'Input.insertText', { text: value });
  if (o.submit === true) {
    if (f.inPaymentForm) {
      guard(page, 'Submitting this form would pay for something: that’s for you to do');
    }
    await pressKey(dbg, NAMED_KEYS.enter, 0);
  }
  await settle(page);
  return info(page);
}

async function selectOption(id: unknown, ref: unknown, choices: unknown): Promise<{ page: AgentPageInfo; selected: string[] }> {
  const page = pageOf(id);
  const wanted = Array.isArray(choices) ? choices.filter((c): c is string => typeof c === 'string') : [];
  if (wanted.length === 0) throw new Error('Name the option to choose, by its label or value');
  const dbg = await cdp(page);
  const { objectId } = await resolve(dbg, ref);
  const result = await send<{ result: { value?: { ok: boolean; selected: string[]; options: string[] } } }>(dbg, 'Runtime.callFunctionOn', {
    objectId,
    arguments: [{ value: wanted }],
    returnByValue: true,
    functionDeclaration: `function (wanted) {
      if (!(this instanceof HTMLSelectElement)) return { ok: false, selected: [], options: [] };
      const want = wanted.map((w) => w.toLowerCase().trim());
      const options = Array.from(this.options);
      const hits = options.filter((o) => want.includes(o.value.toLowerCase()) || want.includes(o.label.toLowerCase().trim()) || want.includes(o.text.toLowerCase().trim()));
      const chosen = hits.length ? hits : options.filter((o) => want.some((w) => o.text.toLowerCase().includes(w)));
      if (!chosen.length) return { ok: false, selected: [], options: options.map((o) => o.text.trim()) };
      for (const o of options) o.selected = this.multiple ? chosen.includes(o) : o === chosen[0];
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, selected: options.filter((o) => o.selected).map((o) => o.text.trim()), options: [] };
    }`,
  });
  const value = result.result.value;
  if (!value) throw new Error('Couldn’t choose that');
  if (!value.ok && value.options.length === 0) {
    throw new Error('That isn’t a list of options (<select>): click it, then click the option you want');
  }
  if (!value.ok) throw new Error(`No option matches. Its options: ${value.options.slice(0, 50).join(', ')}`);
  await settle(page);
  return { page: info(page), selected: value.selected };
}

/** Files to give a page: whole paths (~ for home) to readable files. */
async function checkFiles(raw: unknown): Promise<string[]> {
  const list = Array.isArray(raw) ? raw.filter((f): f is string => typeof f === 'string' && f !== '') : [];
  if (list.length === 0) throw new Error('Name the files to upload');
  if (list.length > 100) throw new Error('That’s more than 100 files');
  return Promise.all(
    list.map(async (raw) => {
      const file = raw === '~' ? os.homedir() : raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
      if (!path.isAbsolute(file)) throw new Error(`Give the file’s path in full: ${raw}`);
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(file);
        await fsp.access(file, fs.constants.R_OK);
      } catch {
        throw new Error(`There’s no file ${raw} to read`);
      }
      if (!stat.isFile()) throw new Error(`${raw} isn’t a file`);
      return path.resolve(file);
    }),
  );
}

/**
 * The <input type=file> an element is or stands for: itself, the field a
 * <label> is for, or the one file field inside it. Null if none.
 */
const FILE_INPUT_FUNCTION = `function () {
  const isFile = (el) => el instanceof HTMLInputElement && el.type === 'file';
  if (isFile(this)) return this;
  if (this instanceof HTMLLabelElement && isFile(this.control)) return this.control;
  const inside = this.querySelectorAll ? this.querySelectorAll('input[type=file]') : [];
  return inside.length === 1 ? inside[0] : null;
}`;

async function fileInput(dbg: Electron.Debugger, objectId: string): Promise<{ backendNodeId: number; multiple: boolean } | null> {
  const found = await send<{ result: { objectId?: string; subtype?: string } }>(dbg, 'Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: FILE_INPUT_FUNCTION,
  });
  const inputId = found.result.objectId;
  if (!inputId) return null;
  try {
    const { node } = await send<{ node: { backendNodeId: number } }>(dbg, 'DOM.describeNode', { objectId: inputId });
    const multiple = await send<{ result: { value?: boolean } }>(dbg, 'Runtime.callFunctionOn', {
      objectId: inputId,
      functionDeclaration: 'function () { return this.multiple; }',
      returnByValue: true,
    });
    return { backendNodeId: node.backendNodeId, multiple: multiple.result.value === true };
  } finally {
    await send(dbg, 'Runtime.releaseObject', { objectId: inputId }).catch(() => {});
  }
}

/** Wait (up to `ms`) for the page to ask for files. */
function chooserOpened(page: Page, ms: number): Promise<boolean> {
  if (page.chooser) return Promise.resolve(true);
  return new Promise((resolveWait) => {
    const done = () => {
      clearTimeout(timer);
      resolveWait(page.chooser !== null);
    };
    const timer = setTimeout(() => {
      page.chooserWaiters = page.chooserWaiters.filter((w) => w !== done);
      resolveWait(false);
    }, ms);
    page.chooserWaiters.push(done);
  });
}

/**
 * Give a page files, as the user choosing them in a file dialog would: into
 * the file field `ref` is (or a <label> for one, or what holds one), into
 * the one a click on `ref` asks for (a site's own Upload button), or with no
 * ref into the one the page last asked for.
 */
async function upload(id: unknown, ref: unknown, files: unknown): Promise<{ page: AgentPageInfo; files: string[] }> {
  const page = pageOf(id);
  const chosen = await checkFiles(files);
  const dbg = await cdp(page);
  let target: { backendNodeId: number; multiple: boolean } | null;
  if (ref === undefined || ref === null || ref === '') {
    target = page.chooser;
    if (!target) {
      throw new Error('The page hasn’t asked for a file: give the ref of its file field or Upload button (din web snapshot), or click that first');
    }
  } else {
    const { objectId } = await resolve(dbg, ref);
    target = await fileInput(dbg, objectId);
    if (!target) {
      // A button that opens the page's own hidden file field: press it, and
      // answer the request for files it makes.
      const f = await facts(dbg, objectId);
      if (paysForSomething(f)) guard(page, `Pressing “${f.label || 'this'}” would pay for something: that’s for you to do`);
      const at = await locate(dbg, ref);
      page.chooser = null;
      const opened = chooserOpened(page, 5000);
      await clickAt(dbg, at.x, at.y, {});
      if (!(await opened)) {
        throw new Error(`Pressing [ref=${String(ref)}] didn’t ask for a file. Give the ref of the file field, or of what opens the file picker`);
      }
      target = page.chooser;
    }
  }
  if (!target) throw new Error('The page’s file field is gone');
  if (chosen.length > 1 && !target.multiple) throw new Error('That file field takes one file');
  try {
    await send(dbg, 'DOM.setFileInputFiles', { files: chosen, backendNodeId: target.backendNodeId });
  } catch {
    page.chooser = null;
    changed();
    throw new Error('The page’s file field is gone: take a new snapshot');
  }
  page.chooser = null;
  changed();
  await settle(page);
  return { page: info(page), files: chosen };
}

async function press(id: unknown, combo: unknown): Promise<AgentPageInfo> {
  const page = pageOf(id);
  if (typeof combo !== 'string') throw new Error('Name a key, like Enter or Control+a');
  const { info: key, modifiers } = parseKey(combo);
  const dbg = await cdp(page);
  if (key.key === 'Enter' || key.key === ' ') {
    // Enter (or Space on a button) on what pays is pressing it.
    const focused = await send<{ result: { objectId?: string } }>(dbg, 'Runtime.evaluate', { expression: 'document.activeElement' });
    if (focused.result.objectId) {
      const f = await facts(dbg, focused.result.objectId);
      if (paysForSomething(f) || (key.key === 'Enter' && f.inPaymentForm)) {
        guard(page, 'Pressing that would pay for something: that’s for you to do');
      }
    }
  }
  await pressKey(dbg, key, modifiers);
  await settle(page);
  return info(page);
}

async function scroll(id: unknown, options: unknown): Promise<AgentPageInfo> {
  const page = pageOf(id);
  const o = (options ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  if (o.ref !== undefined && o.ref !== null) {
    const { backendNodeId } = await resolve(dbg, o.ref);
    await send(dbg, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
  } else {
    const { width, height } = page.size;
    const screens = typeof o.screens === 'number' ? o.screens : 1;
    await send(dbg, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: width / 2,
      y: height / 2,
      deltaX: 0,
      deltaY: Math.round(screens * height * 0.85),
    });
  }
  await new Promise((r) => setTimeout(r, 300));
  return info(page);
}

async function waitFor(id: unknown, options: unknown): Promise<{ page: AgentPageInfo; found: boolean }> {
  const page = pageOf(id);
  const o = (options ?? {}) as Record<string, unknown>;
  const timeout = Math.min(Math.max(typeof o.seconds === 'number' ? o.seconds : 10, 0.1), 120) * 1000;
  const appear = typeof o.text === 'string' && o.text ? o.text.toLowerCase() : null;
  const gone = typeof o.gone === 'string' && o.gone ? o.gone.toLowerCase() : null;
  const dbg = await cdp(page);
  const deadline = Date.now() + timeout;
  if (!appear && !gone) {
    await waitForLoad(page, timeout);
    await new Promise((r) => setTimeout(r, Math.min(timeout, 1000)));
    return { page: info(page), found: true };
  }
  while (Date.now() < deadline) {
    if (page.contents.isDestroyed()) break;
    const result = await send<{ result: { value?: unknown } }>(dbg, 'Runtime.evaluate', {
      expression: 'document.body ? document.body.innerText : ""',
      returnByValue: true,
    }).catch(() => ({ result: { value: '' } }));
    const body = typeof result.result.value === 'string' ? result.result.value.toLowerCase() : '';
    if ((!appear || body.includes(appear)) && (!gone || !body.includes(gone))) return { page: info(page), found: true };
    await new Promise((r) => setTimeout(r, 300));
  }
  return { page: info(page), found: false };
}

async function navigate(id: unknown, how: unknown, url?: unknown): Promise<AgentPageInfo> {
  const page = pageOf(id);
  const history = page.contents.navigationHistory;
  if (how === 'goto') await load(page, checkUrl(url));
  else if (how === 'back') {
    if (!history.canGoBack()) throw new Error('There’s no page before this one');
    history.goBack();
    await settle(page);
  } else if (how === 'forward') {
    if (!history.canGoForward()) throw new Error('There’s no page after this one');
    history.goForward();
    await settle(page);
  } else if (how === 'reload') {
    page.contents.reload();
    await settle(page);
  } else throw new Error('Not a way to navigate');
  return info(page);
}

// ---------------------------------------------------------------------------
// Handing a page to the user, and showing it
// ---------------------------------------------------------------------------

function startHandoff(page: Page, reason: string): void {
  if (page.handoff) page.handoff.reason = reason;
  else page.handoff = { reason, at: Date.now(), waiters: [] };
  sendToShell('agent-browser:handoff', { id: page.id, reason });
  changed();
}

function endHandoff(page: Page, outcome: 'handed-back' | 'closed' | 'timed-out'): void {
  const handoff = page.handoff;
  if (!handoff) return;
  page.handoff = null;
  for (const waiter of handoff.waiters) waiter(outcome);
  changed();
}

async function handOff(id: unknown, reason: unknown, wait: unknown): Promise<{ outcome: 'shown' | 'handed-back' | 'closed' | 'timed-out'; page: AgentPageInfo | null }> {
  const page = pageOf(id);
  const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'The Assistant needs you for this';
  startHandoff(page, why);
  if (wait !== true) return { outcome: 'shown', page: info(page) };
  const outcome = await new Promise<'handed-back' | 'closed' | 'timed-out'>((resolveWait) => {
    const timer = setTimeout(() => resolveWait('timed-out'), HANDOFF_WAIT_MS);
    page.handoff?.waiters.push((o) => {
      clearTimeout(timer);
      resolveWait(o);
    });
  });
  return { outcome, page: pages.has(page.id) ? info(page) : null };
}

function onPaint(page: Page, image: Electron.NativeImage): void {
  if (page.viewers === 0) return;
  const now = Date.now();
  const wait = 1000 / VIEW_FPS - (now - page.frameAt);
  if (wait > 0) {
    // The last frame of a burst still goes, a moment later.
    if (!page.frameTimer) {
      page.frameTimer = setTimeout(() => {
        page.frameTimer = null;
        if (!page.contents.isDestroyed() && page.viewers > 0) page.contents.invalidate();
      }, wait);
    }
    return;
  }
  page.frameAt = now;
  sendFrame(page, image);
}

function sendFrame(page: Page, image: Electron.NativeImage): void {
  if (image.isEmpty()) return;
  const { width, height } = image.getSize();
  sendToShell('agent-browser:frame', { id: page.id, width, height, jpeg: image.toJPEG(80) });
}

function view(id: unknown, on: unknown): void {
  const page = pageOf(id);
  page.viewers = Math.max(0, page.viewers + (on === true ? 1 : -1));
  page.contents.setFrameRate(page.viewers > 0 ? 30 : 2);
  if (page.viewers > 0) {
    page.frameAt = 0;
    page.contents.invalidate();
    void page.contents.capturePage().then((image) => sendFrame(page, image), () => {});
  }
  changed();
}

function resize(id: unknown, width: unknown, height: unknown): void {
  const page = pageOf(id);
  const w = typeof width === 'number' ? Math.round(width) : NaN;
  const h = typeof height === 'number' ? Math.round(height) : NaN;
  if (!(w >= 320 && w <= 3840 && h >= 240 && h <= 2400)) return;
  page.size = { width: w, height: h };
  page.win.setContentSize(w, h);
  void cdp(page)
    .then(() => setViewport(page))
    .then(() => page.contents.invalidate(), () => {});
  changed();
}

const VIEW_BUTTONS = new Set(['none', 'left', 'middle', 'right']);
/** Cross-origin frames inside cross-origin frames, as deep as the viewer's input looks. */
const FRAME_DEPTH = 8;

/**
 * The cross-origin frame an element is, if it is one: its session. Only the
 * frames another process renders: the page's own process routes input to
 * the rest.
 */
async function frameSession(page: Page, dbg: Electron.Debugger, objectId: string, session: string | undefined): Promise<string | undefined> {
  const { node } = (await dbg.sendCommand('DOM.describeNode', { objectId }, session)) as { node: { frameId?: string } };
  return node.frameId ? page.frames.get(node.frameId) : undefined;
}

/**
 * What's under the viewer's pointer: the page, or the cross-origin frame
 * there (a card field from Stripe, a captcha, a sign-in with Google), with
 * the point in that frame's own viewport. An offscreen page's input never
 * reaches a frame another process renders (Electron 43: Input over the
 * page's session, and sendInputEvent alike, stop at the <iframe>), so a
 * frame's events go to its own session.
 */
async function viewerTarget(page: Page, dbg: Electron.Debugger, x: number, y: number): Promise<ViewerTarget> {
  const target: ViewerTarget = { session: undefined, dx: 0, dy: 0 };
  if (page.frames.size === 0) return target;
  const objectGroup = 'din-viewer';
  for (let depth = 0; depth < FRAME_DEPTH; depth++) {
    const session = target.session;
    try {
      const hit = (await dbg.sendCommand('Runtime.evaluate', {
        expression: `document.elementFromPoint(${x - target.dx}, ${y - target.dy})`,
        objectGroup,
      }, session)) as { result: { objectId?: string } };
      const objectId = hit.result.objectId;
      if (!objectId) break;
      const child = await frameSession(page, dbg, objectId, session);
      if (!child) break;
      // Where its content starts, in this frame's viewport: inside its border and padding.
      const box = (await dbg.sendCommand('DOM.getBoxModel', { objectId }, session)) as { model: { content: number[] } };
      target.session = child;
      target.dx += box.model.content[0];
      target.dy += box.model.content[1];
    } catch {
      break;
    } finally {
      void dbg.sendCommand('Runtime.releaseObjectGroup', { objectGroup }, session).catch(() => {});
    }
  }
  return target;
}

/** Where the viewer's keys go: the cross-origin frame that has the focus, or the page. */
async function focusedSession(page: Page, dbg: Electron.Debugger): Promise<string | undefined> {
  let session: string | undefined;
  if (page.frames.size === 0) return session;
  const objectGroup = 'din-viewer';
  for (let depth = 0; depth < FRAME_DEPTH; depth++) {
    const here = session;
    try {
      const active = (await dbg.sendCommand('Runtime.evaluate', { expression: 'document.activeElement', objectGroup }, here)) as {
        result: { objectId?: string };
      };
      if (!active.result.objectId) break;
      const child = await frameSession(page, dbg, active.result.objectId, here);
      if (!child) break;
      session = child;
    } catch {
      break;
    } finally {
      void dbg.sendCommand('Runtime.releaseObjectGroup', { objectGroup }, here).catch(() => {});
    }
  }
  return session;
}

/** The user's pointer and keys, from the window showing the page, one event at a time. */
function input(id: unknown, raw: unknown): Promise<void> {
  const page = pageOf(id);
  const next = page.viewerQueue.then(() => deliver(page, raw));
  page.viewerQueue = next.catch(() => {});
  return next;
}

async function deliver(page: Page, raw: unknown): Promise<void> {
  if (page.contents.isDestroyed()) return;
  const e = (raw ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  const modifiers = typeof e.modifiers === 'number' ? e.modifiers & 15 : 0;
  if ((e.type === 'mouse' && e.kind === 'mousePressed') || (e.type === 'key' && e.kind === 'keyDown')) page.viewerInputAt = Date.now();
  if (e.type === 'mouse') {
    const kind = e.kind;
    if (kind !== 'mousePressed' && kind !== 'mouseReleased' && kind !== 'mouseMoved' && kind !== 'mouseWheel') return;
    const x = Number(e.x);
    const y = Number(e.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const buttons = typeof e.buttons === 'number' ? e.buttons & 31 : 0;
    // A drag stays with where it began (selecting text in a field), as a
    // pointer captured by a frame does.
    const target = page.grab && kind !== 'mouseWheel' ? page.grab : await viewerTarget(page, dbg, x, y);
    if (kind === 'mousePressed') page.grab = target;
    else if (buttons === 0 && kind !== 'mouseWheel') page.grab = null;
    let button = typeof e.button === 'string' && VIEW_BUTTONS.has(e.button) ? e.button : 'none';
    // A move with a button held is a drag only if it names the button: the
    // protocol's moves with 'none' select nothing, even with buttons set.
    if (kind === 'mouseMoved' && button === 'none') button = buttons & 1 ? 'left' : buttons & 4 ? 'middle' : buttons & 2 ? 'right' : 'none';
    await dbg.sendCommand('Input.dispatchMouseEvent', {
      type: kind,
      x: x - target.dx,
      y: y - target.dy,
      modifiers,
      button,
      buttons,
      clickCount: typeof e.clickCount === 'number' ? Math.min(Math.max(e.clickCount, 0), 3) : 0,
      deltaX: kind === 'mouseWheel' ? Number(e.deltaX) || 0 : undefined,
      deltaY: kind === 'mouseWheel' ? Number(e.deltaY) || 0 : undefined,
    }, target.session);
  } else if (e.type === 'key') {
    const kind = e.kind;
    if (kind !== 'keyDown' && kind !== 'keyUp') return;
    const key = typeof e.key === 'string' ? e.key.slice(0, 32) : '';
    const code = typeof e.code === 'string' ? e.code.slice(0, 32) : '';
    const keyCode = typeof e.keyCode === 'number' ? e.keyCode : 0;
    const textValue = typeof e.text === 'string' ? e.text.slice(0, 8) : undefined;
    await dbg.sendCommand('Input.dispatchKeyEvent', {
      type: kind === 'keyUp' ? 'keyUp' : textValue ? 'keyDown' : 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      modifiers,
      text: kind === 'keyDown' ? textValue : undefined,
      unmodifiedText: kind === 'keyDown' ? textValue : undefined,
      autoRepeat: e.repeat === true,
    }, await focusedSession(page, dbg));
  } else if (e.type === 'text' && typeof e.text === 'string') {
    await dbg.sendCommand('Input.insertText', { text: e.text.slice(0, 10_000) }, await focusedSession(page, dbg));
  }
  page.usedAt = Date.now();
}

// ---------------------------------------------------------------------------

function sweepIdle(): void {
  const now = Date.now();
  for (const page of [...pages.values()]) {
    if (page.viewers > 0 || page.handoff) continue;
    if (now - page.usedAt > IDLE_MS) closePage(page);
  }
}

export function registerAgentBrowserHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
  browserSession: () => Electron.Session;
  torSession: () => Electron.Session;
  pickFiles: (contents: Electron.WebContents, backendNodeId: number, origin: string, multiple: boolean) => void;
}): void {
  const { assertShellSender } = options;
  sendToShell = options.sendToShell;
  pickFiles = options.pickFiles;
  browserSession = options.browserSession;
  torSession = options.torSession;

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(`agent-browser:${channel}`, async (event, ...args: unknown[]) => {
      assertShellSender(event);
      try {
        return await fn(...args);
      } catch (error) {
        // A hand-off isn't a failure of the bridge: the command says what happened.
        if (error instanceof HandedOff) return { handedOff: error.message };
        throw error;
      }
    });

  handle('list', () => [...pages.values()].map(info));
  handle('open', (o) => open(o));
  handle('navigate', (id, how, url) => navigate(id, how, url));
  handle('snapshot', (id, o) => snapshot(id, o));
  handle('text', (id, o) => pageText(id, o));
  handle('screenshot', (id, file) => screenshot(id, file));
  handle('click', (id, ref, o) => click(id, ref, o));
  handle('type', (id, ref, value, o) => typeText(id, ref, value, o));
  handle('select', (id, ref, choices) => selectOption(id, ref, choices));
  handle('upload', (id, ref, files) => upload(id, ref, files));
  handle('press', (id, combo) => press(id, combo));
  handle('scroll', (id, o) => scroll(id, o));
  handle('wait', (id, o) => waitFor(id, o));
  handle('downloads', (id) => pageOf(id).downloads.map((d) => ({ ...d })));
  handle('close', (id) => {
    if (id === 'all') for (const page of [...pages.values()]) closePage(page);
    else closePage(pageOf(id));
  });
  handle('handOff', (id, reason, wait) => handOff(id, reason, wait));
  handle('handBack', (id) => endHandoff(pageOf(id), 'handed-back'));
  handle('profiles', () => listProfiles());
  handle('removeProfile', (name) => removeProfile(name));
  handle('view', (id, on) => view(id, on));
  handle('resize', (id, w, h) => resize(id, w, h));
  handle('input', (id, e) => input(id, e));

  setInterval(sweepIdle, 60_000).unref();
  app.on('before-quit', () => {
    for (const page of [...pages.values()]) closePage(page);
  });
}

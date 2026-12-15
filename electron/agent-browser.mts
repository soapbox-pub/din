// The Assistant in the Web Browser (window.dinos.agentBrowser, for the tab
// commands of `din browser`): it reads and works in the Web Browser's own
// tabs, as a person would, while the user goes on with what they're doing.
// Types are src/lib/agentBrowser.ts; the commands are
// src/lib/commands/browserTabs.ts.
//
// A tab is a browser tab's <webview> guest, by its WebContents id: one of
// the user's, in a window of theirs, or one the Assistant opened in a
// window of its own, which the desktop keeps out of sight (a Web Browser
// window drawn transparent and let through by the pointer, so its pages
// run and paint as on screen; WindowState's `assistant`) until it's handed
// to the user. Either way it's the same browser: the user's sign-ins,
// cookies, passwords, passkeys and extensions, and nothing a site could
// tell from the user's own tabs. This module never makes a tab; the desktop
// does (src/lib/browserTabs.ts).
//
// Main drives a tab over its DevTools protocol connection, which every
// browser tab already has attached for its file choosers (main.mts,
// attachFileChooserInterception), held here as `assistant` while it works
// (guest-debugger.mts): a snapshot of its accessibility tree, whose
// interactive elements carry refs (their DOM nodes' backend ids, which last
// as long as the node does), and clicks, typing, keys and scrolling as input
// events, as a person's are. Screenshots are the page's own surface
// (capturePage), which a transparent window still has.
//
// A tab's page takes the Assistant's keys and typing straight, as Electron's
// input events (sendInputEvent) and the editing command a keyboard's typing
// is: never through the keyboard's focus, which the protocol's key events
// and insertText follow, and which may be in another window the user is
// typing in. Its clicks are the protocol's, as a person's, and the desktop
// keeps the user's keyboard where it was around them (src/lib/browserTabs.ts,
// Window's `assistant`); they aren't told to the desktop as the user's
// presses either (isAssistantInput).
//
// What keeps it honest:
// - It's never secret. A tab the Assistant is working in says so over the
//   page, with Stop, which keeps the Assistant out of it for a while.
// - Paying is the user's. A click (or Enter) on what commits a payment, and
//   typing into a card field, isn't done: the command fails, and the tab is
//   put in front of the user to finish (paymentGuard). There's no way around
//   that here.
// - A page asking for files gets what `din browser upload` names only when
//   the Assistant's own click or key asked; the user's own clicks open Din's
//   file picker as ever (claimFileChooser).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ipcMain, webContents } from 'electron';
import { holdDebugger, holdsDebugger, releaseDebugger } from './guest-debugger.mts';

/** Whose session a tab is in: the user's, a private window's, or Tor's. */
type Profile = 'you' | 'private' | 'tor';

interface Handoff {
  reason: string;
  at: number;
  waiters: ((outcome: 'handed-back' | 'closed' | 'timed-out') => void)[];
}

/** What this module keeps about a tab it has worked in. */
interface Page {
  id: number;
  contents: Electron.WebContents;
  usedAt: number;
  /** When the Assistant last pressed or typed in it, for its file choosers. */
  actedAt: number;
  /** Until when it's shown as being worked in. */
  workingUntil: number;
  /** Commands working in it now. */
  busy: number;
  /** Of those, the ones pressing, typing or scrolling in it. */
  inputting: number;
  /** Until when the user's Stop keeps the Assistant out of it. */
  stoppedUntil: number;
  handoff: Handoff | null;
  downloads: { file: string; url: string; state: string }[];
  /** Whether the domains it needs are on, since it was last held. */
  attached: Promise<void> | null;
  /**
   * The <input type=file> the page last asked for files for, after the
   * Assistant's own click (Page.fileChooserOpened), waiting on
   * `din browser upload`, in the frame of `session`; gone when it navigates.
   */
  chooser: { backendNodeId: number; multiple: boolean; session: string | undefined } | null;
  /** Told when the page asks for files. */
  chooserWaiters: (() => void)[];
  releaseTimer: NodeJS.Timeout | null;
  statusTimer: NodeJS.Timeout | null;
}

/** What the desktop is told about a tab. */
export interface AgentTabInfo {
  id: number;
  profile: Profile;
  url: string;
  title: string;
  loading: boolean;
  /** The Assistant is working in it now, or was a moment ago. */
  working: boolean;
  /** The user pressed Stop on it a little while ago. */
  stopped: boolean;
  handoff: { reason: string; at: number } | null;
  /** It asked for files, which `din browser upload` can give it. */
  fileChooser: { multiple: boolean } | null;
}

/**
 * The Assistant pressed or typed in a page: its own file chooser is the
 * Assistant's, and the page may open a window, as after a person's press
 * (popups.mts).
 */
function acted(page: Page): void {
  page.actedAt = Date.now();
  pressed(page.contents);
}

/** How long after its last command a tab still shows it's being worked in. */
const WORKING_MS = 4000;
/** How long the user's Stop keeps the Assistant out of a tab. */
const STOPPED_MS = 5 * 60_000;
/** How long a tab's DevTools connection stays set up after its last command. */
const RELEASE_MS = 60_000;
/** How long a hand-off waits for the user before the command gives up waiting (the tab stays). */
const HANDOFF_WAIT_MS = 15 * 60_000;
/** How soon after the Assistant's own click or key a page's request for files is the Assistant's. */
const OWN_CHOOSER_MS = 2000;
/** How soon after the Assistant's own click or key a download is the Assistant's (a server may be slow to answer). */
const OWN_DOWNLOAD_MS = 10_000;
const HOLDER = 'assistant';

let profileOf: (contents: Electron.WebContents) => Profile | null = () => null;
let sendToShell: (channel: string, payload?: unknown) => void = () => {};
let pressed: (contents: Electron.WebContents) => void = () => {};

const pages = new Map<number, Page>();
/** Tabs in the Assistant's own windows, until they're handed to the user. */
const outOfSight = new Set<number>();
/** Downloads of tabs the Assistant hasn't worked in yet, by tab, for when it does. */
const earlyDownloads = new Map<number, Page['downloads']>();
/** Tabs the desktop has said are in the Assistant's windows or the user's. */
const reported = new Set<number>();
/** Who's waiting for the desktop's word on a tab (whenTabReported). */
const reportWaiters = new Map<number, Set<() => void>>();

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

/** Every browser tab there is, the user's and the Assistant's windows' alike. */
function browserTabs(): Electron.WebContents[] {
  return webContents.getAllWebContents().filter((c) => !c.isDestroyed() && profileOf(c) !== null);
}

function info(page: Page): AgentTabInfo {
  return infoOf(page.contents, page);
}

function infoOf(contents: Electron.WebContents, page: Page | undefined): AgentTabInfo {
  const now = Date.now();
  const alive = !contents.isDestroyed();
  return {
    id: contents.id,
    profile: (alive && profileOf(contents)) || 'you',
    url: alive ? contents.getURL() : '',
    title: alive ? contents.getTitle() : '',
    loading: alive && contents.isLoading(),
    working: !!page && (page.busy > 0 || page.workingUntil > now),
    stopped: !!page && page.stoppedUntil > now,
    handoff: page?.handoff ? { reason: page.handoff.reason, at: page.handoff.at } : null,
    fileChooser: page?.chooser ? { multiple: page.chooser.multiple } : null,
  };
}

function list(): AgentTabInfo[] {
  return browserTabs().map((c) => infoOf(c, pages.get(c.id)));
}

let changedTimer: NodeJS.Timeout | null = null;
/** Tell the desktop which tabs are being worked in or are handed to the user. */
function changed(): void {
  if (changedTimer) return;
  changedTimer = setTimeout(() => {
    changedTimer = null;
    sendToShell(
      'agent-browser:changed',
      [...pages.values()].filter((p) => !p.contents.isDestroyed()).map(info).filter((t) => t.working || t.stopped || t.handoff),
    );
  }, 50);
}

/** The tab a command names: a browser tab, which the user hasn't stopped the Assistant in. */
function pageOf(id: unknown): Page {
  const wcId = typeof id === 'number' ? id : typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : NaN;
  const contents = Number.isInteger(wcId) ? webContents.fromId(wcId) : undefined;
  if (!contents || contents.isDestroyed() || profileOf(contents) === null) {
    throw new Error(`There’s no browser tab ${String(id)}: din browser tabs lists them`);
  }
  let page = pages.get(wcId);
  if (!page) {
    page = {
      id: wcId,
      contents,
      usedAt: Date.now(),
      actedAt: 0,
      workingUntil: 0,
      busy: 0,
      inputting: 0,
      stoppedUntil: 0,
      handoff: null,
      downloads: earlyDownloads.get(wcId) ?? [],
      attached: null,
      chooser: null,
      chooserWaiters: [],
      releaseTimer: null,
      statusTimer: null,
    };
    adopt(page);
    earlyDownloads.delete(wcId);
  }
  if (page.stoppedUntil > Date.now()) {
    throw new Error('The user took this tab back (they pressed Stop on it). Don’t use it again unless they ask you to');
  }
  page.usedAt = Date.now();
  return page;
}

function adopt(page: Page): void {
  const { contents } = page;
  pages.set(page.id, page);
  contents.on('did-navigate', () => {
    page.chooser = null;
  });
  contents.once('destroyed', () => forget(page));
}

/**
 * A download a tab started, for `din browser downloads`: main's download
 * handler (main.mts) tells the returned function how it goes, and the
 * file's path once it's where it
 * stays (never the folder it comes down into while the user picks where it
 * goes), kept from before the Assistant's first command in the tab. Null
 * for what isn't a browser tab.
 */
export function trackDownload(
  contents: Electron.WebContents | undefined,
  url: string,
): ((update: { state: string; file?: string }) => void) | null {
  if (!contents || contents.isDestroyed() || profileOf(contents) === null) return null;
  // A tab the Assistant hasn't worked in yet keeps its downloads for when it
  // does (pageOf): `din browser open` straight onto a file downloads before
  // the Assistant's first command in the tab.
  let list = pages.get(contents.id)?.downloads ?? earlyDownloads.get(contents.id);
  if (!list) {
    const fresh: Page['downloads'] = [];
    list = fresh;
    earlyDownloads.set(contents.id, fresh);
    const id = contents.id;
    contents.once('destroyed', () => earlyDownloads.delete(id));
  }
  if (list.length >= 100) list.shift();
  const entry = { file: '', url, state: 'progressing' };
  list.push(entry);
  return (update) => {
    entry.state = update.state;
    if (update.file !== undefined) entry.file = update.file;
  };
}

/**
 * Whether a download a tab starts is the Assistant's, not the user's: the
 * tab is in one of the Assistant's windows, out of the user's sight (the
 * desktop says which, setOutOfSight), or the Assistant pressed or typed in
 * it a moment ago and hasn't handed it to the user. Main saves those
 * straight to ~/Downloads rather than asking where on the user's screen.
 */
export function isAssistantDownload(contents: Electron.WebContents): boolean {
  if (outOfSight.has(contents.id)) return true;
  const page = pages.get(contents.id);
  if (!page || page.handoff) return false;
  return page.inputting > 0 || Date.now() - page.actedAt < OWN_DOWNLOAD_MS;
}

/**
 * Whether a tab is in one of the Assistant's windows, out of the user's
 * sight. Nothing the desktop draws for a page (the Passwords autofill, its
 * offer to save a login) is drawn for one: it would show on the user's
 * screen over a page they can't see.
 */
export function isOutOfSight(contents: Electron.WebContents): boolean {
  return outOfSight.has(contents.id);
}

// ---------------------------------------------------------------------------
// The user's keys stay the user's. A page out of their sight can still get
// the keyboard for a moment: the Assistant's click in it, or its own
// autofocus, focuses it as a press would, and the desktop gives the focus
// back only once it has heard (keepingFocus, Window's `assistant`). Whatever
// the user typed meanwhile went into the Assistant's page, a field it was
// filling in, and was missing from theirs. So those keys never reach the
// page: they're held until the focus is back where the user had it, and
// then pressed there, in the order they came.
// ---------------------------------------------------------------------------

/** While above 0, the keys sent to a page are the Assistant's own. */
let ownKeys = 0;

/** Send the Assistant's own key or character to a page. */
function sendOwnKey(contents: Electron.WebContents, event: Electron.KeyboardInputEvent): void {
  ownKeys++;
  try {
    contents.sendInputEvent(event);
  } finally {
    ownKeys--;
  }
}

/** Keys main acts on itself (attachMediaKeys), whichever page has the keyboard. */
const SYSTEM_KEY = /^(Audio|Media|Brightness|Launch|Mic)/;

/** How long the user's keys are held waiting for the focus to come back. */
const STRAY_KEYS_MS = 1000;

/** The user's keys held from a page out of their sight, by its WebContents id. */
const strayKeys = new Map<number, { keys: Electron.Input[]; since: number; timer: NodeJS.Timeout | null }>();

/**
 * Keep the user's typing out of a guest while it's out of their sight
 * (main.mts calls it for every <webview> guest, before its other key
 * handlers). Super's combinations go on as they were: they're the desktop's
 * shortcuts, which the other handlers forward.
 */
export function keepUserKeys(contents: Electron.WebContents): void {
  const id = contents.id;
  contents.on('before-input-event', (event, input) => {
    if (ownKeys > 0 || !outOfSight.has(id) || input.meta) return;
    if (input.type !== 'keyDown' && input.type !== 'keyUp') return;
    // The system's keys (sound, brightness, media, switching layouts) are
    // main's wherever they're pressed; pressed again, they'd act twice.
    if (SYSTEM_KEY.test(input.key) || input.key === 'Unidentified') return;
    if (input.key === ' ' && input.control) return;
    event.preventDefault();
    let held = strayKeys.get(id);
    if (!held) strayKeys.set(id, (held = { keys: [], since: Date.now(), timer: null }));
    held.keys.push(input);
    if (!held.timer) flushStrayKeys(contents, id);
  });
  contents.once('destroyed', () => {
    const held = strayKeys.get(id);
    if (held?.timer) clearTimeout(held.timer);
    strayKeys.delete(id);
  });
}

/** Press the held keys where the focus is, once it has left the page. */
function flushStrayKeys(contents: Electron.WebContents, id: number): void {
  const held = strayKeys.get(id);
  if (!held) return;
  held.timer = null;
  const gone = contents.isDestroyed();
  if (!gone && contents.isFocused() && Date.now() - held.since < STRAY_KEYS_MS) {
    held.timer = setTimeout(() => flushStrayKeys(contents, id), 8);
    return;
  }
  strayKeys.delete(id);
  // Still in the page after all that: the desktop never took the focus
  // back, and there's nowhere of the user's to type them.
  if (!gone && contents.isFocused()) return;
  const focused = webContents.getAllWebContents().filter((wc) => !wc.isDestroyed() && wc.id !== id && wc.isFocused());
  const target =
    focused.find((wc) => wc.getType() === 'webview' && !outOfSight.has(wc.id)) ??
    focused.find((wc) => wc.getType() === 'window');
  if (!target) return;
  for (const input of held.keys) replayKey(target, input);
}

/** Press a key the user pressed, as they pressed it, in another page. */
function replayKey(target: Electron.WebContents, input: Electron.Input): void {
  if (input.type !== 'keyDown' && input.type !== 'keyUp') return;
  const key = input.key === 'Unidentified' ? '' : input.key;
  if (!key) return;
  const modifiers: NonNullable<Electron.InputEvent['modifiers']> = [];
  if (input.alt) modifiers.push('alt');
  if (input.control) modifiers.push('control');
  if (input.shift) modifiers.push('shift');
  if (input.isAutoRepeat) modifiers.push('isautorepeat');
  const keyCode = ELECTRON_KEYS[key] ?? key;
  target.sendInputEvent({ type: input.type, keyCode, modifiers });
  if (input.type !== 'keyDown' || input.control || input.alt) return;
  const text = key === 'Enter' ? '\r' : [...key].length === 1 ? key : null;
  if (text) target.sendInputEvent({ type: 'char', keyCode: text, modifiers });
}

/**
 * Whether the desktop has said whose window a tab is in yet. A tab the
 * Assistant opens straight onto a file (`din browser open` of a download)
 * starts downloading before the desktop has; main waits for its word
 * (whenTabReported) before choosing between asking and saving quietly.
 */
export function isTabReported(contents: Electron.WebContents): boolean {
  return reported.has(contents.id);
}

/** Resolves once the desktop has said whose window a tab is in, or after `ms`. */
export function whenTabReported(contents: Electron.WebContents, ms: number): Promise<void> {
  if (reported.has(contents.id) || contents.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      const waiting = reportWaiters.get(contents.id);
      if (waiting) waiting.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    let waiting = reportWaiters.get(contents.id);
    if (!waiting) reportWaiters.set(contents.id, (waiting = new Set()));
    waiting.add(done);
  });
}

/** The desktop's word on which tabs are in the Assistant's windows, out of the user's sight, and which aren't. */
function setOutOfSight(ids: unknown, hidden: unknown): void {
  if (!Array.isArray(ids)) return;
  for (const id of ids) {
    if (typeof id !== 'number') continue;
    const contents = webContents.fromId(id);
    if (!contents || contents.isDestroyed() || profileOf(contents) === null) continue;
    if (!reported.has(id)) {
      reported.add(id);
      contents.once('destroyed', () => {
        reported.delete(id);
        outOfSight.delete(id);
        reportWaiters.delete(id);
      });
    }
    if (hidden === true) outOfSight.add(id);
    else outOfSight.delete(id);
    const waiting = reportWaiters.get(id);
    reportWaiters.delete(id);
    for (const done of waiting ?? []) done();
  }
}

function forget(page: Page): void {
  if (pages.get(page.id) !== page) return;
  pages.delete(page.id);
  if (page.releaseTimer) clearTimeout(page.releaseTimer);
  if (page.statusTimer) clearTimeout(page.statusTimer);
  endHandoff(page, 'closed');
  changed();
}

/**
 * A command at work in a tab: shown as such while it runs and a moment
 * after, and its DevTools connection let go once it's been left alone.
 */
async function working<T>(id: unknown, fn: (page: Page) => Promise<T>, input = false): Promise<T> {
  const page = pageOf(id);
  page.busy++;
  if (input) page.inputting++;
  if (page.releaseTimer) {
    clearTimeout(page.releaseTimer);
    page.releaseTimer = null;
  }
  changed();
  try {
    return await fn(page);
  } finally {
    page.busy--;
    if (input) page.inputting--;
    page.workingUntil = Date.now() + WORKING_MS;
    changed();
    if (page.statusTimer) clearTimeout(page.statusTimer);
    page.statusTimer = setTimeout(changed, WORKING_MS + 50);
    if (page.busy === 0) {
      page.releaseTimer = setTimeout(() => release(page), RELEASE_MS);
    }
  }
}

/**
 * Whether the Assistant is pressing, typing or scrolling in a tab now: main
 * doesn't pass what it does on to the desktop as the user's own presses
 * (which raise the window they're in, and close menus).
 */
export function isAssistantInput(contents: Electron.WebContents): boolean {
  return (pages.get(contents.id)?.inputting ?? 0) > 0;
}

/** Let go of a tab's DevTools connection: the page acts as unfocused as it is again. */
function release(page: Page): void {
  page.releaseTimer = null;
  if (page.busy > 0 || page.contents.isDestroyed()) return;
  page.attached = null;
  if (!holdsDebugger(page.contents, HOLDER)) return;
  void page.contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
  releaseDebugger(page.contents, HOLDER);
}

/** The DevTools protocol, held and set up for what every command needs. */
function cdp(page: Page): Promise<Electron.Debugger> {
  const dbg = page.contents.debugger;
  if (!page.attached || !holdsDebugger(page.contents, HOLDER)) {
    const setUp = async () => {
      await dbg.sendCommand('Page.enable');
      await dbg.sendCommand('DOM.enable');
      await dbg.sendCommand('Accessibility.enable');
      // A tab in a window the user isn't in (one of the Assistant's) isn't
      // focused: let it act as if it were, so focus, caret and
      // :focus-within behave as on screen.
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    };
    // A reset (DevTools opening on the tab) attaches afresh: set up again.
    const reapply = () => {
      page.attached = setUp().catch(() => {});
    };
    if (!holdDebugger(page.contents, HOLDER, reapply)) {
      return Promise.reject(new Error('The tab is gone'));
    }
    page.attached = setUp();
  }
  return page.attached.then(() => dbg);
}

/** The page's viewport, in its CSS pixels (a screenshot's). */
async function viewport(dbg: Electron.Debugger): Promise<{ width: number; height: number }> {
  const result = await send<{ result: { value?: { width: number; height: number } } }>(dbg, 'Runtime.evaluate', {
    expression: '({ width: innerWidth, height: innerHeight })',
    returnByValue: true,
  });
  return result.result.value ?? { width: 0, height: 0 };
}

/** Web pages only: what the Assistant may open. */
export function checkUrl(raw: unknown): string {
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
    throw new Error('The Assistant opens http and https pages only');
  }
  return url.href;
}

function send<T = unknown>(dbg: Electron.Debugger, method: string, params?: object): Promise<T> {
  return dbg.sendCommand(method, params) as Promise<T>;
}

function waitForLoad(page: Page, timeoutMs: number): Promise<void> {
  const contents = page.contents;
  if (contents.isDestroyed() || !contents.isLoading()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      contents.removeListener('did-stop-loading', done);
      contents.removeListener('destroyed', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    contents.once('did-stop-loading', done);
    contents.once('destroyed', done);
  });
}

/** After an action: a moment for what it set off, and for a load it started to end. */
async function settle(page: Page): Promise<void> {
  await new Promise((r) => setTimeout(r, 400));
  await waitForLoad(page, 10_000);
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

/**
 * A page asked for files (main's file-chooser interception, before it opens
 * Din's picker): the Assistant's, if its own click or key just asked, or
 * `din browser upload` is waiting on one. True when it took it.
 */
export function claimFileChooser(
  contents: Electron.WebContents,
  backendNodeId: number,
  multiple: boolean,
  session: string | undefined,
): boolean {
  const page = pages.get(contents.id);
  if (!page) return false;
  const ours = page.chooserWaiters.length > 0 || Date.now() - page.actedAt < OWN_CHOOSER_MS;
  if (!ours) return false;
  page.chooser = { backendNodeId, multiple, session };
  const waiters = page.chooserWaiters.splice(0);
  for (const waiter of waiters) waiter();
  changed();
  return true;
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

async function snapshot(page: Page, options: unknown): Promise<{ tab: AgentTabInfo; text: string; truncated: boolean }> {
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
  return { tab: info(page), text: lines.join('\n'), truncated };
}

async function pageText(page: Page, options: unknown): Promise<{ tab: AgentTabInfo; text: string; total: number }> {
  const o = (options ?? {}) as Record<string, unknown>;
  const from = typeof o.from === 'number' && o.from > 0 ? Math.floor(o.from) : 0;
  const max = typeof o.maxChars === 'number' && o.maxChars > 0 ? Math.min(o.maxChars, 400_000) : 40_000;
  const dbg = await cdp(page);
  const result = await send<{ result: { value?: unknown } }>(dbg, 'Runtime.evaluate', {
    expression: 'document.body ? document.body.innerText : ""',
    returnByValue: true,
  });
  const all = typeof result.result.value === 'string' ? result.result.value.replace(/\n{3,}/g, '\n\n') : '';
  return { tab: info(page), text: all.slice(from, from + max), total: all.length };
}

async function screenshot(page: Page, file: unknown): Promise<{ path: string; width: number; height: number }> {
  const dbg = await cdp(page);
  const { width, height } = await viewport(dbg);
  // The page's own surface: there in a window drawn transparent (the
  // Assistant's), which the protocol's screenshot, taken from what's
  // composited on screen, waits on forever. A hidden one (a background tab,
  // a minimized window) has none.
  let timer: NodeJS.Timeout | undefined;
  const image = await Promise.race([
    page.contents.capturePage(),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 8000);
    }),
  ]).finally(() => clearTimeout(timer));
  if (!image || image.isEmpty()) {
    throw new Error('The tab isn’t drawn now (it’s a background tab, or its window is minimized or on another workspace): din browser snapshot reads it all the same');
  }
  // In the page's CSS pixels, which click --at takes.
  const shot = width > 0 && image.getSize().width !== width ? image.resize({ width, height, quality: 'best' }) : image;
  const bytes = shot.toPNG();
  let target: string;
  if (typeof file === 'string' && file) {
    if (!path.isAbsolute(file)) throw new Error('Give the screenshot’s path in full');
    target = file;
  } else {
    const dir = path.join(os.tmpdir(), 'din-browser');
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    target = path.join(dir, `tab-${page.id}-${Date.now()}.png`);
  }
  await fsp.writeFile(target, bytes);
  const size = shot.getSize();
  return { path: target, width: size.width, height: size.height };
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

/** Electron's names for the keys whose own names it doesn't take. */
const ELECTRON_KEYS: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

type KeyModifier = 'alt' | 'control' | 'meta' | 'shift';

/**
 * Press a key in the page as the keyboard would, straight to it: down, the
 * character it types if it types one, and up.
 */
function pressKey(page: Page, info: KeyInfo, modifiers: number): void {
  const mods: KeyModifier[] = [];
  if (modifiers & 1) mods.push('alt');
  if (modifiers & 2) mods.push('control');
  if (modifiers & 4) mods.push('meta');
  if (modifiers & 8) mods.push('shift');
  const keyCode = ELECTRON_KEYS[info.key] ?? info.key;
  acted(page);
  sendOwnKey(page.contents, { type: 'keyDown', keyCode, modifiers: mods });
  if (info.text !== undefined && (modifiers & ~8) === 0) sendOwnKey(page.contents, { type: 'char', keyCode: info.text, modifiers: mods });
  sendOwnKey(page.contents, { type: 'keyUp', keyCode, modifiers: mods });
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
  if (!doc.result.objectId) throw new Error('The page isn’t ready: din browser wait, then try again');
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
    if (nth === undefined && n > 1) throw new Error(`${n} things on the page say “${want}”: --nth 1 to ${n} picks one (in page order), or click its ref from din browser snapshot`);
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
async function atPoint(dbg: Electron.Debugger, x: number, y: number): Promise<Target> {
  const { width, height } = await viewport(dbg);
  if (!(x >= 0 && y >= 0 && x < width && y < height)) throw new Error(`That point isn’t on the page, which is ${width}×${height}`);
  await send(dbg, 'DOM.getDocument', { depth: 0 });
  const { backendNodeId } = await send<{ backendNodeId: number }>(dbg, 'DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y) });
  const { objectId } = await resolve(dbg, backendNodeId);
  return { objectId, x, y };
}

async function click(page: Page, ref: unknown, options: unknown): Promise<AgentTabInfo> {
  const o = (options ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  const want = typeof o.text === 'string' && o.text.trim() ? o.text : null;
  const at = typeof o.x === 'number' && typeof o.y === 'number' ? { x: o.x, y: o.y } : null;
  if ([ref !== undefined && ref !== null && ref !== '', want !== null, at !== null].filter(Boolean).length !== 1) {
    throw new Error('Say what to click: a ref from din browser snapshot, --text, or --at');
  }
  const target = at
    ? await atPoint(dbg, at.x, at.y)
    : await locate(dbg, want !== null ? await findByText(dbg, want, typeof o.nth === 'number' ? o.nth : undefined) : ref);
  const f = await facts(dbg, target.objectId);
  if (paysForSomething(f)) guard(page, `Pressing “${f.label || 'this'}” would pay for something: that’s for you to do`);
  acted(page);
  await clickAt(dbg, target.x, target.y, { button: typeof o.button === 'string' ? o.button : undefined, count: o.double === true ? 2 : 1 });
  await settle(page);
  return info(page);
}

async function typeText(page: Page, ref: unknown, value: unknown, options: unknown): Promise<AgentTabInfo> {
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
    if (!value) pressKey(page, NAMED_KEYS.backspace, 0);
  }
  acted(page);
  if (value) {
    // What typing does, in the field's own document: the page hears it as
    // input, as from the keyboard. A field that won't take it (an editor of
    // a site's own) gets the characters one by one.
    const inserted = await send<{ result: { value?: unknown } }>(dbg, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: 'function (text) { return this.ownerDocument.execCommand("insertText", false, text); }',
      arguments: [{ value }],
      returnByValue: true,
    });
    if (inserted.result.value !== true) {
      for (const ch of value) sendOwnKey(page.contents, { type: 'char', keyCode: ch === '\n' ? '\r' : ch });
    }
  }
  if (o.submit === true) {
    if (f.inPaymentForm) {
      guard(page, 'Submitting this form would pay for something: that’s for you to do');
    }
    pressKey(page, NAMED_KEYS.enter, 0);
  }
  await settle(page);
  return info(page);
}

async function selectOption(page: Page, ref: unknown, choices: unknown): Promise<{ tab: AgentTabInfo; selected: string[] }> {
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
  return { tab: info(page), selected: value.selected };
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
async function upload(page: Page, ref: unknown, files: unknown): Promise<{ tab: AgentTabInfo; files: string[] }> {
  const chosen = await checkFiles(files);
  const dbg = await cdp(page);
  let target: { backendNodeId: number; multiple: boolean; session?: string } | null;
  if (ref === undefined || ref === null || ref === '') {
    target = page.chooser;
    if (!target) {
      throw new Error('The page hasn’t asked for a file: give the ref of its file field or Upload button (din browser snapshot), or click that first');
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
      acted(page);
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
    await dbg.sendCommand('DOM.setFileInputFiles', { files: chosen, backendNodeId: target.backendNodeId }, target.session);
  } catch {
    page.chooser = null;
    changed();
    throw new Error('The page’s file field is gone: take a new snapshot');
  }
  page.chooser = null;
  changed();
  await settle(page);
  return { tab: info(page), files: chosen };
}

async function press(page: Page, combo: unknown): Promise<AgentTabInfo> {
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
  pressKey(page, key, modifiers);
  await settle(page);
  return info(page);
}

async function scroll(page: Page, options: unknown): Promise<AgentTabInfo> {
  const o = (options ?? {}) as Record<string, unknown>;
  const dbg = await cdp(page);
  if (o.ref !== undefined && o.ref !== null) {
    const { backendNodeId } = await resolve(dbg, o.ref);
    await send(dbg, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
  } else {
    const { width, height } = await viewport(dbg);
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

async function waitFor(page: Page, options: unknown): Promise<{ tab: AgentTabInfo; found: boolean }> {
  const o = (options ?? {}) as Record<string, unknown>;
  const timeout = Math.min(Math.max(typeof o.seconds === 'number' ? o.seconds : 10, 0.1), 120) * 1000;
  const appear = typeof o.text === 'string' && o.text ? o.text.toLowerCase() : null;
  const gone = typeof o.gone === 'string' && o.gone ? o.gone.toLowerCase() : null;
  const dbg = await cdp(page);
  const deadline = Date.now() + timeout;
  if (!appear && !gone) {
    await waitForLoad(page, timeout);
    await new Promise((r) => setTimeout(r, Math.min(timeout, 1000)));
    return { tab: info(page), found: true };
  }
  while (Date.now() < deadline) {
    if (page.contents.isDestroyed()) break;
    const result = await send<{ result: { value?: unknown } }>(dbg, 'Runtime.evaluate', {
      expression: 'document.body ? document.body.innerText : ""',
      returnByValue: true,
    }).catch(() => ({ result: { value: '' } }));
    const body = typeof result.result.value === 'string' ? result.result.value.toLowerCase() : '';
    if ((!appear || body.includes(appear)) && (!gone || !body.includes(gone))) return { tab: info(page), found: true };
    await new Promise((r) => setTimeout(r, 300));
  }
  return { tab: info(page), found: false };
}

async function navigate(page: Page, how: unknown, url?: unknown): Promise<AgentTabInfo> {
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
// Handing a tab to the user
// ---------------------------------------------------------------------------

function startHandoff(page: Page, reason: string): void {
  if (page.handoff) page.handoff.reason = reason;
  else page.handoff = { reason, at: Date.now(), waiters: [] };
  changed();
}

function endHandoff(page: Page, outcome: 'handed-back' | 'closed' | 'timed-out'): void {
  const handoff = page.handoff;
  if (!handoff) return;
  page.handoff = null;
  for (const waiter of handoff.waiters) waiter(outcome);
  changed();
}

/**
 * Leave something in a tab to the user, saying why (the desktop puts the
 * tab in front of them); with `wait`, until they say they're done.
 */
async function handOff(id: unknown, reason: unknown, wait: unknown): Promise<{ outcome: 'shown' | 'handed-back' | 'closed' | 'timed-out'; tab: AgentTabInfo | null }> {
  const page = pageOf(id);
  const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 300) : 'The Assistant needs you for this';
  startHandoff(page, why);
  if (wait !== true) return { outcome: 'shown', tab: info(page) };
  const outcome = await new Promise<'handed-back' | 'closed' | 'timed-out'>((resolveWait) => {
    const timer = setTimeout(() => resolveWait('timed-out'), HANDOFF_WAIT_MS);
    page.handoff?.waiters.push((o) => {
      clearTimeout(timer);
      resolveWait(o);
    });
  });
  return { outcome, tab: pages.get(page.id) === page ? info(page) : null };
}

/** The user's Done on a tab handed to them, or Stop on one being worked in. */
function userEnded(id: unknown, how: 'done' | 'stop'): void {
  const wcId = typeof id === 'number' ? id : NaN;
  const page = pages.get(wcId);
  if (!page) return;
  if (how === 'stop') page.stoppedUntil = Date.now() + STOPPED_MS;
  endHandoff(page, 'handed-back');
  changed();
  if (how === 'stop' && page.statusTimer === null) page.statusTimer = setTimeout(changed, STOPPED_MS + 50);
}

// ---------------------------------------------------------------------------

export function registerAgentBrowserHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
  /** Whose session a browser tab is in; null for anything that isn't a browser tab. */
  profileOf: (contents: Electron.WebContents) => Profile | null;
  /** A press in a page, which lets it open a window (popups.mts). */
  pressed: (contents: Electron.WebContents) => void;
}): void {
  const { assertShellSender } = options;
  sendToShell = options.sendToShell;
  profileOf = options.profileOf;
  pressed = options.pressed;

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

  handle('list', () => list());
  handle('load', (id) => working(id, (page) => waitForLoad(page, 20_000).then(() => info(page))));
  handle('navigate', (id, how, url) => working(id, (page) => navigate(page, how, url)));
  handle('snapshot', (id, o) => working(id, (page) => snapshot(page, o)));
  handle('text', (id, o) => working(id, (page) => pageText(page, o)));
  handle('screenshot', (id, file) => working(id, (page) => screenshot(page, file)));
  handle('click', (id, ref, o) => working(id, (page) => click(page, ref, o), true));
  handle('type', (id, ref, value, o) => working(id, (page) => typeText(page, ref, value, o), true));
  handle('select', (id, ref, choices) => working(id, (page) => selectOption(page, ref, choices), true));
  handle('upload', (id, ref, files) => working(id, (page) => upload(page, ref, files), true));
  handle('press', (id, combo) => working(id, (page) => press(page, combo), true));
  handle('scroll', (id, o) => working(id, (page) => scroll(page, o), true));
  handle('wait', (id, o) => working(id, (page) => waitFor(page, o)));
  handle('downloads', (id) => pageOf(id).downloads.map((d) => ({ ...d })));
  handle('handOff', (id, reason, wait) => handOff(id, reason, wait));
  handle('done', (id) => userEnded(id, 'done'));
  handle('stop', (id) => userEnded(id, 'stop'));
  handle('setOutOfSight', (ids, hidden) => setOutOfSight(ids, hidden));
}

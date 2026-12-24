import { z } from 'zod';
import { SNAP_ZONES, type SnapSplit, type SnapZone } from '@/lib/monitors';
import type { TileNode } from '@/lib/tiling';
import { USERSCRIPT_INSTALL_APP_ID, WEB_POPUP_APP_ID } from '@/lib/webPopup';
import { PRINT_WINDOW_APP_ID } from '@/lib/printing';
import { FILE_PICKER_APP_ID } from '@/lib/filePickerWindows';
import { PROVIDER_WINDOW_APP_ID } from '@/shared/assistant/providerWindow';
import { SIGNATURE_WINDOW_APP_ID } from '@/shared/fileSignatures';
import { ADD_PRINTER_APP_ID, APP_INFO_APP_ID, CONNECT_APP_APP_ID, FOLDER_APP_WINDOW_ID, OPEN_WITH_APP_ID } from '@/lib/settingsWindows';
import { INSTALL_APPIMAGE_APP_ID } from '@/lib/appImages';
import { FINGERPRINT_SETUP_APP_ID } from '@/lib/lock';
import { COMMAND_CONFIRM_APP_ID } from '@/lib/commandConfirmWindows';
import { PROGRAM_SIGNER_APP_ID } from '@/lib/programSignerWindows';
import { WIFI_ADD_NETWORK_APP_ID, WIFI_SHARE_APP_ID } from '@/lib/wifiWindows';
import { PHONE_WINDOW_APP_ID } from '@/lib/phoneWindow';
import { PUBLISH_PACKAGE_APP_ID } from '@/lib/publishPackageWindows';
import { SAVE_THEME_APP_ID } from '@/lib/themeWindows';
import { ABOUT_WIDGET_APP_ID, PUBLISH_WIDGET_APP_ID, WIDGET_GALLERY_APP_ID } from '@/lib/widgetWindows';

/**
 * The windows Din had open, kept on this device so the next start reopens
 * them: after Restart Din, an update, a crash, logging out or a reboot.
 *
 * Din can be stopped without warning (a crash, or systemd stopping
 * din-shell), so the desktop saves a snapshot a moment after every change
 * (WindowSessionHost) and has it put on the disk at once, rather than left
 * in memory for Chromium to commit when it likes; Restart Din, restarting
 * and turning off also have it save just before (electron/session-save.mts). Each window keeps its app, its
 * launch params, where it was (monitor, workspace, geometry, maximized,
 * tiled, minimized, stacking) and, if its app saved one, a state of its own
 * (a Din app's navigation state, the browser's tabs) that it gets back on restore.
 */

/** The snapshot of the windows open. */
const SESSION_KEY = 'din:session:windows';
/**
 * Counts restores under way, until Din has run a while after one. Still set
 * at the next start, the restore may be what brought Din down: after two in
 * a row, a start leaves the windows closed and offers to reopen them instead.
 */
const RESTORING_KEY = 'din:session:restoring';

/** The most an app's saved state can take, as JSON. */
export const MAX_WINDOW_STATE_BYTES = 512 * 1024;

/**
 * Apps whose windows don't come back: they're tied to something that died
 * with Din (a page's DevTools or pop-up, an unrecognized native window) or
 * are one-off tools.
 */
const NOT_RESTORED = new Set(['devtools', WEB_POPUP_APP_ID, 'installer', 'customize', 'native-window', 'screenshot', PROVIDER_WINDOW_APP_ID, PRINT_WINDOW_APP_ID, FILE_PICKER_APP_ID, SIGNATURE_WINDOW_APP_ID, ADD_PRINTER_APP_ID, CONNECT_APP_APP_ID, USERSCRIPT_INSTALL_APP_ID, FOLDER_APP_WINDOW_ID, INSTALL_APPIMAGE_APP_ID, APP_INFO_APP_ID, OPEN_WITH_APP_ID, FINGERPRINT_SETUP_APP_ID, PROGRAM_SIGNER_APP_ID, COMMAND_CONFIRM_APP_ID, WIFI_ADD_NETWORK_APP_ID, WIFI_SHARE_APP_ID, PHONE_WINDOW_APP_ID, PUBLISH_PACKAGE_APP_ID, WIDGET_GALLERY_APP_ID, ABOUT_WIDGET_APP_ID, PUBLISH_WIDGET_APP_ID, SAVE_THEME_APP_ID]);

/**
 * Launch params that only mean something to the run that set them: a native
 * window's X id and size, a tab parked for a window to adopt, the browser's
 * tabs (its saved state carries those), and a shortcut, which would run again.
 */
const LIVE_PARAMS = ['xid', 'width', 'height', 'adoptTab', 'restoreSession', 'shortcut', 'actionAt'];

const rectSchema = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

const tileSchema: z.ZodType<TileNode> = z.lazy(() =>
  z.union([
    z.object({ leaf: z.string() }),
    z.object({ split: z.enum(['h', 'v']), ratio: z.number(), a: tileSchema, b: tileSchema }),
  ]),
);

const savedWindowSchema = z.object({
  /** The window's id in the run that saved it, for the tiling trees. */
  id: z.string(),
  appId: z.string(),
  params: z.record(z.string(), z.unknown()),
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
  z: z.number(),
  minimized: z.boolean(),
  maximized: z.boolean(),
  snapped: z.enum(SNAP_ZONES).nullable(),
  /** Older sessions have none: even borders. */
  split: z.object({ x: z.number(), left: z.number(), right: z.number() }).nullable().optional(),
  monitor: z.string().nullable(),
  restore: rectSchema.nullable(),
  frameless: z.boolean(),
  floating: z.boolean(),
  /** Older sessions have none of these three: off. */
  pseudo: z.boolean().optional(),
  zoomed: z.boolean().optional(),
  pinned: z.boolean().optional(),
  workspace: z.number().int().min(1),
  /**
   * It's in the scratchpad. Saved as this rather than as the scratchpad's
   * workspace number (0, useWindows' SCRATCHPAD), which older builds would
   * refuse the whole session for: they drop this and put it on `workspace`.
   */
  scratchpad: z.boolean().optional(),
  /** A native Linux app's window: its app is started again, not opened. */
  native: z.boolean(),
  /** What the window's app saved of itself, if anything. */
  state: z.unknown().optional(),
});

/** useWindows' SCRATCHPAD, which can't be imported here: useWindows imports this. */
const SCRATCHPAD = 0;

/** A saved window, as read back: a scratchpad window on the scratchpad's workspace. */
export type SavedWindow = Omit<z.infer<typeof savedWindowSchema>, 'scratchpad'>;

const sessionSchema = z.object({
  windows: z.array(savedWindowSchema),
  trees: z.record(z.string(), tileSchema),
  active: z.record(z.string(), z.number().int().min(1)),
});

export type SavedSession = z.infer<typeof sessionSchema>;

/** The window manager's state, as much of it as a snapshot needs. */
export interface LiveSession {
  windows: {
    id: string;
    appId: string;
    params?: Record<string, unknown>;
    x: number;
    y: number;
    width: number;
    height: number;
    z: number;
    minimized: boolean;
    closing: boolean;
    maximized: boolean;
    snapped: SnapZone | null;
    split: SnapSplit | null;
    monitor: string | null;
    restore: { x: number; y: number; width: number; height: number } | null;
    frameless: boolean;
    floating: boolean;
    pseudo: boolean;
    zoomed: boolean;
    pinned: boolean;
    /** The floating geometry of a tile being dragged, which is what's saved. */
    lifted: { x: number; y: number; width: number; height: number } | null;
    workspace: number;
    /** The window it's a child window of, if it is one: those don't come back. */
    parent?: string;
    /** One of the Assistant's, out of sight: those don't either. */
    assistant?: boolean;
  }[];
  trees: Record<string, TileNode>;
  active: Record<string, number>;
}

// ---- what apps save of themselves ----

/** Each open window's saved state, by window id. */
const windowStates = new Map<string, unknown>();
/** Windows this run opened from the saved session. */
const restoredWindows = new Set<string>();
const stateListeners = new Set<() => void>();

/**
 * Keep a window's own state for the next start (a Din app's navigation state, the
 * browser's tabs). JSON only, up to MAX_WINDOW_STATE_BYTES; null forgets it.
 * Returns false when it's too big or can't be stored as JSON.
 */
export function saveWindowState(windowId: string, value: unknown): boolean {
  if (value === null || value === undefined) {
    windowStates.delete(windowId);
  } else {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      return false;
    }
    if (json === undefined || json.length > MAX_WINDOW_STATE_BYTES) return false;
    windowStates.set(windowId, JSON.parse(json));
  }
  for (const listener of stateListeners) listener();
  return true;
}

/** The state a window saved (or was restored with), or null. */
export function windowStateOf(windowId: string): unknown {
  return windowStates.get(windowId) ?? null;
}

/** Whether a window was reopened from the saved session. */
export function wasRestored(windowId: string): boolean {
  return restoredWindows.has(windowId);
}

/** Hear of windows saving their state (to save the session again). */
export function subscribeWindowStates(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => stateListeners.delete(listener);
}

/** A window was reopened from the saved session, with this state. */
export function markRestored(windowId: string, state: unknown): void {
  restoredWindows.add(windowId);
  if (state !== undefined && state !== null) windowStates.set(windowId, state);
}

// ---- native apps, started again ----

/** Where native apps' windows go as they map again, by app, oldest first. */
const nativePlacements = new Map<string, { window: SavedWindow; until: number }[]>();
/** How long a restarted native app has to map its windows. */
const NATIVE_PLACEMENT_MS = 60_000;

/** Have the next windows `appId` maps go where these were. */
export function expectNativeWindows(appId: string, windows: SavedWindow[]): void {
  const until = Date.now() + NATIVE_PLACEMENT_MS;
  nativePlacements.set(appId, windows.map((window) => ({ window, until })));
}

/** Where a native app's new window goes, if it's one coming back. */
export function takeNativePlacement(appId: string): SavedWindow | null {
  const list = nativePlacements.get(appId);
  if (!list) return null;
  const now = Date.now();
  let next = list.shift();
  while (next && next.until < now) next = list.shift();
  if (list.length === 0) nativePlacements.delete(appId);
  return next?.window ?? null;
}

// ---- the snapshot ----

/** Launch params worth keeping: JSON, without the ones only this run understands. */
function lasting(params: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params ?? {})) {
    if (LIVE_PARAMS.includes(key) || value === undefined) continue;
    try {
      if (JSON.stringify(value) === undefined) continue;
    } catch {
      continue;
    }
    out[key] = value;
  }
  return JSON.parse(JSON.stringify(out)) as Record<string, unknown>;
}

/**
 * The snapshot of a session. `isNative` tells native apps' windows, and
 * `keep` the windows worth saving at all (private browser windows aren't).
 */
export function snapshotSession(
  live: LiveSession,
  isNative: (appId: string) => boolean,
  keep: (w: LiveSession['windows'][number]) => boolean = () => true,
): SavedSession {
  const windows = live.windows
    // A child window (an app's settings, a form) goes with what opened it.
    // Nor one of the Assistant's, out of sight.
    .filter((w) => !w.closing && !w.assistant && w.parent === undefined && !NOT_RESTORED.has(w.appId) && keep(w))
    // A native window of an app Din couldn't name can't be started again.
    .filter((w) => typeof w.params?.xid !== 'number' || isNative(w.appId))
    .sort((a, b) => a.z - b.z)
    .map((w, i): SavedWindow => {
      const state = windowStates.get(w.id);
      return {
        id: w.id,
        appId: w.appId,
        params: lasting(w.params),
        x: w.lifted?.x ?? w.x,
        y: w.lifted?.y ?? w.y,
        width: w.lifted?.width ?? w.width,
        height: w.lifted?.height ?? w.height,
        z: i + 1,
        minimized: w.minimized,
        maximized: w.maximized,
        snapped: w.snapped,
        split: w.split,
        monitor: w.monitor,
        restore: w.restore,
        frameless: w.frameless,
        floating: w.floating,
        workspace: w.workspace === SCRATCHPAD ? 1 : w.workspace,
        ...(w.workspace === SCRATCHPAD ? { scratchpad: true } : {}),
        ...(w.pseudo ? { pseudo: true } : {}),
        ...(w.zoomed ? { zoomed: true } : {}),
        ...(w.pinned ? { pinned: true } : {}),
        native: typeof w.params?.xid === 'number',
        ...(state !== undefined ? { state } : {}),
      };
    });
  // Forget what closed windows saved.
  const ids = new Set(live.windows.map((w) => w.id));
  for (const id of windowStates.keys()) if (!ids.has(id)) windowStates.delete(id);
  return { windows, trees: live.trees, active: live.active };
}

/** The saved session, or null when there's none (or it's unreadable). */
export function readSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = sessionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const windows = parsed.data.windows.map(({ scratchpad, ...w }) => (scratchpad ? { ...w, workspace: SCRATCHPAD } : w));
    return { ...parsed.data, windows };
  } catch {
    return null;
  }
}

let lastWritten: string | null = null;

/** Save the session (skipped when nothing changed). True if it was written. */
export function writeSession(session: SavedSession): boolean {
  const json = JSON.stringify(session);
  if (json === lastWritten) return false;
  try {
    localStorage.setItem(SESSION_KEY, json);
    lastWritten = json;
    return true;
  } catch (error) {
    console.warn('Failed to save the open windows:', error);
    return false;
  }
}

/** Forget the saved session (`din windows forget`, or the setting turned off). */
export function clearSession(): void {
  lastWritten = null;
  localStorage.removeItem(SESSION_KEY);
}

let started = false;

/** True the first time it's asked in a page load: the session restores once. */
export function claimSessionStart(): boolean {
  if (started) return false;
  started = true;
  return true;
}

// ---- a restore left for the user to ask for ----

/** The session this start didn't reopen (the last restore never finished). */
let skipped: SavedSession | null = null;
let reopener: ((session: SavedSession) => void) | null = null;

/** Hold a session the user may still ask to reopen. */
export function holdSkippedSession(session: SavedSession | null): void {
  skipped = session;
}

/** Whether there's a skipped session to reopen. */
export function hasSkippedSession(): boolean {
  return skipped !== null;
}

/** The desktop's way of reopening a session (WindowSessionHost). */
export function setSessionReopener(fn: ((session: SavedSession) => void) | null): void {
  reopener = fn;
}

/**
 * Reopen the windows this start left closed (`din windows reopen`, the
 * notification's button). False when there are none, or no desktop.
 */
export function reopenSkippedSession(): boolean {
  if (!skipped || !reopener) return false;
  const session = skipped;
  skipped = null;
  reopener(session);
  return true;
}

/** Restores in a row that never finished. */
const interruptedRestores = () => Number(localStorage.getItem(RESTORING_KEY)) || 0;

/**
 * Whether the last restores never finished (see RESTORING_KEY): two in a
 * row, so one restart soon after starting doesn't count as a crash.
 */
export function restoreInterrupted(): boolean {
  return interruptedRestores() >= 2;
}

/** Mark a restore begun (true) or come through (false). */
export function setRestoring(on: boolean): void {
  try {
    if (on) localStorage.setItem(RESTORING_KEY, String(interruptedRestores() + 1));
    else localStorage.removeItem(RESTORING_KEY);
  } catch {
    // Best-effort: without it, a crashing restore just isn't caught.
  }
}

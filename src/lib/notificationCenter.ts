import { useSyncExternalStore } from 'react';
import type { LucideIcon } from 'lucide-react';
import { getApp } from '@/lib/apps';

/**
 * Din's notification center: the one list every notification goes through,
 * whatever sent it - Din's own apps (`new Notification()` in the shell, see
 * webNotification.ts), Linux apps (org.freedesktop.Notifications, see
 * electron/notifications.mts), web pages in browser tabs and installed web
 * apps, and installed nsites (window.napp, see electron/napp.mts).
 *
 * A notification pops up in the corner (NotificationPopups) and stays in the
 * notification center (NotificationsIndicator) until it's dismissed or acted on. The
 * list lasts for the session.
 */

/** Why a notification went away, in org.freedesktop.Notifications' terms. */
export type NotificationCloseReason = 'expired' | 'dismissed' | 'closed';

export type NotificationUrgency = 'low' | 'normal' | 'critical';

export interface NotificationAction {
  id: string;
  label: string;
}

export interface NotificationReply {
  placeholder: string;
  /** Send the answer; the notification goes once it resolves, and shows the error if it rejects. */
  send: (text: string) => Promise<void>;
}

/** Who sent a notification. */
export interface NotificationSource {
  /** An app Din knows (built-in, web app, or Linux app): its name and icon. */
  appId?: string | null;
  /**
   * The app it came through when that isn't who sent it (the Web Browser, for
   * a site in a tab): muting that app mutes it too.
   */
  viaAppId?: string;
  /** Shown when there's no app, or the app has no name of its own. */
  name: string;
  /** Image URL / data URL, or a Lucide icon. */
  icon?: LucideIcon | string | null;
  /**
   * The site whose notifications permission lets it notify (`https://…`,
   * `nsite://…`), so the user can turn it off from here.
   */
  origin?: string;
}

export interface DesktopNotification {
  id: string;
  source: NotificationSource;
  title: string;
  body: string;
  /** A picture beside the text (an avatar, a contact photo, an app's icon). */
  image?: string | null;
  /** Whether the picture is a person, drawn round. */
  imageRound?: boolean;
  /** A small icon on the picture's corner. */
  badge?: LucideIcon;
  actions: NotificationAction[];
  /** A text field to answer in, right in the notification (a text message's). */
  reply?: NotificationReply;
  /** A progress bar, from 0 to 1, or null for one that's busy without a measure (a file arriving). */
  progress?: number | null;
  urgency: NotificationUrgency;
  /** How long the popup stays, in ms; 0 keeps it until dismissed. */
  timeout: number;
  /** Keep it in the notification center once the popup goes. */
  history: boolean;
  /** Acting on it doesn't remove it (org.freedesktop.Notifications' `resident`). */
  resident: boolean;
  /** Notifications with the same key replace each other (a web page's `tag`). */
  replaceKey?: string;
  /** Only the user, clicking it on screen, can act on it: the din command can't (approving sudo). */
  onScreenOnly?: boolean;
  /**
   * A running task (a Din app's or an installed nsite's ongoing notification): it's listed under
   * Running, can't be dismissed or cleared, and ends with its `stopAction`
   * or when its sender closes it.
   */
  ongoing?: boolean;
  /** The action that stops a running task. */
  stopAction?: string;
  createdAt: number;
  read: boolean;
  /** Clicked (`'default'`) or one of its actions picked. */
  onActivate?: (action: string) => void;
  onClose?: (reason: NotificationCloseReason) => void;
}

export type NotifyInput = Partial<Omit<DesktopNotification, 'source' | 'title' | 'createdAt' | 'read'>> &
  Pick<DesktopNotification, 'source' | 'title'>;

/** How long a popup stays by default. */
export const DEFAULT_POPUP_MS = 6000;
/** Most popups on screen at once; older ones drop off. */
const MAX_POPUPS = 3;
/** The list keeps this many; the oldest go first. */
const MAX_HISTORY = 100;
const DND_KEY = 'din.notifications.dnd';
const OFF_KEY = 'din.notifications.off';
const HEARD_KEY = 'din.notifications.apps';
const MUTED_KEY = 'din.notifications.muted';
/** The longest a timer can be set for. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * Built-in apps that notify (the desktop's hosts notify for Mail, Messages,
 * Files and the System Monitor), listed in Settings → Notifications before
 * they've said anything; any other app is listed once it has.
 */
const BUILT_IN_NOTIFIERS = ['mail', 'messages', 'assistant', 'terminal', 'file-browser', 'system-monitor'];

interface State {
  notifications: DesktopNotification[];
  /** Ids currently popped up, newest first. */
  popups: string[];
  doNotDisturb: boolean;
  /** Apps whose notifications are turned off, by app id (App Info's Notifications). */
  appsOff: readonly string[];
  /**
   * Apps that notify, by app id, for Settings → Notifications to switch:
   * the built-in ones that do, and any other that has sent one.
   */
  appsHeard: readonly string[];
  /**
   * Apps muted for a while, by app id, and when each is heard again (Unix
   * ms, Infinity for never). Ask `appMutedUntil`, which knows the time.
   */
  appsMuted: Readonly<Record<string, number>>;
}

function loadDoNotDisturb(): boolean {
  try {
    return localStorage.getItem(DND_KEY) === '1';
  } catch {
    return false;
  }
}

function loadIds(key: string): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveIds(key: string, ids: readonly string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // Best-effort: it still applies for this session.
  }
}

/** The muted apps; JSON has no Infinity, so an app muted for good is kept as null. */
function loadMuted(): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(MUTED_KEY) ?? '{}');
    if (typeof saved !== 'object' || saved === null) return {};
    return Object.fromEntries(
      Object.entries(saved)
        .map(([id, until]: [string, unknown]) => [id, until === null ? Infinity : until] as const)
        .filter((entry): entry is readonly [string, number] => typeof entry[1] === 'number' && entry[1] > Date.now()),
    );
  } catch {
    return {};
  }
}

const initialAppsOff = loadIds(OFF_KEY);
let state: State = {
  notifications: [],
  popups: [],
  doNotDisturb: loadDoNotDisturb(),
  appsOff: initialAppsOff,
  appsHeard: [...new Set([...BUILT_IN_NOTIFIERS, ...loadIds(HEARD_KEY), ...initialAppsOff])],
  appsMuted: loadMuted(),
};
const listeners = new Set<() => void>();
let nextId = 1;
let unmuteTimer: ReturnType<typeof setTimeout> | undefined;
scheduleUnmute();

function setState(next: State): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Show a notification; returns its id. An existing id or `replaceKey` is replaced. */
export function notify(input: NotifyInput): string {
  const id = input.id ?? `n${nextId++}`;
  // An app whose notifications are off is never heard from, critical or not,
  // except what only the user can answer on screen (approving sudo).
  const appId = input.source.appId;
  if (appId && !state.appsHeard.includes(appId)) {
    const appsHeard = [...state.appsHeard, appId];
    saveIds(HEARD_KEY, appsHeard.filter((id) => !BUILT_IN_NOTIFIERS.includes(id)));
    setState({ ...state, appsHeard });
  }
  if (appId && state.appsOff.includes(appId) && !input.onScreenOnly) {
    input.onClose?.('closed');
    return id;
  }
  const notification: DesktopNotification = {
    urgency: 'normal',
    timeout: input.urgency === 'critical' ? 0 : DEFAULT_POPUP_MS,
    history: true,
    resident: false,
    ...input,
    // Callers (toast()) pass these through as undefined when unset.
    body: input.body ?? '',
    actions: input.actions ?? [],
    id,
    createdAt: Date.now(),
    read: false,
  };
  const replaced = state.notifications.filter(
    (n) => n.id === id || (input.replaceKey !== undefined && n.replaceKey === input.replaceKey),
  );
  const gone = new Set(replaced.map((n) => n.id));
  const popUp = !(state.doNotDisturb || isMuted(notification)) || notification.urgency === 'critical';
  setState({
    ...state,
    notifications: [notification, ...state.notifications.filter((n) => !gone.has(n.id))].slice(0, MAX_HISTORY),
    popups: popUp
      ? [id, ...state.popups.filter((p) => !gone.has(p))].slice(0, MAX_POPUPS)
      : state.popups.filter((p) => !gone.has(p)),
  });
  // A replaced web notification is gone for good; one replaced in place
  // (same id: org.freedesktop.Notifications' replaces_id) lives on.
  for (const old of replaced) if (old.id !== id) old.onClose?.('closed');
  // Popups pushed off the stack, with no list to land in, are done.
  for (const n of state.notifications) {
    if (!n.history && !state.popups.includes(n.id)) remove(n.id, 'expired');
  }
  return id;
}

function remove(id: string, reason: NotificationCloseReason): void {
  const notification = state.notifications.find((n) => n.id === id);
  if (!notification) return;
  setState({
    ...state,
    notifications: state.notifications.filter((n) => n.id !== id),
    popups: state.popups.filter((p) => p !== id),
  });
  notification.onClose?.(reason);
}

/**
 * Change what the notification with this `replaceKey` says, if it's still
 * there, in place: it doesn't pop up again or restart its popup's clock.
 */
export function updateNotificationByKey(
  replaceKey: string,
  patch: Partial<Pick<DesktopNotification, 'title' | 'body' | 'reply' | 'progress' | 'actions' | 'onActivate'>>,
): void {
  if (!state.notifications.some((n) => n.replaceKey === replaceKey)) return;
  setState({ ...state, notifications: state.notifications.map((n) => (n.replaceKey === replaceKey ? { ...n, ...patch } : n)) });
}

/**
 * Change the notification with this id in place, if it's still there: it
 * doesn't pop up again or restart its popup's clock. Returns whether it was.
 */
export function updateNotification(
  id: string,
  patch: Partial<Pick<DesktopNotification, 'title' | 'body' | 'image' | 'progress' | 'actions' | 'ongoing' | 'stopAction' | 'resident' | 'onActivate' | 'onClose'>>,
): boolean {
  if (!state.notifications.some((n) => n.id === id)) return false;
  setState({ ...state, notifications: state.notifications.map((n) => (n.id === id ? { ...n, ...patch } : n)) });
  return true;
}

/** The user stopped a running task: its stop action, as if clicked. */
export function stopNotificationTask(id: string): void {
  const notification = state.notifications.find((n) => n.id === id);
  if (notification?.ongoing && notification.stopAction) activateNotification(id, notification.stopAction);
}

/** Remove a notification: the user dismissed it, or its sender closed it. */
export function closeNotification(id: string, reason: NotificationCloseReason = 'dismissed'): void {
  remove(id, reason);
}

/** The popup timed out: it stays in the list, unless it's not kept there. */
export function expirePopup(id: string): void {
  const notification = state.notifications.find((n) => n.id === id);
  if (!notification) return;
  if (!notification.history) {
    remove(id, 'expired');
    return;
  }
  setState({ ...state, popups: state.popups.filter((p) => p !== id) });
}

/** The user clicked a notification (`'default'`) or one of its actions. */
export function activateNotification(id: string, action = 'default'): void {
  const notification = state.notifications.find((n) => n.id === id);
  if (!notification) return;
  notification.onActivate?.(action);
  if (notification.resident) {
    setState({ ...state, popups: state.popups.filter((p) => p !== id) });
  } else {
    remove(id, 'dismissed');
  }
}

/** Take down every notification from a site (it may no longer notify). */
export function closeNotificationsFrom(origin: string): void {
  for (const n of [...state.notifications]) if (n.source.origin === origin) remove(n.id, 'closed');
}

/**
 * Take down the notification with this `replaceKey`, if it's still there:
 * its sender saw to what it was about (a web page's `Notification.close()`).
 */
export function closeNotificationByKey(replaceKey: string): void {
  for (const n of [...state.notifications]) if (n.replaceKey === replaceKey) remove(n.id, 'closed');
}

/** Dismiss everything in the list but running tasks, which only Stop ends. */
export function clearNotifications(): void {
  for (const n of [...state.notifications]) if (!n.ongoing) remove(n.id, 'dismissed');
}

export function markNotificationsRead(): void {
  if (!state.notifications.some((n) => !n.read)) return;
  setState({ ...state, notifications: state.notifications.map((n) => (n.read ? n : { ...n, read: true })) });
}

/** Do Not Disturb: notifications still reach the list, but only critical ones pop up. */
export function setDoNotDisturb(on: boolean): void {
  try {
    localStorage.setItem(DND_KEY, on ? '1' : '0');
  } catch {
    // Best-effort: it still applies for this session.
  }
  setState({ ...state, doNotDisturb: on, popups: on ? state.popups.filter((id) => isCritical(id)) : state.popups });
}

/**
 * Turn an app's notifications off, or back on: while off, nothing it sends
 * reaches the list or pops up (websites and nsites are blocked by their
 * notifications permission instead). Stays on this computer, as Do Not
 * Disturb does. Turning them off clears what it already sent.
 */
export function setAppNotificationsOff(appId: string, off: boolean): void {
  if (state.appsOff.includes(appId) === off) return;
  const appsOff = off ? [...state.appsOff, appId] : state.appsOff.filter((id) => id !== appId);
  saveIds(OFF_KEY, appsOff);
  const appsHeard = state.appsHeard.includes(appId) ? state.appsHeard : [...state.appsHeard, appId];
  if (appsHeard !== state.appsHeard) saveIds(HEARD_KEY, appsHeard.filter((id) => !BUILT_IN_NOTIFIERS.includes(id)));
  const gone = off ? state.notifications.filter((n) => n.source.appId === appId && !n.onScreenOnly) : [];
  const ids = new Set(gone.map((n) => n.id));
  setState({
    ...state,
    appsOff,
    appsHeard,
    notifications: state.notifications.filter((n) => !ids.has(n.id)),
    popups: state.popups.filter((p) => !ids.has(p)),
  });
  for (const n of gone) n.onClose?.('dismissed');
}

/** Whether an app's notifications are turned off. */
export function appNotificationsOff(appId: string): boolean {
  return state.appsOff.includes(appId);
}

/** The Dock tile an app goes under, which is what's muted. */
function tileOf(appId: string): string {
  return getApp(appId)?.dockAs ?? appId;
}

/**
 * Mute an app until a time (Unix ms, Infinity for always), or unmute it with
 * null: like Do Not Disturb for that app alone, what it sends still reaches
 * the list and its Dock badge, but only urgent ones pop up. Stays on this
 * computer.
 */
export function muteApp(appId: string, until: number | null): void {
  const tile = tileOf(appId);
  const appsMuted = { ...state.appsMuted };
  if (until === null) delete appsMuted[tile];
  else appsMuted[tile] = until;
  setMuted(appsMuted);
}

function setMuted(appsMuted: Record<string, number>): void {
  try {
    localStorage.setItem(MUTED_KEY, JSON.stringify(appsMuted));
  } catch {
    // Best-effort: it still applies for this session.
  }
  // Set first: isMuted reads it.
  state = { ...state, appsMuted };
  const quiet = new Set(state.notifications.filter((n) => n.urgency !== 'critical' && isMuted(n)).map((n) => n.id));
  setState({ ...state, popups: state.popups.filter((id) => !quiet.has(id)) });
  scheduleUnmute();
}

/** Drop each mute as it ends, so what shows it catches up. */
function scheduleUnmute(): void {
  clearTimeout(unmuteTimer);
  const next = Math.min(...Object.values(state.appsMuted));
  if (next === Infinity) return;
  unmuteTimer = setTimeout(() => {
    setMuted(Object.fromEntries(Object.entries(state.appsMuted).filter(([, until]) => until > Date.now())));
  }, Math.min(Math.max(next - Date.now(), 0), MAX_TIMER_MS));
}

/** When a muted app is heard again (Unix ms, Infinity for never), or null if it isn't muted. */
export function appMutedUntil(appId: string): number | null {
  const until = state.appsMuted[tileOf(appId)];
  return until !== undefined && until > Date.now() ? until : null;
}

/** Whether a notification is from, or came through, a muted app. */
export function isMuted({ source }: Pick<DesktopNotification, 'source'>): boolean {
  const appId = source.appId ?? source.viaAppId;
  return !!appId && appMutedUntil(appId) !== null;
}

function isCritical(id: string): boolean {
  return state.notifications.find((n) => n.id === id)?.urgency === 'critical';
}

function getState(): State {
  return state;
}

/** The notification center's state now (the `din` command's). */
export function getNotificationState(): Readonly<State> {
  return state;
}

/** Hear every change to the notification center, outside React. */
export function subscribeNotifications(listener: () => void): () => void {
  return subscribe(listener);
}

/** The notification center's state, re-rendering on every change. */
export function useNotificationCenter(): State {
  return useSyncExternalStore(subscribe, getState);
}

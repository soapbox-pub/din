/**
 * `window.din`: the platform Din gives its apps.
 *
 * A built-in app runs at `din://<id>/` in a webview of its own, in its own
 * process, and reaches the rest of the computer only through this object.
 * Every call travels over a MessagePort to the Din desktop (`app://din`),
 * which owns the windows and decides what each app may do; apps never talk
 * to Electron. See docs/din/README.md for the overview and docs/din/*.md
 * for each area.
 *
 * Conventions:
 * - Reads of state (`din.window.snapped`, `din.theme.current`) are synchronous:
 *   the desktop pushes changes and the SDK keeps a copy. Each has an
 *   `onChange` that returns an unsubscribe function.
 * - Requests that the desktop answers return promises. Fire-and-forget
 *   setters (`setChrome`) return nothing and apply in order.
 * - Anything that needs a permission rejects with an error named
 *   `DinPermissionError` when the app's manifest didn't ask for it
 *   (docs/din/permissions.md).
 *
 * The implementation is src/sdk/index.ts (`connect()`), and the React
 * pieces are src/sdk/react.tsx.
 */

import type { FsBridge } from '@/lib/fs';
import type { PtyBridge } from '@/lib/pty';
import type { AssistantBridge } from '@/lib/assistant';
import type { InddBridge } from '@/lib/indd';
import type { MailBridge } from '@/lib/mail';
import type { VolumesBridge } from '@/lib/volumes';
import type { DriveSetupBridge } from '@/lib/drive';
import type { PasswordsBridge } from '@/lib/passwords';
import type { GpgBridge } from '@/shared/fileSignatures';
import type { PhoneAppBridge } from '@/lib/phone';
import type { VmsBridge } from '@/lib/vms';
import type { GamesBridge } from '@/lib/games';
import type { FlasherBridge } from '@/lib/flasher';
import type { TrezorBridge } from '@/lib/trezor';
import type { TorrentsBridge } from '@/lib/torrents';
import type { ServersBridge } from '@/lib/servers';
import type { CaptureBridge } from '@/lib/capture';
import type { AppFeaturesBridge } from '@/lib/features';
import type { FlatpakProgress, InstalledFlatpak, LinuxAppsStatus, LinuxFormat } from '@/lib/nostrFlatpaks';

export type Unsubscribe = () => void;

export interface Point {
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Rect extends Point, Size {}

// ---------------------------------------------------------------------------
// The whole object
// ---------------------------------------------------------------------------

export interface Din {
  /** Which version of this API the desktop speaks. */
  readonly version: 1;
  /**
   * Resolves once the desktop has said hello: until then the launch, window
   * state, theme and permissions read as empty, and calls queue.
   */
  readonly ready: Promise<void>;
  app: DinApp;
  window: DinWindow;
  menus: DinMenus;
  files: DinFiles;
  drag: DinDrag;
  clipboard: DinClipboard;
  theme: DinTheme;
  desktop: DinDesktop;
  assistant: DinAssistant;
  /** The App Store's installing and trying on (permission `store`). */
  store: DinStore;
  /** Being a keyboard: the field being typed in, and editing it (permission `input-method`). */
  inputMethod: DinInputMethod;
  /** Privileged system bridges, present only when the manifest asks for them. */
  system: DinSystem;
  /**
   * `fetch`, for the hosts the manifest's `din.fetch` names, without CORS:
   * the response's body and headers are the app's to read whatever the
   * server sends. https only, anonymous (no cookies are sent or kept), never
   * the local network, at most 8 requests in flight. Anything else, or an
   * app whose manifest names no hosts, rejects (`TypeError`, or
   * `DinPermissionError` without the grant).
   */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

/** One of `navigator.getInstalledRelatedApps()`'s answers (Getting Installed Related Apps). */
export interface RelatedApplication {
  platform: string;
  url?: string;
  id?: string;
}

/** What `navigator.userAgentData.getHighEntropyValues` can answer (User-Agent Client Hints). */
export interface UADataValues {
  brands?: { brand: string; version: string }[];
  mobile?: boolean;
  platform?: string;
  architecture?: string;
  bitness?: string;
  formFactors?: string[];
  fullVersionList?: { brand: string; version: string }[];
  model?: string;
  platformVersion?: string;
  wow64?: boolean;
}

declare global {
  /** User-Agent Client Hints' `navigator.userAgentData`, which TypeScript's DOM types don't have yet. */
  interface NavigatorUAData {
    readonly brands: { brand: string; version: string }[];
    /**
     * On a phone: there the app is the whole screen and the phone does what
     * a window manager would (Din Phone), so there's no window to move,
     * resize or maximize and the app lays itself out for a finger. The
     * runtime makes it true when the host says it's a phone.
     */
    readonly mobile: boolean;
    readonly platform: string;
    getHighEntropyValues(hints: string[]): Promise<UADataValues>;
    toJSON(): UADataValues;
  }
  interface Navigator {
    /** The manifest's `related_applications` that are installed and can be opened now. */
    getInstalledRelatedApps(): Promise<RelatedApplication[]>;
    /** Chromium's; absent in other engines. */
    readonly userAgentData?: NavigatorUAData;
  }
  interface Window {
    /** Defined by Din, before any of the page's scripts run, in every app it hosts (din:// apps, later nsites). */
    din?: Din;
    /**
     * From the web's Additional Windowing Controls draft, on the app's own
     * window: as the title bar's buttons. `restore` brings a minimized
     * window back, and un-maximizes or un-tiles one that isn't.
     */
    minimize(): Promise<void>;
    maximize(): Promise<void>;
    restore(): Promise<void>;
  }
  /** Where the work area starts, beside `availWidth` and `availHeight` (every engine has them; TypeScript's DOM types don't). */
  interface Screen {
    readonly availLeft: number;
    readonly availTop: number;
  }
}

// ---------------------------------------------------------------------------
// din.app: identity, launching, lifecycle
// ---------------------------------------------------------------------------

/**
 * A window's launches come to the web's `launchQueue` consumer (Launch
 * Handling): its own first, then each time a running single-instance app is
 * launched again or a Dock shortcut is chosen (the window already focused).
 * The launch parameters are the `targetURL`'s query (a string as itself,
 * anything else as JSON; `src/shared/launch.ts` reads them), on the URL of
 * the manifest shortcut that launched it, if one did. To launch an app,
 * `window.open` its URL: `din://<id>/` with the parameters in the query
 * (`appLink(id, params)` in `src/shared/launch.ts` writes it), or this
 * app's own for a new window of it (`appLink(null, params)`). What the
 * window saved for Din to reopen it with is its Navigation API state
 * (`navigation.updateCurrentEntry({ state })`): when Din reopens it after
 * restarting, or after the app crashed, `navigation.currentEntry.getState()`
 * has it back by the time `din.ready` resolves. JSON, up to 512 KB (more is
 * dropped, with a warning).
 *
 * The app's windows talk to each other on a BroadcastChannel, which
 * reaches the app's windows and nothing else (each app is an origin of its
 * own), and share state in a SharedWorker, which lives while one of them
 * does. Which others are open, they say there when asked.
 *
 * Whether another app can be opened now is the web's
 * `navigator.getInstalledRelatedApps()`, for the apps the manifest lists in
 * `related_applications` as `{ "platform": "webapp", "url":
 * "din://<id>/manifest.webmanifest" }`: those installed (and, the
 * Assistant, set up and switched on).
 */
export interface DinApp {
  /**
   * The app that launched the launch `launchQueue`'s consumer is hearing,
   * with `window.open` or `din.app.launch`, by id, as the desktop saw it
   * (an app can't say it's another); null when it was the user or the
   * desktop.
   */
  readonly opener: string | null;
  /**
   * The app has drawn its first useful frame: the desktop drops the window's
   * splash. Called automatically on `load` if the app never calls it.
   */
  ready(): void;
  /**
   * Launch an app, as `window.open` does for its URL, handing the new
   * window files the app holds (they come to its `launchQueue`). Rejects
   * with a TypeError for a URL that isn't an app's. With `popup`, a new
   * window of this app is a child window of this one, as `window.open(url,
   * '_blank', 'popup')` opens it.
   */
  launch(url: string | URL, files: FileSystemHandle[], options?: { popup?: boolean }): Promise<void>;
  /**
   * Open files in whichever app the desktop has for them (Files' default),
   * or in `app`, one of `openWithApps`' (an installed Linux or Windows
   * app). A Windows program (.exe) runs, through Wine. For an app with
   * `fs`, a kind of file Din has no app of its own for opens in the
   * installed app for its type, when there is one. Running a program, or
   * opening in an installed app, takes `fs`; others get a DinPermissionError.
   */
  openFiles(files: FileSystemHandle[], app?: string): Promise<void>;
  /**
   * The installed apps (Linux's, and Windows programs') that open a file,
   * by its type, for an Open With menu: Windows programs' own types'
   * first. Takes `fs`.
   */
  openWithApps(file: FileSystemHandle): Promise<OpenWithApp[]>;
  /**
   * `navigator.share`, with files the app holds as handles: they're shared
   * as themselves, not read into memory first (Files' Share…). Takes a user
   * gesture, as `navigator.share` does, and rejects with an AbortError when
   * the user closes the share sheet. docs/din/sharing.md.
   */
  share(data: ShareData, files?: FileSystemHandle[]): Promise<void>;
  /**
   * Post a NIP-84 highlight (kind 9802) of text the user selected: the
   * desktop's composer shows it, with `context` (the paragraph around it,
   * kept only when it holds `text` word for word) and where it's from
   * (`source`, a name such as the model that wrote it, published as a
   * plain-text `r` tag), for the user to comment on and post as themselves.
   * Takes a user gesture, as `share` does. Resolves with the posted event's
   * id, or null when the user cancels; rejects when nobody is signed in.
   * docs/din/sharing.md.
   */
  highlight(highlight: { text: string; context?: string; source: string }): Promise<string | null>;
}

/** An installed app that opens a file (`din.app.openWithApps`). */
export interface OpenWithApp {
  /** What `din.app.openFiles` takes to open the file in it. */
  id: string;
  name: string;
  /** Its icon, as a data: URL, when it has one. */
  icon: string | null;
}

// ---------------------------------------------------------------------------
// din.window: the app's window and how it's drawn
// ---------------------------------------------------------------------------

/** Where a window's edge is grabbed to resize it. */
export type Edge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** The half or quarter of the screen a window is snapped to. */
export type Snap = 'left' | 'right' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** How much of the window Din draws. docs/din/window.md has pictures. */
export type FrameMode =
  /** Din's title bar, frame, shadow and resize handles; the app draws the contents. */
  | 'standard'
  /**
   * Din's frame, rounded corners, shadow and resize handles; the app lays out
   * the whole header with `<WindowDragRegion>` and `<WindowControls>` from
   * the SDK (a sidebar running to the top, tabs in the title bar).
   */
  | 'custom'
  /** Nothing: the app's pixels are the window, at any shape (skins). */
  | 'none';

/**
 * How the window is drawn. The page itself is always transparent where it
 * doesn't paint: a `standard` or `custom` window has the desktop's frosted
 * background behind it, a `none` window nothing.
 */
export interface WindowChrome {
  frame: FrameMode;
}

/** The look of the title bar, for SDK pieces drawn inside the app. */
export interface FrameStyle {
  /** The accent tinting the title bar (sanitized), or null. */
  accent: string | null;
  /** Whether the title bar is dark (light text and icons). */
  dark: boolean;
}

/**
 * The rest of the window's state is the web's own, which the runtime
 * answers from the desktop's (docs/din/window.md): `document.hasFocus()`
 * and window `focus`/`blur` events; `document.visibilityState` and
 * `visibilitychange`; `matchMedia('(display-state: maximized)')` (and
 * `minimized`, `fullscreen`, `normal`); `screenX`, `screenY`, `outerWidth`
 * and `outerHeight` for the window's place and size, frame included; and
 * `screen.availLeft`, `availTop`, `availWidth` and `availHeight` for the
 * work area of its monitor.
 *
 * The app's title bar, in a `custom` or `none` frame, is CSS
 * `app-region: drag` (from the Window Controls Overlay draft), as
 * `<WindowDragRegion>` sets: pressing it and moving the pointer moves the
 * window, double-clicking maximizes or restores it, and right-clicking
 * opens Din's window menu. Buttons, links, fields, tabs and anything
 * `app-region: no-drag` (or `[data-window-no-drag]`) inside keep their own
 * clicks, and the page's own listeners can cancel each first.
 *
 * When the user (or the desktop) closes the window, it fires `beforeunload`
 * first, as a browser does before closing a tab, while the page listens for
 * one. Cancelling it (`preventDefault()`, or a `returnValue`) keeps the
 * window open, with no dialog of Din's: the app asks its own question
 * ("Save changes?") and calls `window.close()` itself if it should go.
 * Listeners must answer quickly; an app that doesn't is offered for force
 * quitting.
 */
export interface DinWindow {
  /** The window's id, unique on this desktop, for its app's other windows to address it by. */
  readonly id: string;
  /** The half or quarter of the screen it's snapped to, or null. */
  readonly snapped: Snap | null;
  onSnappedChange(cb: (snapped: Snap | null) => void): Unsubscribe;

  /**
   * Title-bar look for `custom` frames, following the accent. The window's
   * title, icon and accent are the page's own `document.title`,
   * `<link rel="icon">` and `<meta name="theme-color">` (docs/din/window.md).
   */
  readonly frameStyle: FrameStyle;
  onFrameStyleChange(cb: (style: FrameStyle) => void): Unsubscribe;

  /** How the window is drawn. Takes effect on the next frame; the manifest sets the first value. */
  setChrome(chrome: WindowChrome): void;
  /**
   * The part of the window that exists: drawn, and taking clicks. Clicks
   * outside it go to whatever is behind. Rectangles in window coordinates;
   * null for the whole window. Meant for `frame: 'none'`.
   */
  setShape(shape: Rect[] | null): void;

  /**
   * Start moving the window from a pointerdown inside the app (what
   * `app-region: drag` does, for a drag that turns into a move partway, as
   * a window's only tab does). The desktop follows the pointer until it's
   * released, with the same snapping, tear-off and wobble as the title bar.
   * Resolves when it's released (the app never sees that release itself),
   * or at once if the window can't move now.
   */
  beginMove(e: PointerEvent): Promise<void>;
  /** Start resizing from an edge, as `beginMove` (skins with their own grips). */
  beginResize(edge: Edge, e: PointerEvent): Promise<void>;

  /**
   * Close it as the user would (`<WindowControls>`' close button): through
   * a `beforeunload`. The web's `window.close()` closes it without asking.
   */
  requestClose(): void;
  /**
   * A tab being dragged off this window's tab strip, at a point in this
   * window (the strip keeps the pointer captured). The desktop shows its
   * label under the pointer, and says which of the app's windows is
   * frontmost there, with the point in that window; that window hears
   * `onTabHover`. Null over anything else.
   */
  tabDragMove(at: Point, label: string): Promise<{ windowId: string; at: Point } | null>;
  /** The drag ended at this point: where it landed, as for `tabDragMove`. The label goes. */
  tabDragEnd(at: Point): Promise<{ windowId: string; at: Point } | null>;
  /** Another window's tab is dragged over this one (at a point in it), or no longer (null). */
  onTabHover(cb: (at: Point | null) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// din.menus: the menu bar and menus that leave the window
// ---------------------------------------------------------------------------

export interface MenuItemBase {
  /** Reported to `onAction` when chosen. Unique within the app's menus. */
  id: string;
  label: string;
  enabled?: boolean;
  /** Shown beside the label and bound while the window is focused, e.g. `Ctrl+S`. */
  accelerator?: string;
  /**
   * Leave the accelerator to a text field that has focus (a search box's
   * Ctrl+F, a field's Ctrl+A). Shown in the menu either way.
   */
  notInFields?: boolean;
  /** An image: a data: URL, https, or a root path of Din's public files (`/icons/…`). */
  icon?: string;
  /** Drawn in the destructive color (Delete, Close Without Saving). */
  destructive?: boolean;
}

export type MenuItem =
  | (MenuItemBase & { type?: 'normal' })
  | (MenuItemBase & { type: 'checkbox'; checked: boolean })
  | (MenuItemBase & { type: 'radio'; checked: boolean; group: string })
  | (MenuItemBase & { type: 'submenu'; items: MenuItem[] })
  | { type: 'separator' }
  | { type: 'label'; label: string };

export interface Menu {
  /** File, Edit, View… */
  label: string;
  items: MenuItem[];
}

export interface DinMenus {
  /**
   * The app's menus in Din's menu bar, shown while one of its windows is
   * focused (not at all in the taskbar layout, which has no menu bar).
   * Replaces the whole set; null for none. Accelerators are bound
   * by the desktop, so they work wherever focus is in the window.
   */
  setMenuBar(menus: Menu[] | null): void;
  /**
   * A menu drawn by the desktop at a point in the window, free to extend
   * past its edges. Resolves with the chosen item's id, or null. Menus that
   * fit inside the window can be drawn by the app itself.
   */
  popup(items: MenuItem[], at: Point): Promise<string | null>;
  /** A menu-bar item (or its accelerator) was chosen. */
  onAction(cb: (id: string) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// din.files: what the web's file handles can't do
// ---------------------------------------------------------------------------

/**
 * Files the user hands an app are the web's `FileSystemFileHandle` and
 * `FileSystemDirectoryHandle`, backed by the desktop: picked
 * (`showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`, which
 * open Din's pickers), launched with (`launchQueue`), dropped
 * (a drop's `getAsFileSystemHandle()`), pasted (a paste's, or `din.clipboard.readFiles`) or restored
 * (read back from IndexedDB). A handle is a capability: having one is what lets
 * the app read or write that file and nothing else. Handles last as long as
 * the page, and can be kept in IndexedDB like the web's, to open again
 * after a restart. These take them.
 */
export interface DinFiles {
  /**
   * Its full path, to show (a Recent list's folder, Copy Path), and stable
   * for the same file, for comparing handles. Knowing it grants nothing:
   * reaching a file by path takes `fs` or `file-folders`.
   */
  path(handle: FileSystemHandle): string;
  /**
   * A URL the app can load the file from (an `<img>`, `<audio>`, `<video>`,
   * or `fetch` with Range requests), streamed rather than sent whole. Good
   * while this page stays loaded. Not available outside Electron.
   */
  url(handle: FileSystemFileHandle): Promise<string>;
  /**
   * For apps with `preview`: a URL an `<iframe>` in the app can show an HTML
   * file from as a web page, its scripts, styles and pictures loading by
   * relative path from its folder (and folders under it) and nothing
   * outside it. The page runs sandboxed in an opaque origin of its own and
   * gets none of the app's permissions. Refused for a file directly in home,
   * or in a folder holding it or Din's own files. Good while this page stays
   * loaded. Not available outside Electron.
   */
  pageUrl(handle: FileSystemFileHandle): Promise<string>;
  /**
   * For apps with `file-folders`: the folder a file is in, as a handle (and
   * `din.system.fs` reaches it by path). Null without the permission, and
   * for a folder (whose parent the user didn't hand over).
   */
  parent(handle: FileSystemHandle): Promise<FileSystemDirectoryHandle | null>;
  /**
   * Files and folders by path that nothing granted the app: songs a playlist
   * names elsewhere, folders its saved state lists. Resolves with handles for
   * those it may have (and, with `file-folders`, their folders come into
   * reach). On an app's first launch after it moved out of the desktop,
   * paths its own saved state named then are granted without asking;
   * otherwise the desktop asks the user, giving `reason`. Missing paths are
   * left out.
   */
  requestAccess(paths: string[], reason?: string): Promise<FileSystemHandle[]>;
  /**
   * A handle for a path, for apps with `fs`, which reach files by path
   * anyway (`din.system.fs`) but want a handle's `url` or to hand the file
   * to another app.
   */
  fromPath(path: string): Promise<FileSystemHandle>;
  /**
   * A URL to load a file from by path, for apps with `fs`: no round trip,
   * so cheap enough for a folder of thumbnails. Throws without `fs`, and
   * outside Electron.
   */
  pathUrl(path: string): string;
  /**
   * For apps with `nostr`: upload a file the app holds to the signed-in
   * account's Blossom servers (those in Settings → Nostr & Storage), signed
   * as the account, and resolve with where anyone can now get it. The file
   * is public from then on. Rejects with why when no one is signed in, the
   * file is a folder or too big, or no server takes it.
   */
  upload(handle: FileSystemFileHandle): Promise<BlossomBlob>;
}

/** A file on a Blossom server (BUD-02's blob descriptor). */
export interface BlossomBlob {
  /** Where anyone can get it, https. */
  url: string;
  /** Its SHA-256, hex, which is its name on every Blossom server. */
  sha256: string;
  size: number;
  type: string;
}

/** Where a picker starts: beside a handle, or in a named folder of home. */
export type StartIn = FileSystemHandle | 'documents' | 'pictures' | 'music' | 'videos' | 'downloads';

/** What every picker takes: the web's options, and two of Din's. */
export interface PickerOptions {
  /** The dialog's title (Din's). */
  title?: string;
  startIn?: StartIn;
  /** The types to pick or save as: `{ description: 'Pictures', accept: { 'image/*': ['.png', '.jpg'] } }`. */
  types?: { description?: string; accept?: Record<string, string | string[]> }[];
  excludeAcceptAllOption?: boolean;
  id?: string;
}

export interface OpenFilePickerOptions extends PickerOptions {
  multiple?: boolean;
  /** `read` for files the app won't write back (Din's; the web has it only for folders). Default `readwrite`. */
  mode?: 'read' | 'readwrite';
  /** The button that picks ("Add"); Open by default (Din's). */
  confirmLabel?: string;
}

export interface SaveFilePickerOptions extends PickerOptions {
  /** A name typed without any of `types`' extensions gets the chosen type's first one. */
  suggestedName?: string;
}

export interface DirectoryPickerOptions extends Omit<PickerOptions, 'types'> {
  /** Default `read`. */
  mode?: 'read' | 'readwrite';
  /** The button that picks; Select by default (Din's). */
  confirmLabel?: string;
}

/** What `launchQueue`'s consumer hears: this window's launch, then each after it. */
export interface LaunchParams {
  readonly targetURL: string;
  /** Files the app was opened with (from Files, a drop on its Dock tile), granted to it. */
  readonly files: readonly FileSystemHandle[];
}

declare global {
  // The web's File System Access and Launch Handling, which TypeScript's
  // DOM types don't have yet, as Din provides them.
  function showOpenFilePicker(options?: OpenFilePickerOptions): Promise<FileSystemFileHandle[]>;
  function showSaveFilePicker(options?: SaveFilePickerOptions): Promise<FileSystemFileHandle>;
  function showDirectoryPicker(options?: DirectoryPickerOptions): Promise<FileSystemDirectoryHandle>;
  const launchQueue: { setConsumer(consumer: (params: LaunchParams) => void): void };
  interface FileSystemHandle {
    /** What the grant allows; never asks. */
    queryPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
    /** As `queryPermission`: the user's pick was the grant. */
    requestPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState>;
  }
  /** The File System Observer API: what else changes a file or folder the app holds. */
  interface FileSystemChangeRecord {
    readonly root: FileSystemHandle;
    readonly changedHandle: FileSystemHandle | null;
    readonly relativePathComponents: readonly string[];
    readonly relativePathMovedFrom: readonly string[] | null;
    /** Din reports `modified`, and `disappeared` when it's removed. */
    readonly type: 'appeared' | 'disappeared' | 'modified' | 'moved' | 'unknown' | 'errored';
  }
  interface DataTransferItem {
    /** File System Access: a handle to a dropped or pasted file, or null for anything else. */
    getAsFileSystemHandle(): Promise<FileSystemHandle | null>;
  }
  interface DataTransferItemList {
    /** Din's, in a `copy` or `cut` event or a `dragstart`: put the file behind a handle Din granted on Din's clipboard, or drag it. */
    add(handle: FileSystemHandle): DataTransferItem | null;
  }
  class FileSystemObserver {
    constructor(callback: (records: FileSystemChangeRecord[], observer: FileSystemObserver) => void);
    observe(handle: FileSystemHandle, options?: { recursive?: boolean }): Promise<void>;
    unobserve(handle: FileSystemHandle): void;
    disconnect(): void;
  }
}

// ---------------------------------------------------------------------------
// din.drag: drag and drop between apps, brokered by the desktop
// ---------------------------------------------------------------------------

/** What's being dragged, as every app can see it during the drag. */
export interface DragInfo {
  kind: 'files';
  /** The app it came from. */
  source: string;
  /** How many, and whether they're all folders. Names only after the drop. */
  count: number;
  folders: boolean;
}

/**
 * Files dragged between apps are the web's. To drag files out, in
 * `dragstart`, `e.dataTransfer.items.add(handle)` (or a `File` read from
 * one), as in a `copy`; an app that reaches files by path (`fs`, or
 * `file-folders` within its folders) can instead
 * `setData('text/uri-list', …)` their `file:` URLs, as a native file
 * manager does. Din then brokers the drag: it adds the token, the names as
 * `text/plain` (unless the page set its own) and the label the desktop
 * draws under the pointer. Files dropped from other apps are the drop's
 * `file` items, each with `getAsFileSystemHandle()`. Where a drag of files
 * went, the source's `dragend` says, in its `dropEffect`. Anything else an
 * app drags between its own windows is plain HTML drag and drop, under a
 * type of its own (`dataTransfer.setData('application/x-my-thing', …)`).
 *
 * What's left here is what the web can't see: a drag of files going on
 * elsewhere on the desktop, before it reaches the window.
 */
export interface DinDrag {
  /** The drag going on anywhere on the desktop, or null. */
  readonly current: DragInfo | null;
  onChange(cb: (drag: DragInfo | null) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// din.clipboard: cut, copy and paste of files
// ---------------------------------------------------------------------------

/**
 * Files cut, copied and pasted are the web's clipboard events'. A `paste`
 * while files are on Din's clipboard has a `file` item for each in its
 * `clipboardData.items` (and `Files` in its `types`), whose
 * `getAsFileSystemHandle()` resolves with a handle granted to the app, as a
 * drop's does. In a `copy` or `cut`, `clipboardData.items.add(handle)` (or
 * a `File` read from one) puts the file on Din's clipboard, cut or copied
 * as the event was. When files come onto Din's clipboard or go,
 * `navigator.clipboard` fires the Clipboard API draft's `clipboardchange`,
 * its `types` holding `Files` while some are there (for enabling Paste).
 *
 * These are for what the events can't do: a Paste or Copy chosen from a
 * menu or a toolbar, which fires no event, and knowing whether the files
 * were cut.
 */
export interface DinClipboard {
  /**
   * Files on Din's clipboard, as Cut or Copy left them, and whether they
   * were cut. Text and images use navigator.clipboard. Without `fs`, only on
   * a paste: within a few seconds of a key or click in the focused window,
   * or a pick from its menus; otherwise it rejects with `NotAllowedError`.
   */
  readFiles(): Promise<{ files: FileSystemHandle[]; cut: boolean } | null>;
  writeFiles(files: FileSystemHandle[], cut: boolean): void;
}

// ---------------------------------------------------------------------------
// din.theme: the desktop's look, for the app to style itself from
// ---------------------------------------------------------------------------

/**
 * The desktop's look, reported, never applied: the runtime doesn't touch
 * the app's styles, classes or fonts. Each app styles itself from it, under
 * whatever names it likes (`applyTheme` / `followTheme` in `@/sdk/theme`
 * write it as Din's own stylesheet expects, and `startApp` calls them).
 * Light or dark is also the web's `prefers-color-scheme`, which follows
 * Din's (a profile theme's too).
 */
export interface ThemeSnapshot {
  /** Light or dark, the desktop's scheme. */
  scheme: 'light' | 'dark';
  /**
   * Din's design tokens as CSS custom properties would name them, without
   * the `--` (`background`, `foreground`, `primary`, `radius`, …), as the
   * desktop computes them, profile theme included.
   */
  tokens: Record<string, string>;
  /** A profile theme's web fonts, for the app to load if it uses them. */
  fontFaces: { family: string; url: string }[];
  /**
   * File-type icons from the system's icon theme, as data URLs keyed by
   * freedesktop icon name (`folder`, `image-x-generic`, …). Empty while Din
   * shows its own icons, and missing any the theme doesn't have.
   */
  icons: Record<string, string>;
}

export interface DinTheme {
  readonly current: ThemeSnapshot;
  onChange(cb: (theme: ThemeSnapshot) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// window.nostr (permission `nostr`)
// ---------------------------------------------------------------------------

export interface NostrEventTemplate {
  kind: number;
  content: string;
  tags: string[][];
  created_at: number;
}

export interface SignedNostrEvent extends NostrEventTemplate {
  id: string;
  pubkey: string;
  sig: string;
}

/** `window.nostr` in an app with `nostr`: NIP-07, backed by Din's signer and its prompts. */
export interface Nip07 {
  getPublicKey(): Promise<string>;
  signEvent(event: NostrEventTemplate): Promise<SignedNostrEvent>;
  nip04: { encrypt(pubkey: string, text: string): Promise<string>; decrypt(pubkey: string, text: string): Promise<string> };
  nip44: { encrypt(pubkey: string, text: string): Promise<string>; decrypt(pubkey: string, text: string): Promise<string> };
  /**
   * Sign a Bitcoin transaction spending the account's onchain bitcoin (its
   * pubkey's Taproot address, `bc1p…`): a hex PSBT in, the same PSBT with
   * the account's inputs signed, not finalized, out (Ditto's
   * BITCOIN-SIGNING.md). Din shows the user where the money goes and asks,
   * every time.
   */
  signPsbt(psbt: string): Promise<string>;
}

// ---------------------------------------------------------------------------
// din.desktop (permissions `wallpaper` and `cursor`)
// ---------------------------------------------------------------------------

export interface DinDesktop {
  /** Make a picture the app holds the desktop's background. */
  setWallpaper(file: FileSystemHandle): Promise<void>;
  /**
   * Install the cursor theme in a file the app holds (a .CurXPTheme,
   * .CursorFX, .cape, an archive of a theme…) and make it the pointer, as
   * Settings' Import does. Rejects with why when the file isn't one, or
   * when Din can't change the cursor on this system.
   */
  setCursor(file: FileSystemHandle): Promise<void>;
  /**
   * Pause what's playing elsewhere (music, videos, other apps) while the app
   * records the user's voice, and call the function returned when it stops:
   * what was paused plays again, unless the user played it again meanwhile.
   * Only the focused window's pause; calls in a window the user isn't in,
   * or with Settings → Sound's "Pause media while recording" off, do nothing.
   * Takes no permission. The window closing releases it. Din's dictation
   * (SpeechRecognition) does this by itself.
   */
  pauseMedia(): () => void;
}

// ---------------------------------------------------------------------------
// Speech to text: the web's SpeechRecognition
// ---------------------------------------------------------------------------

// `SpeechRecognition` (and `webkitSpeechRecognition`), from the Web Speech
// API, is Din's dictation (whisper.cpp, on this computer), in the window
// the user is in: `start()` listens until a pause (until `stop()` with
// `continuous`), each stretch of speech (a sentence or so) coming as a final
// `result` at the next index of `results` as soon as it's heard, and `end`
// follows the last. `SpeechRecognition.available()` says whether this
// computer can take dictation. With `interimResults`, what's heard so far
// comes first as a result that isn't final at the index its final one will
// have, each replacing the last there, as the web's does. `lang` is passed
// on as a hint where the host takes one; whisper guesses otherwise. A
// `continuous` session shows no overlay of Din's: the app shows it listens.
//
// Text to speech is the web's `speechSynthesis` and
// `SpeechSynthesisUtterance`, in Din's voice (Kokoro, on this computer,
// with the Speech optional feature): one voice for all of Din, so an app's
// utterances wait behind others', and its cancel(), pause() and resume()
// touch only its own. getVoices() is Din's voices (empty until installed,
// `voiceschanged` when that changes), the user's choice `default`. `rate`
// and `volume` are heard; `pitch`, `boundary` and `mark` aren't.

declare global {
  // The Web Speech API's recognizer, which TypeScript's DOM types don't have.
  interface SpeechRecognition extends EventTarget {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    maxAlternatives: number;
    processLocally: boolean;
    start(): void;
    stop(): void;
    abort(): void;
    onstart: ((this: SpeechRecognition, ev: Event) => unknown) | null;
    onresult: ((this: SpeechRecognition, ev: SpeechRecognitionEvent) => unknown) | null;
    onerror: ((this: SpeechRecognition, ev: SpeechRecognitionErrorEvent) => unknown) | null;
    onend: ((this: SpeechRecognition, ev: Event) => unknown) | null;
    onspeechstart: ((this: SpeechRecognition, ev: Event) => unknown) | null;
    onspeechend: ((this: SpeechRecognition, ev: Event) => unknown) | null;
  }
  var SpeechRecognition: {
    prototype: SpeechRecognition;
    new (): SpeechRecognition;
    available(options?: { langs?: string[]; processLocally?: boolean }): Promise<'available' | 'downloadable' | 'downloading' | 'unavailable'>;
  };
}

// ---------------------------------------------------------------------------
// din.inputMethod (permission `input-method`): being the keyboard
// ---------------------------------------------------------------------------

/**
 * The field being typed in, as a keyboard needs it, in the words a page
 * uses for its own fields (HTML's `type`, `inputmode`, `enterkeyhint`,
 * `autocapitalize`, `spellcheck`, `autocorrect`, `lang`), whatever the
 * app is written in: the host says what its toolkit said (Android's
 * EditorInfo on Din Phone) in these.
 */
export interface InputField {
  /** What the field holds: an `<input>`'s `type` (`text` for anything else, a `<textarea>`'s too). */
  type: 'text' | 'search' | 'email' | 'url' | 'tel' | 'password' | 'number' | 'date' | 'time' | 'datetime-local';
  /** The keys it wants: `inputmode` (`numeric` digits only, `decimal` a number pad with a point). */
  inputMode: 'text' | 'decimal' | 'numeric' | 'tel' | 'search' | 'email' | 'url' | 'none';
  /**
   * What Enter does: `enterkeyhint`. `enter` is a new line in a multi-line
   * field and a plain Enter key in another; the rest are the field's
   * action, which `performAction()` performs.
   */
  enterKeyHint: 'enter' | 'done' | 'go' | 'next' | 'previous' | 'search' | 'send';
  /** The app's own word for its action, when it gave one ("Post"), to show on Enter. */
  enterKeyLabel: string | null;
  autocapitalize: 'none' | 'sentences' | 'words' | 'characters';
  /** Whether to offer words as they're typed (`spellcheck`). */
  spellcheck: boolean;
  /** Whether to correct words as they're finished (`autocorrect`). */
  autocorrect: boolean;
  multiline: boolean;
  /**
   * Learn nothing from what's typed here, and keep none of it: a password,
   * a private window, or the app asked (Android's
   * IME_FLAG_NO_PERSONALIZED_LEARNING).
   */
  private: boolean;
  /**
   * The field has no text the keyboard can see or edit (a terminal): what's
   * typed goes in as keys, `sendKey()`, and text as `insertText()`.
   */
  keysOnly: boolean;
  /** The languages the app expects here, most likely first (BCP 47); often none. */
  lang: string[];
  /** The field's placeholder, if it has one. */
  placeholder: string | null;
  /** The app it's in, as the host names apps (a package name on Din Phone, an app's id on Din). */
  app: string | null;
}

/** The text around the selection, as far as the host could read it. Positions are UTF-16 units, as a string's are. */
export interface InputText {
  before: string;
  selected: string;
  after: string;
  /** Where the selection is in the field; null when the app doesn't say. */
  start: number | null;
  end: number | null;
}

/** The selection in the field, and the text being composed (underlined, to be replaced whole), as the app reports them. */
export interface InputSelection {
  start: number;
  end: number;
  composition: { start: number; end: number } | null;
}

/**
 * The buttons a system puts under a keyboard that it leaves to the keyboard
 * to draw, in the bottom of its window (below `screen.availHeight`): one that
 * puts it away (`hide()`), and one that chooses another keyboard
 * (`showPicker()`). Where the system draws its own, they're false.
 */
export interface InputMethodButtons {
  hide: boolean;
  switcher: boolean;
}

/** A field coming into the keyboard's hands, or going: what `onFieldChange` hears. */
export interface InputFieldChange {
  /** The field, or null when there's none (the keyboard was put away). */
  field: InputField | null;
  /** Its text around the selection, when the host could read it at once; ask with `getText()` otherwise. */
  text: InputText | null;
  /** Where the selection starts and ends, from the field's start. */
  selection: InputSelection | null;
  /** The same field again (the app started over in it): what the keyboard was showing can stay. */
  restarted: boolean;
}

/**
 * For an app that is a keyboard (an input method), with the
 * `input-method` permission: Din Keyboard. The host shows it where a
 * keyboard goes, and it types into whatever field has focus in any app.
 *
 * Everything else a keyboard does is the web's own:
 * - shown and hidden: `document.visibilityState` and `visibilitychange`;
 * - its size: the window's (`innerWidth`, `innerHeight`), and how tall it
 *   wants to be, `resizeTo()`; `screen.width`/`height` are the screen's, and
 *   `screen.avail*` the part of it clear of system bars, so the keyboard
 *   can keep its keys clear of a navigation bar;
 * - its color while it starts: `<meta name="theme-color">`; drawn:
 *   `din.app.ready()`;
 * - the look: `prefers-color-scheme`, `prefers-reduced-motion`, and
 *   `din.theme`'s `background`, `foreground` and `primary` (Material You's
 *   on Din Phone);
 * - the clipboard: `navigator.clipboard`, and its `clipboardchange` event,
 *   which fires for text the user copies anywhere (except what the
 *   system marks sensitive);
 * - voice typing: `SpeechRecognition`, with `interimResults`;
 * - a key's feel and sound: `navigator.vibrate()` (on Din Phone, a short
 *   duration is a crisp tick, up to 30 ms its strength) and Web Audio;
 * - the system's settings for keyboards and for voice typing:
 *   `window.open('din://settings/?section=keyboard')` (`dictation`).
 *
 * Edits apply in order; those made in the same task go to the field as one
 * (one change to undo, one selection reported after). Positions are UTF-16
 * units from the field's start, as `InputSelection`'s.
 */
export interface DinInputMethod {
  /** The field being typed in, or null. */
  readonly field: InputField | null;
  onFieldChange(cb: (change: InputFieldChange) => void): Unsubscribe;
  /** The selection as the app last reported it. */
  readonly selection: InputSelection | null;
  /** The app reports the selection: after the keyboard's edits, and when the user or the app moves it or changes the text. */
  onSelectionChange(cb: (selection: InputSelection) => void): Unsubscribe;
  /** Read the text around the selection: up to `before` and `after` units either side (1000 by default). */
  getText(options?: { before?: number; after?: number }): Promise<InputText | null>;
  /**
   * Where the app's caret is, in the keyboard's CSS pixels (negative `y`
   * is above the keyboard's window), while anything listens; null when it
   * isn't known. For effects that follow typing.
   */
  onCaretChange(cb: (caret: Rect | null) => void): Unsubscribe;

  /** Put text in place of what's being composed, or else of what's selected, with the caret after it. */
  insertText(text: string): void;
  /** Put text in place of what's being composed, or else of what's selected, as what's being composed now, with the caret after it. */
  setComposition(text: string): void;
  /** Compose the text from `start` to `end` that's already in the field (a word to suggest for); equal ends compose nothing. */
  setCompositionRange(start: number, end: number): void;
  /** Leave what's being composed as it is, no longer composing. */
  finishComposition(): void;
  /** Delete `before` units before the selection and `after` units after it. */
  deleteSurroundingText(before: number, after: number): void;
  setSelectionRange(start: number, end: number): void;
  /**
   * Press and release a key, by `KeyboardEvent.key`'s name: `Backspace`,
   * `Delete`, `Enter`, `Tab`, `Escape`, `ArrowLeft`, `ArrowRight`,
   * `ArrowUp`, `ArrowDown`, `Home`, `End`, `PageUp`, `PageDown`, or a
   * character, with modifiers held. For what has no text (a terminal),
   * and for leaving what a key does to the app.
   */
  sendKey(key: string, modifiers?: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean }): void;
  /** What the field's `enterKeyHint` says (go, search, send, next…). */
  performAction(): void;

  /**
   * How much of the bottom of the screen the keyboard covers, in CSS
   * pixels: apps are laid out above it, and touches in it are the
   * keyboard's. The window can be taller (`resizeTo()`), for popups over
   * the app, which take no touches but those already on the keyboard.
   */
  setInset(height: number): void;
  /** Put the keyboard away. */
  hide(): void;
  /** Let the user choose another keyboard (the system's picker). */
  showPicker(): void;
  /**
   * Which of the system's buttons under a keyboard are the keyboard's to
   * draw: Din Phone, on Android 16 and later, has Android leave its hide and
   * switch-keyboard buttons to the keyboard, so they can look like it.
   */
  readonly buttons: InputMethodButtons;
  onButtonsChange(cb: (buttons: InputMethodButtons) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// din.assistant (permission `assistant`): the desktop's side of the assistant
// ---------------------------------------------------------------------------

/** Din's assistant settings (Settings > Assistant), which the desktop keeps. */
export interface AssistantSettings {
  enabled: boolean;
  /** The folder new conversations work in; '' for the home folder. */
  directory: string;
  colorfulReplies: boolean;
  /**
   * When replies are read aloud by themselves: never, when the message they
   * answer was spoken (dictated, or on a call), or always.
   */
  speakReplies: 'never' | 'dictated' | 'always';
  /** The model new conversations use, if one was chosen, and how hard it thinks (`variant`, unset for its default). */
  model: { id: string; providerID: string; variant?: string } | null;
}

/**
 * For apps that show the assistant (the Assistant, CAD's palette): Din's
 * settings for it, and what the desktop needs to know to notify well. The
 * desktop announces requests, questions and finished turns for
 * conversations Din started, unless the user is looking at that one.
 */
export interface DinAssistant {
  readonly settings: AssistantSettings;
  onSettingsChange(cb: (settings: AssistantSettings) => void): Unsubscribe;
  /** Change the ones the app offers (switching it on, choosing a model). */
  setSettings(patch: Partial<Pick<AssistantSettings, 'enabled' | 'model'>>): void;
  /** A conversation the app started or wrote in, which Din then follows. */
  follow(sessionID: string): void;
  /** The conversation this window shows now, or null. */
  setViewing(sessionID: string | null): void;
  /**
   * The user has seen how this conversation, the one this window shows,
   * ended (its latest message was on screen as they scrolled it or moved
   * the pointer over it): its "finished" notification goes, and with it
   * its unread mark.
   */
  seen(sessionID: string): void;
  /**
   * The conversations with unread notifications in the notification center
   * (the ones behind the app's Dock badge), so the app can mark them.
   */
  readonly unread: readonly string[];
  onUnreadChange(cb: (sessionIDs: readonly string[]) => void): Unsubscribe;
}

// ---------------------------------------------------------------------------
// The App Store (permission `store`)
// ---------------------------------------------------------------------------

/** What the App Store gets and wears: cursor themes, icon sets and Media Player skins. */
export type StorePackageType = 'cursor' | 'icon' | 'skin';

/**
 * What the App Store installs. Everything is named by where it's published
 * (an nsite's canonical host, an `naddr1…`), never by its contents: the
 * desktop looks it up on the user's relays itself, checks who signed it, and
 * installs that, so what's installed is what's published there whatever the
 * app says about it.
 */
export type StoreItem =
  | { type: 'nsite'; host: string }
  /** A cursor theme, icon set or skin (kinds 34628, 34642, 34675). */
  | { type: 'package'; address: string }
  /** A NIP-82 app with a Flatpak or an AppImage for this computer: Get, or Get as … with `format`. */
  | { type: 'linux'; address: string; format?: LinuxFormat };

/** One installed cursor theme, icon set or skin got from Nostr. */
export interface StoreInstalledPackage {
  /** `<kind>:<pubkey>:<d>`. */
  coordinate: string;
  /** What it's installed as (its folder or file name). */
  id: string;
  /** The `created_at` of the release installed. */
  publishedAt: number;
}

/** What the App Store shows of this computer and who's signed in, pushed again whenever it changes. */
export interface StoreState {
  /** The signed-in user, or null. */
  pubkey: string | null;
  /** Where to read the catalog: the user's read relays, and the relay nsites are published to. */
  relays: string[];
  nsites: {
    /** Whether nsites install here (Din's desktop app, not a browser). */
    canInstall: boolean;
    /** The canonical hosts of the nsites installed as apps. */
    installed: string[];
  };
  packages: Record<StorePackageType, {
    canInstall: boolean;
    /** The cursor theme or icon set in use; a skin is the Media Player's own, so always null. */
    current: string | null;
    installed: StoreInstalledPackage[];
  }>;
  /** Linux apps from Nostr; null where they don't install. */
  linux: (LinuxAppsStatus & {
    installed: InstalledFlatpak[];
    /** What's being installed or removed now. */
    busy: FlatpakProgress[];
    /** The Linux apps (by Flatpak id) the launcher has, which `open` can open. */
    launchable: string[];
  }) | null;
  /** The cursor theme or icon set tried on, by address, and whether it's still being got ready. */
  tryingOn: { address: string; loading: boolean } | null;
  themes: {
    /** The theme worn now, with where it came from if it's a published one. */
    worn: { pubkey: string | null; identifier: string | null; look: unknown } | null;
    /** The themes in the user's library (Settings → Themes), as `36767:<pubkey>:<d>`. */
    library: string[];
    /** The theme tried on, by address. */
    trying: string | null;
    /** The last theme used since the store opened, by address, while Revert can still put back what was worn before. */
    using: string | null;
  };
  /** Whether apps can be added from folders here. */
  canAddFolderApps: boolean;
}

/**
 * Themes from the App Store worn on the desktop: tried on (worn until
 * stopped, never published), used (worn and added to the user's themes),
 * and reverted. What a window tried on comes off when it closes.
 */
export interface DinStoreThemes {
  tryOn(address: string): Promise<void>;
  stopTrying(): Promise<void>;
  use(address: string): Promise<void>;
  /** Put back what was worn before the first theme used, and take back what Use added. */
  revert(): Promise<void>;
  /** Keep what's used, and publish it as the profile theme. */
  done(): Promise<void>;
  removeFromLibrary(address: string): Promise<void>;
}

/**
 * The App Store's piece of the desktop (permission `store`): what's
 * installed, installing what's published at an address (which the desktop
 * looks up and checks itself), trying on, and the desktop's own windows for
 * what the store can't do itself (publishing, adding an app from a folder).
 * Linux apps, and deleting from Nostr, ask on screen first.
 */
export interface DinStore {
  state(): Promise<StoreState>;
  onChange(cb: (state: StoreState) => void): Unsubscribe;
  /** Get, or update, what's published at an address; resolves with what it's installed as. */
  install(item: StoreItem): Promise<string>;
  /** Wear an installed cursor theme or icon set, or open the Media Player wearing a skin. */
  use(type: StorePackageType, id: string): Promise<void>;
  remove(item: { type: StorePackageType; id: string } | { type: 'linux'; appId: string }): Promise<void>;
  /** Open an installed nsite or Linux app. */
  open(item: { type: 'nsite'; host: string } | { type: 'linux'; appId: string }): Promise<void>;
  /** Try on a cursor theme or icon set by its address; the pointer stays until `endTryOn`, which with `keep` keeps it, installed. */
  tryOn(address: string): Promise<void>;
  endTryOn(keep?: boolean): Promise<void>;
  themes: DinStoreThemes;
  /** Ask on screen to delete one of the user's own cursor themes, icon sets or skins from Nostr; false if they didn't allow it. */
  deletePublished(address: string): Promise<boolean>;
  /** The desktop's Publish to Nostr for a skin in the Media Player's skins folder, by file name. */
  publishSkin(fileName: string): Promise<void>;
  /** Choose a folder, and show it as an app to add, in a window of the desktop's. */
  addFolderApp(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Permissions and din.system
// ---------------------------------------------------------------------------

/**
 * What an app can ask for in its manifest's `din.permissions`. Everything
 * not listed here, every app has (its own window, files it's handed, the
 * theme). docs/din/permissions.md says what each grants.
 */
export type Permission =
  /**
   * `window.nostr` (NIP-07): the user's pubkey, and signing, encrypting and
   * decrypting as them, through Din's prompts. Relays and the rest are the
   * user's own events (kind 10002, 10063).
   */
  | 'nostr'
  /** The whole filesystem, by path (`din.system.fs`). Files, Text Editor. */
  | 'fs'
  /** Terminals (`din.system.pty`). Terminal. */
  | 'pty'
  /** Notifications kept in the notification center, and a Dock badge. Toasts need nothing. */
  | 'notifications'
  /**
   * Work while no window is open: `registration.periodicSync` wakes the app's
   * service worker on a schedule (every 15 minutes at most), which with
   * `notifications` may also notify, and an `ongoing` notification keeps it
   * running a task for as long as it shows. docs/din/background.md.
   */
  | 'background'
  /** Set the desktop wallpaper (`din.desktop`). */
  | 'wallpaper'
  /** Install cursor themes and change the pointer (`din.desktop.setCursor`). */
  | 'cursor'
  /**
   * The Assistant's OpenCode service (`din.system.assistant`). Assistant, CAD:
   * any app but the Assistant reaches only conversations it started.
   */
  | 'assistant'
  /**
   * Answering sudo's password and approval requests in a conversation
   * (`din.system.assistant`'s `passwords`, `answerPassword`, `approve`).
   * Built-in apps only. Assistant.
   */
  | 'assistant-sudo'
  /** InDesign conversion (`din.system.indd`). Publisher. */
  | 'indd'
  /** Disks and USB phones: list, mount, unlock, eject (`din.system.volumes`). Files. */
  | 'volumes'
  /** Din Drive, the encrypted drive at ~/Drive: whether it's on, and turning it on (`din.system.drive`). Files. */
  | 'drive'
  /** IMAP and SMTP accounts: read, file and send mail (`din.system.mail`). Mail. */
  | 'mail'
  /** The user's phones' text messages: read, send, mark read (`din.system.phone`). Messages. */
  | 'phone'
  /** The password vault: its items, locking, generating (`din.system.passwords`). Passwords. */
  | 'passwords'
  /**
   * The GnuPG keyring (`din.system.gpg`): listing, making, importing and
   * removing keys, and a key's public half. Never signing, and no paths.
   * Built-in apps only. Passwords.
   */
  | 'gpg'
  /** QEMU virtual machines in ~/VMs: running them, their screens, snapshots (`din.system.vms`). Virtual Machines. */
  | 'vms'
  /** The games in ~/roms, and playing them full screen in emulators Din sets up (`din.system.games`). Games. */
  | 'games'
  /**
   * Erasing USB drives and memory cards and writing disk images to them, or
   * DinOS built from the commit running (`din.system.flasher`). Built-in
   * apps only. USB Flasher.
   */
  | 'flasher'
  /**
   * Trezor hardware wallets (`din.system.trezor`): the ones plugged in, their
   * keys and addresses, signing transactions and messages after the device
   * shows them, the device's settings, and the wallets kept watch-only.
   * Built-in apps only. Wallet.
   */
  | 'trezor'
  /**
   * BitTorrent transfers, from .torrent files and magnet: links, by Din's
   * own Transmission (`din.system.torrents`): adding them to any folder,
   * and moving what they downloaded to the Trash. Torrents.
   */
  | 'torrents'
  /**
   * Servers: compose files and Umbrel apps that rootless Podman runs under
   * the user's systemd, starting with the computer (`din.system.servers`):
   * installing a release of a server app on Nostr, the app stores and their
   * apps, installing, updating and detaching them, running a folder of the
   * user's own, their settings, starting and stopping them and their logs.
   * Built-in apps only. Servers.
   */
  | 'servers'
  /**
   * The camera, the microphone and the whole screen in the app's own page
   * (getUserMedia, getDisplayMedia with no picker), and `din.system.capture`:
   * projects of takes and clips in ~/Videos/Studio, the screen recorded with its pointer, live
   * streams over RTMP. Studio.
   */
  | 'capture'
  /**
   * The camera and the microphone in the app's own page (getUserMedia),
   * never the screen. Camera.
   */
  | 'camera'
  /** The microphone alone in the app's own page (getUserMedia). The Assistant's Record Audio. */
  | 'microphone'
  /**
   * Frames of web pages beside the app's own: a server on this computer
   * (`http://localhost`, `127.0.0.1` or `[::1]`, any port) and HTML files
   * through `din.files.pageUrl`. The app's CSP names them in `frame-src`. The
   * Assistant's preview pane.
   */
  | 'preview'
  /**
   * Optional features (`din.system.features`): whether one is installed,
   * and installing it, as Settings → Optional Features does, for what the
   * app does that needs one (Files' archives, Studio's transcripts).
   */
  | 'features'
  /**
   * The App Store's piece of the desktop (`din.store`): what's installed
   * here, installing what's published at an address (looked up and checked
   * by the desktop), trying cursors, icons and themes on, and the desktop's
   * windows for publishing and adding an app from a folder. Built-in apps
   * only. App Store.
   */
  | 'store'
  /**
   * `din.system.fs` scoped to the folders of the files the user handed the
   * app (opened, saved, dropped, launched with), and `handle.parent()`.
   * Preview (stepping through a folder, archives), Publisher (linked
   * pictures). Apps that need fixed folders instead list them in their
   * manifest's `din.folders`.
   */
  | 'file-folders'
  /**
   * Being a keyboard (`din.inputMethod`): what's typed in any app's fields,
   * read and written as the user types, and the clipboard as it changes.
   * Din Keyboard.
   */
  | 'input-method';

declare global {
  interface Permissions {
    /**
     * The Permissions API, answering from the app's grants for each of Din's
     * permissions by name (`{ name: 'cursor' }`), and for the web's names one
     * of them grants (`notifications`, `periodic-background-sync`, `camera`,
     * `microphone`, `display-capture`): `granted` when the manifest asked for
     * it and the desktop granted it, else `denied`, never `prompt`.
     */
    query(permissionDesc: { name: Permission }): Promise<PermissionStatus>;
  }

  /**
   * Din's additions to `registration.showNotification()`'s options
   * (docs/din/background.md, "Running a task"). Check for them with
   * `'ongoing' in Notification.prototype`.
   */
  interface NotificationOptions {
    /**
     * A running task: while it shows, the app's service worker keeps running
     * with its windows closed. Needs `background` and `notifications`, and the
     * user to have just acted (a key or click in one of the app's windows, or
     * a click on one of its notifications), or it replaces the app's own
     * running one with its tag; otherwise it's an ordinary notification. Din
     * adds Stop, which closes it and raises `notificationclose`.
     */
    ongoing?: boolean;
    /** A progress bar, from 0 to 1. */
    progress?: number;
  }

  interface Notification {
    /** Whether it's a running task: false where it asked to be one and wasn't allowed. */
    readonly ongoing: boolean;
    /** Its progress bar, from 0 to 1, or null for none. */
    readonly progress: number | null;
  }
}

/**
 * The desktop's own bridges (`window.dinos` namespaces), for the few apps
 * whose job they are. Each is present only with its permission, and talks
 * to Electron main over a port of its own that the desktop had main make
 * for this app, so it's as fast as the desktop's own. Functions that take
 * callbacks work as on the desktop. Absent outside Electron.
 */
export interface DinSystem {
  fs?: FsBridge;
  /**
   * Terminals. `release` lets go of one for another window of the app to
   * `adopt` (a tab moving between windows); its output waits meanwhile, and
   * it ends if nobody adopts it within 15 seconds.
   */
  pty?: PtyBridge & { release(id: number): Promise<string>; adopt(token: string): Promise<number> };
  assistant?: AssistantBridge;
  indd?: InddBridge;
  volumes?: VolumesBridge;
  drive?: DriveSetupBridge;
  mail?: MailBridge;
  /** Phones' messages. Adding, pairing and forgetting phones are Settings', not the app's. */
  phone?: PhoneAppBridge;
  passwords?: PasswordsBridge;
  /** The GnuPG keyring Files signs with: keys, never signing. */
  gpg?: GpgBridge;
  vms?: VmsBridge;
  games?: GamesBridge;
  flasher?: FlasherBridge;
  trezor?: TrezorBridge;
  torrents?: TorrentsBridge;
  servers?: ServersBridge;
  capture?: CaptureBridge;
  /**
   * Optional features (Settings → Optional Features): what's installed, and
   * installing one the app needs. Not removing them, which is Settings'.
   */
  features?: AppFeaturesBridge;
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

/**
 * A manifest's `share_target` (the web's Web Share Target): where a share
 * lands, and what each part of it is called there. A built-in app hears it
 * in `launchQueue`: the `targetURL` is `action`, with the shared title, text
 * and URL in its query under the names `params` gives them, and the shared
 * files are the launch's files, read-only. docs/din/sharing.md.
 */
export interface ShareTarget {
  /** The page the share opens, on the app's own origin. */
  action: string;
  /** How a website receives it; Din's apps all hear it in `launchQueue`. Default `GET`. */
  method?: 'GET' | 'POST';
  enctype?: 'application/x-www-form-urlencoded' | 'multipart/form-data';
  params: {
    /** The query parameter the shared title goes in. */
    title?: string;
    text?: string;
    url?: string;
    /**
     * The files it takes: MIME types (`image/*`) or extensions (`.pdf`).
     * Without this, it's offered only for shares with no files.
     */
    files?: { name: string; accept: string | string[] }[];
  };
}

/**
 * An app's `manifest.webmanifest`: a W3C web app manifest with a `din`
 * section. docs/din/manifest.md.
 */
export interface DinManifest {
  name: string;
  short_name?: string;
  description?: string;
  /** The app's icons; Din uses the largest square one. */
  icons: { src: string; sizes?: string; type?: string; purpose?: string }[];
  /** The page to load; defaults to `/`. */
  start_url?: string;
  theme_color?: string;
  background_color?: string;
  /** Dock and launcher shortcuts. The `url`'s query is the launch's parameters, and `din.params` are added to them. */
  shortcuts?: {
    name: string;
    url: string;
    din?: { id: string; params?: Record<string, unknown> };
  }[];
  /** File types Files opens in this app. */
  file_handlers?: { action: string; accept: Record<string, string[]>; din?: { default?: boolean } }[];
  /**
   * Links this app opens: `url` has `%s` for the link. For `nostr:` links
   * (a web app's or nsite's), `kinds` (Din's addition) lists the event kinds
   * it shows, every kind when absent. For a built-in app's handler of
   * another scheme (`bitcoin:`, `monero:`, …, docs/din/manifest.md), the
   * `url`'s query is the launch's parameters, as a shortcut's is, with `%s`
   * where the link goes (Wallet's `bitcoin`: `/?section=send&to=%s`).
   */
  protocol_handlers?: { protocol: string; url: string; kinds?: number[] }[];
  /**
   * What other apps can share to this one (Web Share Target): it's offered
   * in Din's share sheet for what it takes. docs/din/sharing.md.
   */
  share_target?: ShareTarget;
  /** Apps whose presence `navigator.getInstalledRelatedApps()` may report: `{ platform: 'webapp', url: 'din://<id>/manifest.webmanifest' }`. */
  related_applications?: RelatedApplication[];
  /** `focus-existing` makes the app single-instance. */
  launch_handler?: { client_mode: 'navigate-new' | 'focus-existing' };
  din: {
    /** What the app needs beyond the basics. */
    permissions?: Permission[];
    /** The first window's size, and its chrome until the app sets its own. */
    window?: { size?: Size; floating?: boolean } & Partial<WindowChrome>;
    /** Extra terms the launcher's search matches. */
    keywords?: string[];
    /** Resolvable but not in the launcher (Preview, Developer Tools). */
    hidden?: boolean;
    /** Windows go under this app's Dock tile. */
    dockAs?: string;
    /**
     * Folders the app reaches by path through `din.system.fs` without the
     * whole filesystem: `~/Music`, `~/.local/share/din/skins`. Created if
     * missing. Media Player.
     */
    folders?: string[];
    /**
     * Hosts `din.fetch` reaches without CORS, by name (`thumbnails.libretro.com`):
     * no port, no wildcard, https only. Built-in apps only. Games.
     */
    fetch?: string[];
    /**
     * Ctrl+Shift+=, Ctrl+Shift+- and Ctrl+Shift+0 are the app's own (the
     * office apps' Superscript, Terminal's font size) instead of zooming
     * its windows; it still zooms from its title bar's right-click menu,
     * Settings → Display and `din apps zoom`.
     */
    ownsZoomKeys?: boolean;
  };
}

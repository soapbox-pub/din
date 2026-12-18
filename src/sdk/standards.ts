/**
 * Web standards an app can use instead of `window.din`, wired to the
 * desktop by the runtime (src/sdk/runtime.ts), so a page written for the web
 * works in a Din window as it would in a browser:
 *
 * - The Media Session API (`navigator.mediaSession`) is what Din's media
 *   controls and the media keys show and drive.
 * - `document.title`, `<link rel="icon">` and `<meta name="theme-color">`
 *   are the window's title, icon and accent.
 * - File System Access (`showOpenFilePicker` and the rest) opens Din's
 *   pickers, its handles backed by the desktop's grants, and
 *   `FileSystemObserver` hears when something else changes them.
 * - Launch Handling's `launchQueue` hears each launch's files.
 * - Drags and drops, and the `copy`, `cut` and `paste` events, carry Din's
 *   handles.
 * - Focus, visibility, `display-state`, `screenX` and the rest answer for
 *   the page's own window on the desktop.
 * - `navigator.permissions.query` answers what the app was granted.
 * - `navigator.userAgentData.mobile` says whether it's on a phone.
 *
 * Part of the runtime's bundle, so nothing here may have side effects on
 * import.
 */
import type {
  DirectoryPickerOptions,
  LaunchParams,
  OpenFilePickerOptions,
  Permission,
  PickerOptions,
  SaveFilePickerOptions,
  UADataValues,
  Unsubscribe,
} from '@/sdk/din';
import type { FileTypeFilter, MediaAction, MediaReport, OpenFileOptions, SaveFileOptions, WindowState } from '@/sdk/protocol';

/** Pictures larger than this aren't passed on: the desktop gets them as data: URLs. */
const MAX_PICTURE_BYTES = 512 * 1024;

/**
 * A picture the desktop can show: data: and https URLs as they are, others
 * (the app's own din:// files, blob: URLs) read here into a data: URL.
 */
function pictureCache(onLoaded: () => void): (src: string | null | undefined) => string | null {
  const loaded = new Map<string, string | null>();
  return (src) => {
    if (!src) return null;
    let url: URL;
    try {
      url = new URL(src, location.href);
    } catch {
      return null;
    }
    if (url.protocol === 'data:' || url.protocol === 'https:') return url.href;
    if (loaded.has(url.href)) return loaded.get(url.href) ?? null;
    loaded.set(url.href, null);
    void fetch(url.href)
      .then((r) => (r.ok ? r.blob() : null))
      .then(
        (blob) =>
          new Promise<string | null>((resolve) => {
            if (!blob || blob.size > MAX_PICTURE_BYTES || !blob.type.startsWith('image/')) return resolve(null);
            const reader = new FileReader();
            reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
            reader.onerror = () => resolve(null);
            reader.readAsDataURL(blob);
          }),
      )
      .catch(() => null)
      .then((data) => {
        loaded.set(url.href, data);
        if (data) onLoaded();
      });
    return null;
  };
}

/** Run `fn` once, soon, however many times this is called before then. */
function coalesce(fn: () => void): () => void {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      fn();
    });
  };
}

export interface MediaSessionHost {
  /** What's playing now, or null; called only when it changes. */
  report(session: MediaReport | null): void;
  /** Din's media controls and the media keys. */
  onAction(cb: (action: MediaAction) => void): Unsubscribe;
}

/**
 * Pass what the page tells `navigator.mediaSession` on to the desktop, and
 * the desktop's actions to the page's action handlers. Without a handler,
 * play and pause act on the page's `<audio>` and `<video>`, as a browser's
 * media controls do.
 */
export function bridgeMediaSession(host: MediaSessionHost): void {
  if (typeof MediaSession === 'undefined' || !navigator.mediaSession) return;
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler>();
  let last = '';

  const elements = () => [...document.querySelectorAll<HTMLMediaElement>('audio, video')].filter((el) => el.currentSrc && !el.ended);

  const summarize = (): MediaReport | null => {
    const session = navigator.mediaSession;
    const metadata = session.metadata;
    if (!metadata && handlers.size === 0) return null;
    // No metadata but a play handler: stopped with something ready to play.
    // Not shown in Din's media controls, but a play key with nothing else
    // playing starts it.
    if (!metadata && handlers.has('play')) {
      return {
        title: document.title,
        subtitle: '',
        artwork: null,
        playing: false,
        canPlay: true,
        canPrevious: handlers.has('previoustrack'),
        canNext: handlers.has('nexttrack'),
        idle: true,
      };
    }
    const media = elements();
    const playing = session.playbackState === 'none' ? media.some((el) => !el.paused) : session.playbackState === 'playing';
    const artwork = metadata?.artwork.length ? metadata.artwork[metadata.artwork.length - 1].src : null;
    return {
      title: metadata?.title || document.title,
      subtitle: metadata?.artist || metadata?.album || '',
      artwork: picture(artwork),
      playing,
      canPlay: handlers.has('play') || media.length > 0,
      canPrevious: handlers.has('previoustrack'),
      canNext: handlers.has('nexttrack'),
    };
  };

  const report = coalesce(() => {
    const session = summarize();
    const json = JSON.stringify(session);
    if (json === last) return;
    last = json;
    host.report(session);
  });
  const picture = pictureCache(report);

  const proto = MediaSession.prototype;
  const setActionHandler = proto.setActionHandler;
  Object.defineProperty(proto, 'setActionHandler', {
    configurable: true,
    writable: true,
    value: function (this: MediaSession, action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
      setActionHandler.call(this, action, handler);
      if (handler) handlers.set(action, handler);
      else handlers.delete(action);
      report();
    },
  });
  for (const name of ['metadata', 'playbackState'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    const set = descriptor?.set;
    if (!descriptor || !set) continue;
    Object.defineProperty(proto, name, {
      ...descriptor,
      set(this: MediaSession, value: unknown) {
        set.call(this, value);
        report();
      },
    });
  }
  // Changes made to the metadata object itself (metadata.title = …).
  if (typeof MediaMetadata !== 'undefined') {
    for (const name of ['title', 'artist', 'album', 'artwork'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(MediaMetadata.prototype, name);
      const set = descriptor?.set;
      if (!descriptor || !set) continue;
      Object.defineProperty(MediaMetadata.prototype, name, {
        ...descriptor,
        set(this: MediaMetadata, value: unknown) {
          set.call(this, value);
          if (navigator.mediaSession.metadata === this) report();
        },
      });
    }
  }
  for (const type of ['play', 'pause', 'ended', 'emptied']) window.addEventListener(type, report, true);

  host.onAction((action) => {
    const handler = handlers.get(action);
    if (handler) {
      try {
        handler({ action });
      } catch (e) {
        console.error('din: media session handler threw:', e);
      }
      return;
    }
    const media = elements();
    if (action === 'pause') for (const el of media) el.pause();
    else if (action === 'play') void media.reverse().find((el) => el.paused)?.play().catch(() => {});
  });

}

export interface DocumentHeadHost {
  title(title: string | null): void;
  icon(url: string | null): void;
  accent(color: string | null): void;
}

/**
 * The window's title, icon and accent from the page's `<title>`, icon link
 * and theme-color, as a browser's tab follows them (the last of each in the
 * head). What the page's HTML starts with is the app's own (its name, its
 * icon, its manifest's color), so only changes from that are passed on,
 * and going back to it gives the window the app's again.
 */
export function watchDocumentHead(host: DocumentHeadHost): void {
  const read = () => {
    const icons = document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i][href]');
    const themeColor = [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color" i][content]')]
      .reverse()
      .find((m) => !m.media || matchMedia(m.media).matches);
    return {
      title: document.title.trim(),
      icon: icons.length ? icons[icons.length - 1].href : '',
      accent: themeColor?.content.trim() ?? '',
    };
  };

  let baseline: ReturnType<typeof read> | null = null;
  const sent: { title: string | null; icon: string | null; accent: string | null } = { title: null, icon: null, accent: null };

  const update = coalesce(() => {
    if (!baseline) return;
    const now = read();
    const title = now.title && now.title !== baseline.title ? now.title : null;
    const icon = now.icon && now.icon !== baseline.icon ? picture(now.icon) : null;
    const accent = now.accent && now.accent !== baseline.accent ? now.accent : null;
    if (title !== sent.title) host.title((sent.title = title));
    if (icon !== sent.icon) host.icon((sent.icon = icon));
    if (accent !== sent.accent) host.accent((sent.accent = accent));
  });
  const picture = pictureCache(update);

  const start = () => {
    baseline = read();
    new MutationObserver(update).observe(document.head ?? document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href', 'rel', 'name', 'content', 'media'],
    });
  };
  // The parser's work is done before the page's deferred and module scripts run.
  if (document.readyState !== 'loading') start();
  else document.addEventListener('readystatechange', start, { once: true });
}

// ---------------------------------------------------------------------------
// The window's state
// ---------------------------------------------------------------------------

export interface WindowStateHost {
  /** The desktop's view of the window, current; null before the hello. */
  state(): WindowState | null;
  onChange(cb: () => void): Unsubscribe;
}

const DISPLAY_STATE = /^\s*(not\s+)?\(\s*display-state\s*:\s*(fullscreen|maximized|minimized|normal)\s*\)\s*$/i;

/**
 * The window as the web's own state, answered from the desktop's: a page in
 * a webview (or a frame) otherwise sees the host's window, not its own.
 *
 * - `document.hasFocus()` and window `focus`/`blur`: whether it's the
 *   window keyboard input goes to (the page's own focus events for the
 *   window are held back, which a click on the menu bar would send).
 * - `document.visibilityState`, `hidden` and `visibilitychange`: hidden
 *   while minimized or on another workspace, too.
 * - `matchMedia('(display-state: …)')`, from the Additional Windowing
 *   Controls draft: `fullscreen`, `maximized`, `minimized` or `normal`.
 *   Only in script: stylesheets' @media don't know it.
 * - `screenX`/`screenLeft`, `screenY`/`screenTop`, `outerWidth` and
 *   `outerHeight`: where the window is and its size, frame included.
 * - `screen.availLeft`, `availTop`, `availWidth`, `availHeight`: the work
 *   area of the monitor it's on.
 *
 * Until the hello, each answers as the page's own.
 */
export function installWindowState(host: WindowStateHost): void {
  // Electron defines some of these on a webview's document itself, and not
  // configurably (visibilityState and hidden); those stay Electron's.
  const get = (target: object, name: string, value: () => unknown): boolean => {
    if (Object.getOwnPropertyDescriptor(target, name)?.configurable === false) return false;
    Object.defineProperty(target, name, { get: value, configurable: true, enumerable: true });
    return true;
  };
  const native = (target: object, name: string): (() => unknown) => {
    for (let o: object | null = target; o; o = Object.getPrototypeOf(o)) {
      const getter = Object.getOwnPropertyDescriptor(o, name)?.get;
      if (getter) return () => getter.call(target);
    }
    return () => undefined;
  };

  // Place and size.
  const sized = () => {
    const s = host.state();
    return s && s.bounds.width > 0 ? s : null;
  };
  for (const [name, read] of [
    ['screenX', (s: WindowState) => s.bounds.x],
    ['screenLeft', (s: WindowState) => s.bounds.x],
    ['screenY', (s: WindowState) => s.bounds.y],
    ['screenTop', (s: WindowState) => s.bounds.y],
    ['outerWidth', (s: WindowState) => s.bounds.width],
    ['outerHeight', (s: WindowState) => s.bounds.height],
  ] as const) {
    const own = native(window, name);
    get(window, name, () => {
      const s = sized();
      return s ? read(s) : own();
    });
  }
  for (const [name, read] of [
    ['availLeft', (s: WindowState) => s.workArea.x],
    ['availTop', (s: WindowState) => s.workArea.y],
    ['availWidth', (s: WindowState) => s.workArea.width],
    ['availHeight', (s: WindowState) => s.workArea.height],
  ] as const) {
    const own = native(screen, name);
    get(screen, name, () => {
      const s = sized();
      return s && s.workArea.width > 0 ? read(s) : own();
    });
  }

  // Focus.
  const ownHasFocus = Document.prototype.hasFocus;
  let focused: boolean | null = null;
  Object.defineProperty(document, 'hasFocus', {
    value: () => focused ?? ownHasFocus.call(document),
    configurable: true,
    writable: true,
  });
  const holdBack = (e: Event) => {
    if (e.isTrusted && e.target === window && focused !== null) e.stopImmediatePropagation();
  };
  window.addEventListener('focus', holdBack, true);
  window.addEventListener('blur', holdBack, true);

  // Visibility.
  const ownVisibility = native(document, 'visibilityState');
  let shown = true;
  const visibility = (): DocumentVisibilityState => (shown && ownVisibility() !== 'hidden' ? 'visible' : 'hidden');
  const ownsVisibility = get(document, 'visibilityState', visibility) && get(document, 'hidden', () => visibility() === 'hidden');
  let lastVisibility = visibility();
  if (ownsVisibility) {
    document.addEventListener(
      'visibilitychange',
      (e) => {
        if (!e.isTrusted) return;
        const now = visibility();
        if (now === lastVisibility) e.stopImmediatePropagation();
        lastVisibility = now;
      },
      true,
    );
  }

  // Display state.
  const displayState = () => {
    const s = host.state();
    if (document.fullscreenElement || s?.fullscreen) return 'fullscreen';
    if (s?.minimized) return 'minimized';
    return s?.maximized ? 'maximized' : 'normal';
  };
  const queries = new Set<WeakRef<DisplayStateQuery>>();
  class DisplayStateQuery extends EventTarget {
    onchange: ((this: MediaQueryList, e: MediaQueryListEvent) => unknown) | null = null;
    private last: boolean;
    constructor(
      readonly media: string,
      private readonly test: () => boolean,
    ) {
      super();
      this.last = test();
      queries.add(new WeakRef(this));
    }
    get matches(): boolean {
      return this.test();
    }
    addListener(cb: ((e: MediaQueryListEvent) => void) | null): void {
      if (cb) this.addEventListener('change', cb as EventListener);
    }
    removeListener(cb: ((e: MediaQueryListEvent) => void) | null): void {
      if (cb) this.removeEventListener('change', cb as EventListener);
    }
    /** @internal */
    update(): void {
      const now = this.test();
      if (now === this.last) return;
      this.last = now;
      const event = new MediaQueryListEvent('change', { matches: now, media: this.media });
      this.dispatchEvent(event);
      this.onchange?.call(this as unknown as MediaQueryList, event);
    }
  }
  const ownMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList => {
      const m = DISPLAY_STATE.exec(String(query));
      if (!m) return ownMatchMedia.call(window, query);
      const want = m[2].toLowerCase();
      const negate = !!m[1];
      return new DisplayStateQuery(`${negate ? 'not ' : ''}(display-state: ${want})`, () => (displayState() === want) !== negate) as unknown as MediaQueryList;
    },
  });
  const updateQueries = () => {
    for (const ref of queries) {
      const q = ref.deref();
      if (q) q.update();
      else queries.delete(ref);
    }
  };
  document.addEventListener('fullscreenchange', updateQueries);

  host.onChange(() => {
    const s = host.state();
    if (!s) return;
    const wasFocused = focused;
    focused = s.focused;
    if (wasFocused !== null && wasFocused !== focused) window.dispatchEvent(new FocusEvent(focused ? 'focus' : 'blur'));
    shown = s.visible;
    const now = visibility();
    if (ownsVisibility && now !== lastVisibility) {
      lastVisibility = now;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    }
    updateQueries();
  });
}

// ---------------------------------------------------------------------------
// File System Access and Launch Handling
// ---------------------------------------------------------------------------

/**
 * A file the desktop granted the app, as the runtime holds it: what crosses
 * the port, and the calls on it. Apps see it only as the web handle over it.
 */
export interface Grant {
  /**
   * The desktop's id for it on the window's port. A handle read back from
   * IndexedDB gets its grant back from the desktop first, and rejects with
   * `NotFoundError` when the file is gone or the grant revoked.
   */
  id(): Promise<string>;
  /** The token the desktop keeps the grant under, once it's been stored. */
  token?: string;
  readonly kind: 'file' | 'directory';
  readonly name: string;
  /** Stable for the same file within the app. */
  readonly key: string;
  readonly path: string;
  readonly writable: boolean;
  getFile(): Promise<File>;
  write(data: Blob | ArrayBuffer | ArrayBufferView | string): Promise<void>;
  entries(): Promise<Grant[]>;
}

const abort = () => new DOMException('The user aborted a request.', 'AbortError');
const notAllowed = (what: string) => new DOMException(`${what} isn't allowed here.`, 'NotAllowedError');

/** The grants behind the web handles. */
const grants = new WeakMap<object, Grant>();
/** The grants behind the Files read from them. */
const readFiles = new WeakMap<File, Grant>();

/** The grant behind a handle from the runtime, or null for anything else. */
export function grantOf(handle: unknown): Grant | null {
  return handle && typeof handle === 'object' ? (grants.get(handle) ?? null) : null;
}

type WriteChunk = BufferSource | Blob | string;
type WriteParams =
  | { type: 'write'; position?: number; data: WriteChunk }
  | { type: 'seek'; position: number }
  | { type: 'truncate'; size: number };

/**
 * A FileSystemWritableFileStream over a grant: writes gather here and the
 * file is replaced on close, as the web's swap file is.
 */
function writableStream(grant: Grant, initial: Uint8Array): WritableStream & {
  write(data: WriteChunk | WriteParams): Promise<void>;
  seek(position: number): Promise<void>;
  truncate(size: number): Promise<void>;
} {
  let bytes = initial;
  let position = 0;
  const resize = (size: number) => {
    const next = new Uint8Array(size);
    next.set(bytes.subarray(0, Math.min(size, bytes.length)));
    bytes = next;
  };
  const apply = async (chunk: WriteChunk | WriteParams) => {
    const params: WriteParams =
      chunk && typeof chunk === 'object' && 'type' in chunk && !(chunk instanceof Blob) ? chunk : { type: 'write', data: chunk as WriteChunk };
    if (params.type === 'seek') {
      position = params.position;
      return;
    }
    if (params.type === 'truncate') {
      resize(params.size);
      position = Math.min(position, params.size);
      return;
    }
    if (params.position !== undefined) position = params.position;
    const data = params.data;
    const add =
      typeof data === 'string'
        ? new TextEncoder().encode(data)
        : data instanceof Blob
          ? new Uint8Array(await data.arrayBuffer())
          : ArrayBuffer.isView(data)
            ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
            : new Uint8Array(data);
    if (position + add.length > bytes.length) resize(position + add.length);
    bytes.set(add, position);
    position += add.length;
  };
  const stream = new WritableStream<WriteChunk | WriteParams>({
    write: apply,
    close: () => grant.write(bytes),
  });
  const writeVia = (chunk: WriteChunk | WriteParams) => {
    const writer = stream.getWriter();
    return writer.write(chunk).finally(() => writer.releaseLock());
  };
  return Object.assign(stream, {
    write: writeVia,
    seek: (p: number) => writeVia({ type: 'seek', position: p }),
    truncate: (size: number) => writeVia({ type: 'truncate', size }),
  });
}

/**
 * A handle's permission: what it was granted is all it has. One read back
 * from IndexedDB has it while the desktop still keeps it (the file is there).
 */
async function permission(grant: Grant, descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState> {
  if (descriptor?.mode === 'readwrite' && !grant.writable) return 'denied';
  return grant.id().then(
    () => 'granted',
    () => 'denied',
  );
}


/**
 * A handle's `kind` and `name`, as its own: the web's prototype, under ours,
 * has them as getters that only its own handles answer.
 */
function own(target: object, grant: Grant): void {
  Object.defineProperties(target, {
    kind: { value: grant.kind, enumerable: true },
    name: { value: grant.name, enumerable: true },
  });
  grants.set(target, grant);
}

class Handle {
  declare readonly kind: 'file' | 'directory';
  declare readonly name: string;
  constructor(grant: Grant) {
    own(this, grant);
  }
  protected get grant(): Grant {
    return grants.get(this)!;
  }
  async isSameEntry(other: unknown): Promise<boolean> {
    return grantOf(other)?.key === this.grant.key;
  }
  async queryPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState> {
    return permission(this.grant, descriptor);
  }
  async requestPermission(descriptor?: { mode?: 'read' | 'readwrite' }): Promise<PermissionState> {
    return permission(this.grant, descriptor);
  }
}

class WebFileHandle extends Handle {
  async getFile(): Promise<File> {
    const file = await this.grant.getFile();
    readFiles.set(file, this.grant);
    return file;
  }
  async createWritable(options?: { keepExistingData?: boolean }): Promise<ReturnType<typeof writableStream>> {
    if (!this.grant.writable) throw notAllowed('Writing to this file');
    const initial = options?.keepExistingData ? new Uint8Array(await (await this.grant.getFile()).arrayBuffer()) : new Uint8Array();
    return writableStream(this.grant, initial);
  }
}

class WebDirectoryHandle extends Handle {
  private async list(): Promise<(WebFileHandle | WebDirectoryHandle)[]> {
    return (await this.grant.entries()).map(toWebHandle);
  }
  async *entries(): AsyncGenerator<[string, WebFileHandle | WebDirectoryHandle]> {
    for (const handle of await this.list()) yield [handle.name, handle];
  }
  async *keys(): AsyncGenerator<string> {
    for (const handle of await this.list()) yield handle.name;
  }
  async *values(): AsyncGenerator<WebFileHandle | WebDirectoryHandle> {
    yield* await this.list();
  }
  [Symbol.asyncIterator](): AsyncGenerator<[string, WebFileHandle | WebDirectoryHandle]> {
    return this.entries();
  }
  private async child(name: string, kind: 'file' | 'directory', options?: { create?: boolean }) {
    const found = (await this.list()).find((h) => h.name === name);
    if (found && found.kind !== kind) throw new DOMException(`${name} isn't a ${kind}.`, 'TypeMismatchError');
    if (found) return found;
    if (options?.create) throw notAllowed('Creating files in a folder');
    throw new DOMException(`${name} wasn't found.`, 'NotFoundError');
  }
  getFileHandle(name: string, options?: { create?: boolean }): Promise<WebFileHandle> {
    return this.child(name, 'file', options) as Promise<WebFileHandle>;
  }
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<WebDirectoryHandle> {
    return this.child(name, 'directory', options) as Promise<WebDirectoryHandle>;
  }
  async removeEntry(): Promise<void> {
    throw notAllowed('Removing files from a folder');
  }
  async resolve(possibleDescendant: unknown): Promise<string[] | null> {
    const other = grantOf(possibleDescendant);
    const root = this.grant.path.replace(/\/+$/, '');
    if (!other || !other.path.startsWith(`${root}/`)) return other?.key === this.grant.key ? [] : null;
    return other.path.slice(root.length + 1).split('/');
  }
}

/**
 * Put a handle class over the web's, so `instanceof FileSystemFileHandle`
 * (and `FileSystemHandle`) holds: its prototype, then Handle's methods, then
 * the web's prototype, whose own methods answer only the browser's handles.
 */
function inherit(cls: { prototype: object }, native: string): void {
  const base = (globalThis as unknown as Record<string, { prototype: object } | undefined>)[native];
  if (!base) return;
  const { constructor: _, ...methods } = Object.getOwnPropertyDescriptors(Handle.prototype);
  Object.setPrototypeOf(cls.prototype, Object.create(base.prototype, methods));
}

/** The web's handle over a grant: a FileSystemFileHandle or FileSystemDirectoryHandle. */
export function toWebHandle(grant: Grant): WebFileHandle | WebDirectoryHandle {
  return grant.kind === 'directory' ? new WebDirectoryHandle(grant) : new WebFileHandle(grant);
}

const NAMED_FOLDERS = ['documents', 'pictures', 'music', 'videos', 'downloads'] as const;
type NamedFolder = (typeof NAMED_FOLDERS)[number];

/** A picker's `startIn`, as the desktop takes it. */
export function pickerStart(startIn: unknown): { startIn?: NamedFolder; startInHandle?: Grant } {
  if (typeof startIn === 'string') return (NAMED_FOLDERS as readonly string[]).includes(startIn) ? { startIn: startIn as NamedFolder } : {};
  const grant = grantOf(startIn);
  return grant ? { startInHandle: grant } : {};
}

function pickerTypes(types: PickerOptions['types']): FileTypeFilter[] | undefined {
  const filters = (types ?? []).map((t) => ({
    description: t.description ?? '',
    extensions: Object.values(t.accept ?? {})
      .flat()
      .map((e) => (e.startsWith('.') ? e : `.${e}`)),
  }));
  return filters.length ? filters : undefined;
}

export interface PickerHost {
  open(options: OpenFileOptions & { startInHandle?: Grant }): Promise<Grant[]>;
  save(options: SaveFileOptions & { startInHandle?: Grant }): Promise<Grant | null>;
}

/**
 * The web's file pickers, as Din's: `showOpenFilePicker`,
 * `showSaveFilePicker` and `showDirectoryPicker` open Din's dialogs and
 * resolve with handles over what was chosen, or reject with an
 * `AbortError` when it's cancelled. Din's `title` and `confirmLabel` come
 * along, and `mode: 'read'` picks files the app won't write back.
 */
export function installFilePickers(host: PickerHost): void {
  inherit(WebFileHandle, 'FileSystemFileHandle');
  inherit(WebDirectoryHandle, 'FileSystemDirectoryHandle');
  const define = <O>(name: string, value: (options?: O) => Promise<unknown>) =>
    Object.defineProperty(window, name, { value, writable: true, configurable: true });

  define<OpenFilePickerOptions>('showOpenFilePicker', async (options = {}) => {
    const chosen = await host.open({
      title: options.title,
      multiple: options.multiple,
      writable: options.mode !== 'read',
      confirmLabel: options.confirmLabel,
      types: pickerTypes(options.types),
      ...pickerStart(options.startIn),
    });
    if (!chosen.length) throw abort();
    return chosen.map(toWebHandle);
  });
  define<SaveFilePickerOptions>('showSaveFilePicker', async (options = {}) => {
    const chosen = await host.save({
      title: options.title,
      suggestedName: options.suggestedName,
      types: pickerTypes(options.types),
      ...pickerStart(options.startIn),
    });
    if (!chosen) throw abort();
    return toWebHandle(chosen);
  });
  define<DirectoryPickerOptions>('showDirectoryPicker', async (options = {}) => {
    const [chosen] = await host.open({
      title: options.title,
      directory: true,
      writable: options.mode === 'readwrite',
      confirmLabel: options.confirmLabel,
      ...pickerStart(options.startIn),
    });
    if (!chosen) throw abort();
    return toWebHandle(chosen);
  });
}

/** Hear when something else changes or removes the file behind a grant. */
export type WatchHost = (grant: Grant, cb: (change: 'modified' | 'removed') => void) => Unsubscribe;

/**
 * The File System Observer API's `FileSystemObserver`, over Din's watches:
 * each observed handle's changes come to the callback as records, with the
 * handle itself as both root and changed handle (`modified`, or
 * `disappeared` when it's removed).
 */
export function installFileSystemObserver(watch: WatchHost): void {
  class DinFileSystemObserver {
    private readonly callback: (records: object[], observer: DinFileSystemObserver) => void;
    private readonly watches = new Map<string, Unsubscribe>();
    constructor(callback: (records: object[], observer: DinFileSystemObserver) => void) {
      if (typeof callback !== 'function') throw new TypeError('FileSystemObserver needs a callback');
      this.callback = callback;
    }
    async observe(handle: FileSystemHandle): Promise<void> {
      const grant = grantOf(handle);
      if (!grant) throw new DOMException('That handle can’t be observed here.', 'NotFoundError');
      if (this.watches.has(grant.key)) return;
      this.watches.set(
        grant.key,
        watch(grant, (change) => {
          const record = {
            root: handle,
            changedHandle: handle,
            relativePathComponents: [],
            relativePathMovedFrom: null,
            type: change === 'removed' ? 'disappeared' : 'modified',
          };
          try {
            this.callback([record], this);
          } catch (e) {
            console.error('din: FileSystemObserver callback threw:', e);
          }
        }),
      );
    }
    unobserve(handle: FileSystemHandle): void {
      const key = grantOf(handle)?.key;
      if (key === undefined) return;
      this.watches.get(key)?.();
      this.watches.delete(key);
    }
    disconnect(): void {
      for (const stop of this.watches.values()) stop();
      this.watches.clear();
    }
  }
  Object.defineProperty(window, 'FileSystemObserver', { value: DinFileSystemObserver, writable: true, configurable: true });
}

/**
 * Launch Handling's `window.launchQueue`: the consumer hears this window's
 * launch, with its URL (the launch parameters in the query) and the files
 * it was opened with, and each launch after it (a single-instance app
 * opened again, a Dock shortcut). Launches that come before there's a
 * consumer wait for it.
 */
export function installLaunchQueue(): (url: string, files: Grant[]) => void {
  const queued: LaunchParams[] = [];
  let consumer: ((params: LaunchParams) => void) | null = null;
  Object.defineProperty(window, 'launchQueue', {
    configurable: true,
    value: {
      setConsumer(cb: (params: LaunchParams) => void) {
        consumer = cb;
        for (const params of queued.splice(0)) cb(params);
      },
    },
  });
  return (url, files) => {
    const params: LaunchParams = { targetURL: url, files: files.map(toWebHandle) };
    if (consumer) consumer(params);
    else queued.push(params);
  };
}

interface Navigation {
  updateCurrentEntry(options: { state: unknown }): void;
}

/**
 * What a window keeps for Din to reopen it with is its Navigation API
 * state: each `navigation.updateCurrentEntry({ state })` is passed on to
 * the desktop as well. Returns how the runtime puts back a window's saved
 * state, before its launch reaches `launchQueue`.
 */
export function installSavedState(save: (state: unknown) => void): (state: unknown) => void {
  const navigation = (globalThis as { navigation?: Navigation }).navigation;
  if (!navigation) return () => {};
  const proto = Object.getPrototypeOf(navigation) as Navigation;
  const update = proto.updateCurrentEntry;
  Object.defineProperty(proto, 'updateCurrentEntry', {
    configurable: true,
    writable: true,
    value: function (this: Navigation, options: { state: unknown }) {
      update.call(this, options);
      save(options?.state ?? null);
    },
  });
  return (state) => update.call(navigation, { state });
}

// ---------------------------------------------------------------------------
// Files dragged between apps
// ---------------------------------------------------------------------------

/** The MIME type a Din drag carries its token under (DRAG_MIME in src/sdk/index.ts). */
const DRAG_TYPE = 'application/x-din-drag';

/** A `file` item standing for one of Din's files, its bytes reached through the handle. */
function handleItem(handle: () => Promise<FileSystemHandle | null>): DataTransferItem {
  return Object.create(DataTransferItem.prototype, {
    kind: { value: 'file', enumerable: true },
    type: { value: '', enumerable: true },
    getAsFile: { value: () => null },
    getAsString: { value: () => {} },
    getAsFileSystemHandle: { value: handle },
    webkitGetAsEntry: { value: () => null },
  }) as DataTransferItem;
}

/**
 * A DataTransfer that is `dt` with `extra` items after its own (and `Files`
 * in its `types`, unless `keepTypes`), whose `items.add` tries `add` first.
 */
function withItems(
  dt: DataTransfer,
  extra: DataTransferItem[],
  options: {
    keepTypes?: boolean;
    add?: (data: unknown) => DataTransferItem | undefined;
    /** The DataTransfer's own methods, replaced. */
    methods?: Partial<Record<'setData' | 'setDragImage', (...args: never[]) => void>>;
  } = {},
): DataTransfer {
  const own = dt.items;
  const ownAdd = own.add.bind(own) as (...args: unknown[]) => DataTransferItem | null;
  const items = [...Array.from(own), ...extra];
  const list = Object.setPrototypeOf(items, DataTransferItemList.prototype) as DataTransferItemList;
  Object.defineProperties(list, {
    add: { value: (...args: unknown[]) => options.add?.(args[0]) ?? ownAdd(...args) },
    remove: { value: own.remove.bind(own) },
    clear: { value: own.clear.bind(own) },
  });
  const ownTypes = options.keepTypes || extra.length === 0 || dt.types.includes('Files');
  const types = ownTypes ? null : Object.freeze([...dt.types, 'Files']);
  return new Proxy(dt, {
    get(target, key) {
      if (key === 'items') return list;
      if (key === 'types') return types ?? target.types;
      if (typeof key === 'string' && options.methods && Object.hasOwn(options.methods, key)) {
        return options.methods[key as keyof typeof options.methods];
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
}

export interface DroppedFilesHost {
  /** The drag going on, as the desktop said. */
  drag(): { kind: 'files'; count: number } | null;
  /** Trade a drag's token for handles to its files. */
  accept(token: string, operation: 'copy' | 'move' | 'link'): Promise<FileSystemHandle[]>;
}

/**
 * A drop of files dragged from another app, as the web has a drop of files:
 * its DataTransfer's `items` hold one `file` item for each, whose
 * `getAsFileSystemHandle()` (from File System Access) resolves with a handle
 * to it. Nothing is taken until one is asked for; the first trades the
 * drag's token with the desktop for grants to them all, as the drop's
 * `dropEffect` (`copy`, `move` or `link`) says. `getAsFile()` gives null:
 * the bytes come through the handle. Runs in the capture phase on the
 * window, before the page's own listeners, React's included.
 */
export function installDroppedFiles(host: DroppedFilesHost): void {
  window.addEventListener(
    'drop',
    (e) => {
      const dt = e.dataTransfer;
      const token = dt?.getData(DRAG_TYPE);
      const drag = host.drag();
      if (!dt || !token || drag?.kind !== 'files') return;
      const effect = dt.dropEffect;
      const operation = effect === 'move' || effect === 'link' ? effect : 'copy';
      let taken: Promise<FileSystemHandle[]> | null = null;
      const take = () => (taken ??= host.accept(token, operation));
      const extra = Array.from({ length: drag.count }, (_, i) => handleItem(() => take().then((list) => list[i] ?? null)));
      const transfer = withItems(dt, extra, { keepTypes: true });
      Object.defineProperty(e, 'dataTransfer', { value: transfer, configurable: true });
    },
    true,
  );
}

/** What dragging files out of the app needs from the desktop. */
export interface DraggedFilesHost {
  /** Whether the app reaches files by path (`fs`, or a scoped grant), so a `text/uri-list` of them drags them. */
  byPath(): boolean;
  /** Register a drag of these files under its token, with the label the desktop shows under the pointer. */
  start(token: string, files: { grants: Grant[] } | { paths: string[] }, label: string): Promise<void>;
  /** The drag ended, as the source's `dragend` said. */
  finish(token: string, dropEffect: DataTransfer['dropEffect'], at: { x: number; y: number }): void;
}

/** The paths a `text/uri-list` names, when every URL in it is a local `file:` URL; else null. */
function filePaths(list: string): string[] | null {
  const lines = list.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  const paths: string[] = [];
  for (const line of lines) {
    let url: URL;
    try {
      url = new URL(line);
    } catch {
      return null;
    }
    if (url.protocol !== 'file:' || (url.host !== '' && url.host !== 'localhost')) return null;
    paths.push(decodeURIComponent(url.pathname));
  }
  return paths.length ? paths : null;
}

/**
 * Files dragged out of the app, as a `copy` puts them on the clipboard: in
 * `dragstart`, `dataTransfer.items.add()` takes one of Din's handles (or a
 * `File` read from one), and in an app that reaches files by path,
 * `setData('text/uri-list', …)` of `file:` URLs drags those files, as a
 * native file manager's drag does. Either makes it a drag of files the
 * desktop brokers: the DataTransfer gets the drag's token, the names as
 * `text/plain` unless the page set its own, and an empty drag image (one
 * set in a guest never reaches the screen, so the desktop draws the label:
 * the name, or "3 items"). Where it went, the source's `dragend` says.
 */
export function installDraggedFiles(host: DraggedFilesHost): void {
  window.addEventListener(
    'dragstart',
    (e) => {
      const dt = e.dataTransfer;
      if (!dt) return;
      const grants: Grant[] = [];
      let paths: string[] = [];
      let token: string | null = null;
      let ownText = false;
      const names = () => (grants.length ? grants.map((g) => g.name) : paths.map((p) => p.slice(p.lastIndexOf('/') + 1) || p));
      const text = () => {
        if (!ownText) dt.setData('text/plain', (grants.length ? grants.map((g) => g.name) : paths).join('\n'));
      };
      const begin = () => {
        text();
        if (token) return;
        const t = (token = crypto.randomUUID());
        dt.setData(DRAG_TYPE, t);
        if (dt.effectAllowed === 'uninitialized') dt.effectAllowed = 'copyMove';
        const blank = document.createElement('div');
        blank.style.cssText = 'position:fixed;top:-10px;left:-10px;width:1px;height:1px;opacity:0';
        document.body.appendChild(blank);
        dt.setDragImage(blank, 0, 0);
        requestAnimationFrame(() => blank.remove());
        // Registered once the page's dragstart listeners have all had their turn.
        const registered = new Promise((r) => setTimeout(r, 0))
          .then(() => {
            const list = names();
            return host.start(t, grants.length ? { grants } : { paths }, list.length === 1 ? list[0] : `${list.length} items`);
          })
          .catch((error: unknown) => console.warn('din: drag:', error));
        e.target?.addEventListener(
          'dragend',
          (end) => {
            const ev = end as DragEvent;
            const at = { x: ev.clientX, y: ev.clientY };
            void registered.then(() => host.finish(t, ev.dataTransfer?.dropEffect ?? 'none', at));
          },
          { once: true },
        );
      };
      const add = (data: unknown) => {
        const grant = grantOf(data) ?? (data instanceof File ? (readFiles.get(data) ?? null) : null);
        if (!grant) return undefined;
        grants.push(grant);
        begin();
        const handle = toWebHandle(grant) as unknown as FileSystemHandle;
        return handleItem(() => Promise.resolve(handle));
      };
      const setData = (format: string, data: string) => {
        const type = String(format).toLowerCase();
        if (type === 'text/plain' || type === 'text') ownText = true;
        dt.setData(format, data);
        if (type !== 'text/uri-list' || !host.byPath()) return;
        const named = filePaths(String(data));
        if (!named) return;
        paths = named;
        begin();
      };
      const setDragImage = (image: Element, x: number, y: number) => {
        if (!token) dt.setDragImage(image, x, y);
      };
      const transfer = withItems(dt, [], { keepTypes: true, add, methods: { setData, setDragImage } });
      Object.defineProperty(e, 'dataTransfer', { value: transfer, configurable: true });
    },
    true,
  );
}

// ---------------------------------------------------------------------------
// Files cut, copied and pasted
// ---------------------------------------------------------------------------

export interface ClipboardFilesHost {
  /** How many files are on Din's clipboard (0 for none), as the desktop last said. */
  count(): number;
  /** Handles to them, granted for this paste. */
  read(): Promise<FileSystemHandle[]>;
  /** Put the files behind these grants on Din's clipboard, cut or copied. */
  write(files: Grant[], cut: boolean): void;
}

/**
 * Files on Din's clipboard, through the web's clipboard events. A `paste`
 * while some are there finds a `file` item for each in its `clipboardData`
 * (and `Files` in its `types`), whose `getAsFileSystemHandle()` resolves
 * with a handle to it, as a drop's does; nothing is granted until one is
 * asked for. In a `copy` or `cut`, `clipboardData.items.add()` takes one of
 * Din's handles (a folder too), or a `File` read from one, and puts the
 * file on Din's clipboard, cut or copied as the event was. Both run in the
 * capture phase on the window, before the page's own listeners.
 */
export function installClipboardFiles(host: ClipboardFilesHost): void {
  window.addEventListener(
    'paste',
    (e) => {
      const dt = e.clipboardData;
      const count = host.count();
      if (!dt || count === 0) return;
      let taken: Promise<FileSystemHandle[]> | null = null;
      const take = () => (taken ??= host.read());
      const extra = Array.from({ length: count }, (_, i) => handleItem(() => take().then((list) => list[i] ?? null)));
      Object.defineProperty(e, 'clipboardData', { value: withItems(dt, extra), configurable: true });
    },
    true,
  );
  const onCopy = (e: ClipboardEvent) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const put: Grant[] = [];
    const add = (data: unknown) => {
      const grant = grantOf(data) ?? (data instanceof File ? (readFiles.get(data) ?? null) : null);
      if (!grant) return undefined;
      put.push(grant);
      host.write([...put], e.type === 'cut');
      const handle = toWebHandle(grant) as unknown as FileSystemHandle;
      return handleItem(() => Promise.resolve(handle));
    };
    Object.defineProperty(e, 'clipboardData', { value: withItems(dt, [], { add }), configurable: true });
  };
  window.addEventListener('copy', onCopy, true);
  window.addEventListener('cut', onCopy, true);
}

// ---------------------------------------------------------------------------
// Speech to text
// ---------------------------------------------------------------------------

export type SpeechEvent = { id: number } & (
  /**
   * What was said, as result `index` (0 if absent): `final` false for
   * what's heard so far, which the next result at that index replaces.
   */
  | { event: 'result'; index?: number; text: string; final?: boolean }
  | { event: 'speechstart' | 'speechend' }
  | { event: 'error'; error: string; message: string }
  | { event: 'end' }
);

export interface SpeechHost {
  /** Whether this computer can take dictation. */
  available(): Promise<boolean>;
  /** Start session `id`, whose events name it: with `interim`, results that aren't final as it goes; `lang`, '' for none. */
  start(id: number, options: { continuous: boolean; interim: boolean; lang: string }): Promise<void>;
  stop(): void;
  abort(): void;
  onEvent(cb: (event: SpeechEvent) => void): Unsubscribe;
}

type SpeechHandler = ((this: unknown, event: Event) => unknown) | null;

/**
 * The Web Speech API's `SpeechRecognition` (and `webkitSpeechRecognition`)
 * over Din's dictation, which listens through the desktop and transcribes on
 * this computer. A final result for each stretch of speech (a sentence or
 * so, at the next index), then `end`; with `interimResults`, results that
 * aren't final before each, its words so far, at the index it'll have. `start()`
 * while one is going throws `InvalidStateError`, as the web's does. The
 * draft's `SpeechRecognition.available()` answers `available` or
 * `unavailable`.
 */
export function installSpeechRecognition(host: SpeechHost): void {
  let active: DinSpeechRecognition | null = null;
  let nextId = 1;
  host.onEvent((e) => {
    if (active?.session === e.id) active.hear(e);
  });

  const list = <T>(items: T[], extra: object = {}) =>
    Object.assign(items, { item: (i: number) => items[i] ?? null }, extra);

  class DinSpeechRecognition extends EventTarget {
    static available(): Promise<'available' | 'unavailable'> {
      return host.available().then((ok) => (ok ? 'available' : 'unavailable'));
    }
    static install(): Promise<boolean> {
      return host.available();
    }
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    processLocally = true;
    grammars: unknown = null;
    onstart: SpeechHandler = null;
    onend: SpeechHandler = null;
    onresult: SpeechHandler = null;
    onerror: SpeechHandler = null;
    onnomatch: SpeechHandler = null;
    onaudiostart: SpeechHandler = null;
    onaudioend: SpeechHandler = null;
    onsoundstart: SpeechHandler = null;
    onsoundend: SpeechHandler = null;
    onspeechstart: SpeechHandler = null;
    onspeechend: SpeechHandler = null;
    private running = false;
    /** This session's results, a stretch of speech each. */
    private results: object[] = [];
    /** @internal The session the desktop is running for it. */
    session = 0;

    start(): void {
      if (this.running) throw new DOMException('Recognition has already started.', 'InvalidStateError');
      this.running = true;
      this.results = [];
      if (active && active !== this) active.abort();
      // The one session Din runs at a time, which the desktop's events are for.
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      active = this;
      const id = (this.session = nextId++);
      host.start(id, { continuous: this.continuous, interim: this.interimResults, lang: String(this.lang ?? '') }).then(
        () => {
          if (active !== this || this.session !== id) return;
          this.fire(new Event('start'));
          this.fire(new Event('audiostart'));
        },
        (error: unknown) => {
          if (active !== this || this.session !== id) return;
          const name = error instanceof Error ? error.name : '';
          const message = error instanceof Error ? error.message : String(error);
          this.hear({ id, event: 'error', error: name === 'NotAllowedError' ? 'not-allowed' : 'service-not-allowed', message });
          this.hear({ id, event: 'end' });
        },
      );
    }
    stop(): void {
      if (active === this) host.stop();
    }
    abort(): void {
      if (active !== this) return;
      host.abort();
      this.hear({ id: this.session, event: 'error', error: 'aborted', message: '' });
      this.hear({ id: this.session, event: 'end' });
    }

    /** @internal */
    hear(e: SpeechEvent): void {
      if (!this.running) return;
      if (e.event === 'speechstart' || e.event === 'speechend') {
        // Din hears sound only as speech: the two come together.
        if (e.event === 'speechstart') this.fire(new Event('soundstart'));
        this.fire(new Event(e.event));
        if (e.event === 'speechend') this.fire(new Event('soundend'));
      } else if (e.event === 'result') {
        const final = e.final !== false;
        if (!final && !this.interimResults) return;
        const index = Math.max(0, Math.min(e.index ?? 0, this.results.length));
        // What was heard there taken back: no event, as the web's never says so.
        if (!final && !e.text) {
          this.results.length = index;
          return;
        }
        const alternative = { transcript: e.text, confidence: final ? 1 : 0 };
        this.results[index] = list([alternative], { isFinal: final });
        this.results.length = index + 1;
        const event = new Event('result');
        Object.defineProperties(event, {
          resultIndex: { value: index, enumerable: true },
          results: { value: list([...this.results]), enumerable: true },
        });
        this.fire(event);
      } else if (e.event === 'error') {
        const event = new Event('error');
        Object.defineProperties(event, {
          error: { value: e.error, enumerable: true },
          message: { value: e.message, enumerable: true },
        });
        this.fire(event);
      } else {
        this.running = false;
        if (active === this) active = null;
        this.fire(new Event('audioend'));
        this.fire(new Event('end'));
      }
    }

    private fire(event: Event): void {
      this.dispatchEvent(event);
      const handler = (this as unknown as Record<string, SpeechHandler>)[`on${event.type}`];
      try {
        handler?.call(this, event);
      } catch (error) {
        console.error('din: SpeechRecognition handler threw:', error);
      }
    }
  }

  for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) {
    Object.defineProperty(window, name, { value: DinSpeechRecognition, writable: true, configurable: true });
  }
}

// ---------------------------------------------------------------------------
// Text to speech
// ---------------------------------------------------------------------------

/** A voice Din speaks in: Kokoro's id for it, a person's name, its language. */
export interface SynthesisVoice {
  id: string;
  name: string;
  lang: string;
}

export type UtteranceEvent = { id: number } & (
  | { event: 'start' | 'end' | 'pause' | 'resume' }
  | { event: 'error'; error: string; message: string }
);

export interface SynthesisHost {
  /** The voices, and the one the user chose (Settings → Assistant). */
  voices(): { voices: SynthesisVoice[]; default: string };
  onVoicesChange(cb: () => void): Unsubscribe;
  /** Queue utterance `id` behind what's being said (anyone's: Din has one voice). */
  speak(id: number, utterance: { text: string; voice: string; rate: number; volume: number }): void;
  /** Take back this window's utterances: the one being said, and those waiting. */
  cancel(): void;
  pause(): void;
  resume(): void;
  onEvent(cb: (event: UtteranceEvent) => void): Unsubscribe;
}

/** The web's limit on an utterance's text. */
const MAX_UTTERANCE = 32_767;

/**
 * The Web Speech API's `speechSynthesis` and `SpeechSynthesisUtterance`
 * over Din's voice, which the desktop speaks in for everyone, one utterance
 * at a time: an app's wait their turn behind the assistant's and other
 * apps', and its cancel() takes back only its own. Voices are Din's
 * (`getVoices()`, all local, the user's choice `default`), and
 * `voiceschanged` comes when they do (the Speech optional feature
 * installed). `pitch` is kept but not heard; `boundary` and `mark` never
 * come, as in many browsers.
 */
export function installSpeechSynthesis(host: SynthesisHost): void {
  let nextId = 1;
  const live = new Map<number, DinUtterance>();
  /** This window's utterances, in the order they'll be said. */
  const mine: DinUtterance[] = [];
  let paused = false;

  class DinVoice {
    readonly voiceURI: string;
    readonly name: string;
    readonly lang: string;
    readonly localService = true;
    readonly default: boolean;
    constructor(v: SynthesisVoice, isDefault: boolean) {
      this.voiceURI = `din:${v.id}`;
      this.name = v.name;
      this.lang = v.lang;
      this.default = isDefault;
    }
  }
  const voiceIds = new WeakMap<object, string>();
  let voices: DinVoice[] = [];
  const readVoices = () => {
    const { voices: list, default: chosen } = host.voices();
    voices = list.map((v) => {
      const voice = new DinVoice(v, v.id === chosen);
      voiceIds.set(voice, v.id);
      return voice;
    });
  };
  readVoices();
  /**
   * Without a voice, the user's if it speaks the utterance's language (or
   * the page's), else the first that does, as near as can be ("en-GB",
   * then "en"); '' for the user's.
   */
  const voiceForLang = (lang: string): string => {
    const want = (lang || document.documentElement.lang || '').toLowerCase();
    if (!want) return '';
    const base = (tag: string) => tag.toLowerCase().split('-')[0];
    const exact = voices.filter((v) => v.lang.toLowerCase() === want);
    const pool = exact.length > 0 ? exact : voices.filter((v) => base(v.lang) === base(want));
    if (pool.length === 0 || pool.some((v) => v.default)) return '';
    return voiceIds.get(pool[0]!) ?? '';
  };

  type Handler = ((this: unknown, event: Event) => unknown) | null;
  const fire = (target: EventTarget, event: Event) => {
    target.dispatchEvent(event);
    const handler = (target as unknown as Record<string, Handler>)[`on${event.type}`];
    try {
      handler?.call(target, event);
    } catch (error) {
      console.error('din: speechSynthesis handler threw:', error);
    }
  };

  class DinUtterance extends EventTarget {
    text: string;
    lang = '';
    voice: DinVoice | null = null;
    volume = 1;
    rate = 1;
    pitch = 1;
    onstart: Handler = null;
    onend: Handler = null;
    onerror: Handler = null;
    onpause: Handler = null;
    onresume: Handler = null;
    onboundary: Handler = null;
    onmark: Handler = null;
    /** @internal When it started being said, for elapsedTime. */
    startedAt = 0;
    constructor(text?: string) {
      super();
      this.text = text === undefined ? '' : String(text);
    }
  }

  const finish = (u: DinUtterance) => {
    const index = mine.indexOf(u);
    if (index >= 0) mine.splice(index, 1);
    for (const [id, x] of live) if (x === u) live.delete(id);
    if (mine.length === 0) paused = false;
  };

  host.onEvent((e) => {
    const u = live.get(e.id);
    if (!u) return;
    const event = new Event(e.event);
    if (e.event === 'start') u.startedAt = performance.now();
    if (e.event === 'end' || e.event === 'error') finish(u);
    Object.defineProperties(event, {
      utterance: { value: u, enumerable: true },
      charIndex: { value: e.event === 'end' ? u.text.length : 0, enumerable: true },
      charLength: { value: 0, enumerable: true },
      elapsedTime: { value: u.startedAt ? performance.now() - u.startedAt : 0, enumerable: true },
      name: { value: '', enumerable: true },
    });
    if (e.event === 'error') Object.defineProperty(event, 'error', { value: e.error, enumerable: true });
    fire(u, event);
  });

  class DinSpeechSynthesis extends EventTarget {
    onvoiceschanged: Handler = null;
    get speaking(): boolean {
      return mine.length > 0;
    }
    get pending(): boolean {
      return mine.length > 1;
    }
    get paused(): boolean {
      return paused;
    }
    getVoices(): DinVoice[] {
      return [...voices];
    }
    speak(utterance: DinUtterance): void {
      if (!(utterance instanceof DinUtterance)) {
        throw new TypeError("Failed to execute 'speak' on 'SpeechSynthesis': parameter 1 is not of type 'SpeechSynthesisUtterance'.");
      }
      const id = nextId++;
      live.set(id, utterance);
      mine.push(utterance);
      const rate = Number(utterance.rate);
      const volume = Number(utterance.volume);
      host.speak(id, {
        text: String(utterance.text ?? '').slice(0, MAX_UTTERANCE),
        voice: utterance.voice ? (voiceIds.get(utterance.voice) ?? '') : voiceForLang(String(utterance.lang ?? '')),
        rate: Number.isFinite(rate) ? Math.min(2, Math.max(0.5, rate)) : 1,
        volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1,
      });
    }
    cancel(): void {
      if (mine.length === 0) return;
      host.cancel();
    }
    pause(): void {
      if (paused || mine.length === 0) return;
      paused = true;
      host.pause();
    }
    resume(): void {
      if (!paused) return;
      paused = false;
      host.resume();
    }
  }

  const synthesis = new DinSpeechSynthesis();
  host.onVoicesChange(() => {
    readVoices();
    fire(synthesis, new Event('voiceschanged'));
  });

  Object.defineProperty(window, 'speechSynthesis', { get: () => synthesis, configurable: true });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: DinUtterance, writable: true, configurable: true });
  Object.defineProperty(window, 'SpeechSynthesisVoice', { value: DinVoice, writable: true, configurable: true });
}

// ---------------------------------------------------------------------------
// Handles kept in IndexedDB
// ---------------------------------------------------------------------------

/** What a handle is stored as: the grant's token with the desktop, and what's known of it without asking. */
export interface StoredHandle {
  __dinFileHandle: 1;
  token: string;
  kind: 'file' | 'directory';
  name: string;
  key: string;
  path: string;
  writable: boolean;
}

function isStoredHandle(value: unknown): value is StoredHandle {
  return !!value && typeof value === 'object' && (value as { __dinFileHandle?: unknown }).__dinFileHandle === 1 && typeof (value as { token?: unknown }).token === 'string';
}

/**
 * A copy of `value` with `swap` applied to everything in it (arrays, plain
 * objects, Maps and Sets, as structured clone goes through them), sharing
 * whatever doesn't change; the value itself when nothing does.
 */
function swapDeep(value: unknown, swap: (v: unknown) => unknown, seen = new Map<object, unknown>()): unknown {
  const swapped = swap(value);
  if (swapped !== value || !value || typeof value !== 'object') return swapped;
  if (seen.has(value)) return seen.get(value);
  seen.set(value, value);
  let out: unknown = value;
  if (Array.isArray(value)) {
    const items = value.map((v) => swapDeep(v, swap, seen));
    if (items.some((v, i) => v !== value[i])) out = items;
  } else if (value instanceof Map) {
    const entries = [...value].map(([k, v]) => [swapDeep(k, swap, seen), swapDeep(v, swap, seen)] as const);
    if (entries.some(([k, v], i) => k !== [...value.keys()][i] || v !== [...value.values()][i])) out = new Map(entries);
  } else if (value instanceof Set) {
    const items = [...value].map((v) => swapDeep(v, swap, seen));
    if (items.some((v, i) => v !== [...value][i])) out = new Set(items);
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const entries = Object.entries(value).map(([k, v]) => [k, swapDeep(v, swap, seen)] as const);
    if (entries.some(([k, v]) => v !== (value as Record<string, unknown>)[k])) out = Object.fromEntries(entries);
  }
  seen.set(value, out);
  return out;
}

export interface StoredHandlesHost {
  /** The token a grant is kept under, asking the desktop to keep it the first time. */
  store(grant: Grant): string;
  /** The grant a stored handle stands for, got back from the desktop when it's first used. */
  restore(stored: StoredHandle): Grant;
}

/**
 * File System Access handles can be kept in IndexedDB, as the web's can, to
 * open again after a restart (a Recent list): a handle put in a store goes in
 * as its grant's token, which the desktop keeps, and comes out as a handle
 * again, which gets its grant back from the desktop when it's first used
 * (`queryPermission()` says whether it can: `denied` once the file is gone).
 */
export function installStoredHandles(host: StoredHandlesHost): void {
  const toStored = (v: unknown): unknown => {
    const grant = grantOf(v);
    if (!grant) return v;
    const stored: StoredHandle = { __dinFileHandle: 1, token: host.store(grant), kind: grant.kind, name: grant.name, key: grant.key, path: grant.path, writable: grant.writable };
    return stored;
  };
  const handles = new Map<string, WebFileHandle | WebDirectoryHandle>();
  const fromStored = (v: unknown): unknown => {
    if (!isStoredHandle(v)) return v;
    let handle = handles.get(v.token);
    if (!handle) handles.set(v.token, (handle = toWebHandle(host.restore(v))));
    return handle;
  };

  for (const name of ['put', 'add'] as const) {
    const original = IDBObjectStore.prototype[name];
    Object.defineProperty(IDBObjectStore.prototype, name, {
      configurable: true,
      writable: true,
      value: function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        return original.call(this, swapDeep(value, toStored), key);
      },
    });
  }
  const update = IDBCursor.prototype.update;
  Object.defineProperty(IDBCursor.prototype, 'update', {
    configurable: true,
    writable: true,
    value: function (this: IDBCursor, value: unknown) {
      return update.call(this, swapDeep(value, toStored));
    },
  });

  // Reads: each result swapped once, so reading it again gives the same objects.
  const read = (proto: object, name: string) => {
    const getter = Object.getOwnPropertyDescriptor(proto, name)?.get;
    if (!getter) return;
    const memo = new WeakMap<object, { raw: unknown; out: unknown }>();
    Object.defineProperty(proto, name, {
      configurable: true,
      enumerable: true,
      get(this: object) {
        const raw: unknown = getter.call(this);
        if (!raw || typeof raw !== 'object' || raw instanceof IDBDatabase || raw instanceof IDBCursor) return raw;
        const known = memo.get(this);
        if (known && known.raw === raw) return known.out;
        const out = swapDeep(raw, fromStored);
        memo.set(this, { raw, out });
        return out;
      },
    });
  };
  read(IDBRequest.prototype, 'result');
  read(IDBCursorWithValue.prototype, 'value');
}

// ---------------------------------------------------------------------------
// The Permissions API
// ---------------------------------------------------------------------------

/** Every permission a manifest can ask for, which `navigator.permissions.query` takes by name. */
const DIN_PERMISSIONS: Record<Permission, true> = {
  nostr: true, fs: true, pty: true, notifications: true, background: true, wallpaper: true, cursor: true,
  assistant: true, 'assistant-sudo': true, indd: true, volumes: true, drive: true, mail: true, phone: true, passwords: true, gpg: true, vms: true, games: true, flasher: true, trezor: true, torrents: true, servers: true,
  capture: true, camera: true, microphone: true, preview: true, 'file-folders': true, features: true, store: true,
  'input-method': true,
};

/** The web's permission names whose powers Din permissions grant (any one of them). */
const WEB_PERMISSIONS: Record<string, Permission[]> = {
  'periodic-background-sync': ['background'],
  camera: ['camera', 'capture'],
  microphone: ['microphone', 'camera', 'capture'],
  'display-capture': ['capture'],
};

export interface PermissionsHost {
  /** Resolves once the desktop has said what the app was granted. */
  ready: Promise<void>;
  has(permission: Permission): boolean;
}

/**
 * The Permissions API's `navigator.permissions.query`, answering from the
 * app's grants: for each of Din's permissions by its own name (`fs`,
 * `cursor`), and for the web's names that one of them grants
 * (`notifications`, `periodic-background-sync`, `camera`, `microphone`,
 * `display-capture`). A grant is the manifest's, so the state is `granted`
 * or `denied`, never `prompt`, and doesn't change while the page lives.
 * Other names go to the browser.
 */
export function installPermissionsQuery(host: PermissionsHost): void {
  const permissions = navigator.permissions as Permissions | undefined;
  if (!permissions) return;
  const query = permissions.query.bind(permissions);
  const Status = (globalThis as { PermissionStatus?: { prototype: object } }).PermissionStatus;
  Object.defineProperty(permissions, 'query', {
    configurable: true,
    writable: true,
    value: async (descriptor: { name: string }) => {
      const name = String(descriptor?.name);
      const din = Object.hasOwn(WEB_PERMISSIONS, name) ? WEB_PERMISSIONS[name]! : Object.hasOwn(DIN_PERMISSIONS, name) ? [name as Permission] : null;
      if (!din) return query(descriptor as PermissionDescriptor);
      await host.ready;
      const status = new EventTarget();
      if (Status) Object.setPrototypeOf(status, Status.prototype);
      Object.defineProperties(status, {
        name: { value: name, enumerable: true },
        state: { value: din.some((p) => host.has(p)) ? 'granted' : 'denied', enumerable: true },
        onchange: { value: null, writable: true, enumerable: true },
      });
      return status as PermissionStatus;
    },
  });
}

/**
 * User-Agent Client Hints' `navigator.userAgentData.mobile`, true on a phone
 * (the host's hello says so: Din Phone, where each app is the phone's whole
 * screen) whatever the engine says of itself, so `mobile` is how an app asks
 * whether it's on a phone. `getHighEntropyValues` and `toJSON` agree, and
 * `formFactors` says `Mobile`. An engine without userAgentData (it's
 * Chromium's) gets one with no brands.
 */
export function installMobile(): void {
  const data: NavigatorUAData =
    navigator.userAgentData ??
    ({
      brands: [],
      mobile: true,
      platform: '',
      getHighEntropyValues: async (hints: string[]): Promise<UADataValues> => ({ brands: [], mobile: true, platform: '', ...(hints.includes('formFactors') ? { formFactors: [] } : {}) }),
      toJSON: () => ({ brands: [], mobile: true, platform: '' }),
    } satisfies NavigatorUAData);
  const high = data.getHighEntropyValues.bind(data);
  const json = data.toJSON.bind(data);
  Object.defineProperties(data, {
    mobile: { get: () => true, configurable: true, enumerable: true },
    getHighEntropyValues: {
      configurable: true,
      writable: true,
      value: async (hints: string[]): Promise<UADataValues> => {
        const values = await high(hints);
        return { ...values, mobile: true, ...(values.formFactors ? { formFactors: ['Mobile'] } : {}) };
      },
    },
    toJSON: { configurable: true, writable: true, value: () => ({ ...json(), mobile: true }) },
  });
  if (!navigator.userAgentData) Object.defineProperty(navigator, 'userAgentData', { value: data, configurable: true, enumerable: true });
}

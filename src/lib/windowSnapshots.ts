/**
 * Minimized windows' snapshots, kept on this device (IndexedDB) so a window
 * that was minimized when Din stopped plays its restore effect the first
 * time it's brought back after Din starts again.
 *
 * Restore plays the picture taken as the window minimized (Window.tsx): a
 * minimized window can't be seen, so it can't be captured then. Kept only in
 * memory, the picture went with Din, and the first restore after a restart
 * warped the live window instead, which lags for a web page and is a stiff
 * four-cornered warp for a native app.
 *
 * Each snapshot is kept under its window's id. Ids are only good for one run,
 * so the snapshots kept last time are read into memory as Din starts, and
 * the store emptied; a window coming back from the saved session
 * (WindowSessionHost, and a native app's window as it maps again) takes its
 * snapshot over under its new id, and whatever isn't taken is let go.
 */

const DB_NAME = 'din-window-snapshots';
const STORE = 'snapshots';

/** The snapshots the last run left, by the window ids of that run. */
let previous: Map<string, Blob> | null = null;
/** Snapshots taken over by this run's windows, by their new ids, until a window asks. */
const adopted = new Map<string, Blob>();
/** The window ids this run has a snapshot kept under. */
const stored = new Set<string>();

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  dbPromise ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
  });
  return dbPromise;
}

/** Run `fn` on the store; resolves once its transaction is done (never rejects). */
async function withStore(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => void): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, mode);
      fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Read in what the last run left and empty the store, once, before this
 * run writes any: this run's window ids may be the same as the last's.
 */
let loaded: Promise<void> | null = null;
function load(): Promise<void> {
  loaded ??= (async () => {
    const found = new Map<string, Blob>();
    await withStore('readwrite', (store) => {
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) {
          store.clear();
          return;
        }
        if (typeof c.key === 'string' && c.value instanceof Blob) found.set(c.key, c.value);
        c.continue();
      };
    });
    previous = found;
  })();
  return loaded;
}

/** Start reading the last run's snapshots in, as Din starts. */
export function loadWindowSnapshots(): void {
  void load();
}

/** A snapshot as a Blob, from the `data:` URL a capture comes as. */
function dataUrlBlob(dataUrl: string): Blob | null {
  const comma = dataUrl.indexOf(',');
  const type = /^data:([^;,]+)/.exec(dataUrl)?.[1];
  if (comma < 0 || !type) return null;
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Keep a minimizing window's snapshot (its capture's `data:` URL) for the next run. */
export function keepWindowSnapshot(windowId: string, dataUrl: string): void {
  void load().then(() => {
    const blob = dataUrlBlob(dataUrl);
    if (!blob) return;
    stored.add(windowId);
    return withStore('readwrite', (store) => store.put(blob, windowId));
  });
}

/** A window was restored or closed: its kept snapshot is no longer wanted. */
export function forgetWindowSnapshot(windowId: string): void {
  adopted.delete(windowId);
  void load().then(() => {
    if (!stored.delete(windowId)) return;
    return withStore('readwrite', (store) => store.delete(windowId));
  });
}

/**
 * A window from the last run is back, as `newId`: its snapshot, if one was
 * kept, is its again (and kept under its new id, should Din stop again
 * before it's restored).
 */
export function adoptWindowSnapshot(oldId: string, newId: string): void {
  void load().then(() => {
    const blob = previous?.get(oldId);
    if (!blob) return;
    previous!.delete(oldId);
    adopted.set(newId, blob);
    stored.add(newId);
    return withStore('readwrite', (store) => store.put(blob, newId));
  });
}

/**
 * The snapshot this window came back with, decoded (an image for the
 * genie's fallback, and a bitmap for the effects), or null if it has none.
 * Waits for the window's adoption, which comes in the same task as it opens.
 */
export async function takeAdoptedSnapshot(windowId: string): Promise<{ image: HTMLImageElement; bitmap: ImageBitmap } | null> {
  await load();
  const blob = adopted.get(windowId);
  if (!blob) return null;
  adopted.delete(windowId);
  try {
    // A data: URL, as a capture's is, since the genie's <img> fallback loads
    // the image's src again (a blob: URL would have to outlive it).
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return { image, bitmap: await createImageBitmap(image) };
  } catch {
    return null;
  }
}

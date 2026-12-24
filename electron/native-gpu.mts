// Zero-copy display of Wayland windows: GPU buffers from din-compositor,
// shown in the shell without a CPU ever touching their pixels.
//
// The compositor renders each window into a ring of dmabufs, or passes on
// the app's own buffer where there's nothing to composite, and sends their
// file descriptors over a Unix socket. Node can't receive descriptors, so
// native/din-fd (a tiny N-API addon) does, and hands them here. Each buffer
// is imported once with Electron's sharedTexture API - which wraps it as a
// Chromium SharedImage in the GPU process - and sent once to the shell
// renderer. From then on a frame is just "window W is in buffer B": the
// shell's preload draws that buffer into the window's canvas, on the GPU.
//
// Measured on the dev box: 0.05 ms per frame here and ~0.3 ms in the shell
// at 1600x900, against ~5.7 MB copied (twice) per frame by the CPU path.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fs from 'node:fs';
import path from 'node:path';
import { app, sharedTexture } from 'electron';

/** What din-fd exports (see native/din-fd/src/lib.rs). */
interface DinFd {
  connect(
    path: string,
    onMessage: (message: { payload: Buffer; fds: number[] }) => void,
    onClose: () => void,
  ): void;
  close(fd: number): void;
  notify(socket: string, state: string): void;
}

let addon: DinFd | null | undefined;

/** The din-fd addon, or null when it isn't built (the CPU path runs then). */
export function dinFd(): DinFd | null {
  if (addon !== undefined) return addon;
  addon = null;
  const candidates = [
    process.env.DIN_FD_ADDON,
    path.join(import.meta.dirname, '..', 'native/din-fd/target/release/libdin_fd.so'),
  ];
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    try {
      const module = { exports: {} as DinFd };
      process.dlopen(module, candidate);
      addon = module.exports;
      break;
    } catch (error) {
      console.error('native-gpu: failed to load din-fd:', error);
    }
  }
  return addon;
}

/**
 * The render node Chromium's GPU process draws on, where it says: on
 * Wayland it's handed the one its compositor uses. Null on X11, or before
 * the GPU process is up.
 */
export function chromiumRenderNode(): string | null {
  for (const metric of app.getAppMetrics()) {
    if (metric.type !== 'GPU') continue;
    try {
      // Chromium rewrites its command line as one space-separated string.
      const args = fs.readFileSync(`/proc/${metric.pid}/cmdline`, 'utf8').split(/[\0 ]/);
      const node = args.find((arg) => arg.startsWith('--render-node-override='))?.split('=')[1];
      if (node && /^\/dev\/dri\/renderD\d+$/.test(node)) return node;
    } catch {
      // gone, or not ours to read
    }
  }
  return null;
}

/** Messages on the buffer socket (see native/din-compositor/src/gpu.rs). */
type BufferMessage =
  | {
      type: 'buffer';
      buffer: number;
      width: number;
      height: number;
      /** A ring buffer is BGRA; an app's own may be RGBA. */
      format: 'bgra' | 'rgba';
      /** One per descriptor, in order. */
      planes: { stride: number; offset: number; size: number }[];
      modifier: string;
    }
  | { type: 'drop'; buffer: number }
  | { type: 'present'; windows: { id: number; buffer: number }[] };

/** The buffers imported here now, by id. */
const imported = new Map<number, Electron.SharedTextureImported>();
let dropWaits: (id: number) => Promise<void>[] = () => [];

/** A buffer the compositor has sent, while it stands (window-mirror.mts shows them too). */
export function gpuBuffer(id: number): Electron.SharedTextureImported | undefined {
  return imported.get(id);
}

/** Called as a buffer is dropped; it's released here once what this returns has settled. */
export function onGpuBufferDrop(waits: (id: number) => Promise<void>[]): void {
  dropWaits = waits;
}

/**
 * Connect to the compositor's buffer socket and relay its buffers and frames
 * to the shell. `shell` returns the shell's WebContents (null while there
 * is none).
 */
export function connectGpuBuffers(socketPath: string, shell: () => Electron.WebContents | null): boolean {
  const fd = dinFd();
  if (!fd) return false;

  /**
   * Each buffer's transfer to the shell, settled once the page holds its
   * own reference. Until then the import here is all that keeps the
   * texture alive, and the page hasn't got it to drop: a buffer an app
   * made and destroyed within a frame or two (every frame of a resize)
   * was released mid-transfer, and the page drew a texture already gone,
   * a white box, and kept it, since its drop had come first.
   */
  const transfers = new Map<number, Promise<void>>();

  /** Hand one imported buffer to the shell; it keeps it until 'drop'. */
  const sendToShell = (id: number, texture: Electron.SharedTextureImported) => {
    const contents = shell();
    if (!contents || contents.isDestroyed()) return;
    const transfer = sharedTexture
      .sendSharedTexture({ frame: contents.mainFrame, importedSharedTexture: texture }, id)
      .catch(() => {
        // The page went away mid-transfer; a reload re-requests everything.
      });
    transfers.set(id, transfer);
    void transfer.then(() => {
      if (transfers.get(id) === transfer) transfers.delete(id);
    });
  };

  /** Let go of a buffer, here and in the shell, once it has reached the shell. */
  const drop = (id: number) => {
    const texture = imported.get(id);
    imported.delete(id);
    const transfer = transfers.get(id);
    transfers.delete(id);
    const release = () => {
      texture?.release();
      const contents = shell();
      if (contents && !contents.isDestroyed()) contents.send('native-display:drop', id);
    };
    const waits = dropWaits(id);
    if (transfer) waits.push(transfer);
    if (waits.length > 0) void Promise.all(waits).then(release);
    else release();
  };

  const onMessage = ({ payload, fds }: { payload: Buffer; fds: number[] }) => {
    let message: BufferMessage;
    try {
      message = JSON.parse(payload.toString('utf8'));
    } catch {
      for (const descriptor of fds) fd.close(descriptor);
      return;
    }
    const contents = shell();
    switch (message.type) {
      case 'buffer': {
        if (fds.length === 0 || fds.length !== message.planes?.length) {
          for (const descriptor of fds) fd.close(descriptor);
          return;
        }
        let texture: Electron.SharedTextureImported;
        try {
          // Chromium takes ownership of the descriptors from here.
          texture = sharedTexture.importSharedTexture({
            textureInfo: {
              pixelFormat: message.format === 'rgba' ? 'rgba' : 'bgra',
              codedSize: { width: message.width, height: message.height },
              // Apps draw in sRGB, like the rest of the page.
              colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
              handle: {
                nativePixmap: {
                  planes: message.planes.map((plane, i) => ({ ...plane, fd: fds[i] })),
                  modifier: message.modifier,
                  supportsZeroCopyWebGpuImport: false,
                },
              },
            },
          });
        } catch (error) {
          console.error('native-gpu: import failed:', error);
          for (const descriptor of fds) fd.close(descriptor);
          return;
        }
        imported.set(message.buffer, texture);
        sendToShell(message.buffer, texture);
        return;
      }
      case 'drop':
        drop(message.buffer);
        return;
      case 'present':
        if (contents && !contents.isDestroyed()) {
          contents.send('native-display:present', message.windows);
        }
        return;
    }
  };

  const onClose = () => {
    for (const [id, texture] of imported) {
      const waits = dropWaits(id);
      const transfer = transfers.get(id);
      if (transfer) waits.push(transfer);
      if (waits.length > 0) void Promise.all(waits).then(() => texture.release());
      else texture.release();
    }
    imported.clear();
    transfers.clear();
  };

  try {
    fd.connect(socketPath, onMessage, onClose);
  } catch (error) {
    console.error('native-gpu:', error);
    return false;
  }
  return true;
}

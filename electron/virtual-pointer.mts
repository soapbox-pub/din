// A pointer for a Wayland compositor with no mouse: a minimal Wayland client
// holding one wlr virtual pointer (zwlr_virtual_pointer_v1), which
// agent-screen.mts moves and clicks with on the Assistant's screen. A
// headless sway has no input devices, so its seat has no pointer and windows
// hear no clicks at all; this one is a device for as long as it's connected.
//
// The client speaks the wire protocol itself: these requests carry only
// numbers, no file descriptors, so Node's own sockets do. Each message is
// the object id (u32), its size in bytes (high 16 bits) with the opcode (low
// 16), then the arguments, little-endian, strings length-prefixed with their
// NUL and padded to four bytes.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import net from 'node:net';
import path from 'node:path';

const DISPLAY = 1;
const REGISTRY = 2;

// wl_display requests and events.
const DISPLAY_SYNC = 0;
const DISPLAY_GET_REGISTRY = 1;
const DISPLAY_ERROR = 0;
// wl_registry.
const REGISTRY_BIND = 0;
const REGISTRY_GLOBAL = 0;
// wl_callback.
const CALLBACK_DONE = 0;
// zwlr_virtual_pointer_manager_v1.
const MANAGER_CREATE = 0;
// zwlr_virtual_pointer_v1.
const POINTER_MOTION_ABSOLUTE = 1;
const POINTER_BUTTON = 2;
const POINTER_FRAME = 4;
const POINTER_AXIS_SOURCE = 5;
const POINTER_AXIS_DISCRETE = 7;

/** Linux's button codes (input-event-codes.h). */
export const BUTTONS = { left: 0x110, right: 0x111, middle: 0x112 } as const;

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0, 0);
  return b;
}

function i32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(value | 0, 0);
  return b;
}

/** wl_fixed: 24.8 fixed point. */
function fixed(value: number): Buffer {
  return i32(Math.round(value * 256));
}

function str(value: string): Buffer {
  const bytes = Buffer.from(`${value}\0`, 'utf8');
  const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
  bytes.copy(padded);
  return Buffer.concat([u32(bytes.length), padded]);
}

export class VirtualPointer {
  private socket: net.Socket;
  private input = Buffer.alloc(0);
  private nextId = 3;
  private pointer = 0;
  private globals = new Map<string, { name: number; version: number }>();
  private callbacks = new Map<number, () => void>();
  private started = Date.now();
  private closed = false;
  /** Heard when the compositor goes, or says the client did wrong. */
  onClose: (() => void) | null = null;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.ingest(chunk));
    socket.on('error', () => this.close());
    socket.on('close', () => this.close());
  }

  /** Connect to a compositor ("wayland-3", or a path) and make the pointer. */
  static async connect(display: string): Promise<VirtualPointer> {
    const file = path.isAbsolute(display) ? display : path.join(process.env.XDG_RUNTIME_DIR ?? '/tmp', display);
    const socket = net.connect(file);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const client = new VirtualPointer(socket);
    client.send(DISPLAY, DISPLAY_GET_REGISTRY, [u32(REGISTRY)]);
    await client.roundtrip();
    const manager = client.globals.get('zwlr_virtual_pointer_manager_v1');
    if (!manager) {
      client.close();
      throw new Error('The compositor has no virtual pointers');
    }
    const managerId = client.nextId++;
    client.send(REGISTRY, REGISTRY_BIND, [
      u32(manager.name),
      str('zwlr_virtual_pointer_manager_v1'),
      u32(1),
      u32(managerId),
    ]);
    client.pointer = client.nextId++;
    // A null seat: the compositor's default.
    client.send(managerId, MANAGER_CREATE, [u32(0), u32(client.pointer)]);
    await client.roundtrip();
    if (client.closed) throw new Error('The compositor refused the pointer');
    return client;
  }

  get alive(): boolean {
    return !this.closed;
  }

  private time(): Buffer {
    return u32(Date.now() - this.started);
  }

  /** Put the pointer at a point of a screen `width` by `height`. */
  moveTo(x: number, y: number, width: number, height: number): void {
    const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
    this.send(this.pointer, POINTER_MOTION_ABSOLUTE, [this.time(), u32(cx), u32(cy), u32(width), u32(height)]);
    this.send(this.pointer, POINTER_FRAME, []);
  }

  button(button: number, pressed: boolean): void {
    this.send(this.pointer, POINTER_BUTTON, [this.time(), u32(button), u32(pressed ? 1 : 0)]);
    this.send(this.pointer, POINTER_FRAME, []);
  }

  /** Notches of the wheel: down (or right) when positive. */
  scroll(notches: number, horizontal = false): void {
    const axis = horizontal ? 1 : 0;
    this.send(this.pointer, POINTER_AXIS_SOURCE, [u32(0)]);
    this.send(this.pointer, POINTER_AXIS_DISCRETE, [this.time(), u32(axis), fixed(15 * notches), i32(notches)]);
    this.send(this.pointer, POINTER_FRAME, []);
  }

  /** Wait until the compositor has handled everything sent so far. */
  roundtrip(): Promise<void> {
    if (this.closed) return Promise.resolve();
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.callbacks.set(id, resolve);
      this.send(DISPLAY, DISPLAY_SYNC, [u32(id)]);
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    for (const resolve of this.callbacks.values()) resolve();
    this.callbacks.clear();
    this.onClose?.();
  }

  private send(id: number, opcode: number, args: Buffer[]): void {
    if (this.closed) return;
    const body = Buffer.concat(args);
    const header = Buffer.concat([u32(id), u32(((8 + body.length) << 16) | opcode)]);
    this.socket.write(Buffer.concat([header, body]));
  }

  private ingest(chunk: Buffer): void {
    this.input = Buffer.concat([this.input, chunk]);
    while (this.input.length >= 8) {
      const id = this.input.readUInt32LE(0);
      const word = this.input.readUInt32LE(4);
      const size = word >>> 16;
      const opcode = word & 0xffff;
      if (size < 8 || this.input.length < size) return;
      const body = this.input.subarray(8, size);
      this.input = this.input.subarray(size);
      this.dispatch(id, opcode, body);
    }
  }

  private dispatch(id: number, opcode: number, body: Buffer): void {
    if (id === DISPLAY && opcode === DISPLAY_ERROR) {
      const length = body.readUInt32LE(8);
      const message = body.subarray(12, 12 + Math.max(0, length - 1)).toString('utf8');
      console.error(`virtual-pointer: the compositor said: ${message}`);
      this.close();
    } else if (id === REGISTRY && opcode === REGISTRY_GLOBAL) {
      const name = body.readUInt32LE(0);
      const length = body.readUInt32LE(4);
      const iface = body.subarray(8, 8 + length - 1).toString('utf8');
      const version = body.readUInt32LE(8 + Math.ceil(length / 4) * 4);
      this.globals.set(iface, { name, version });
    } else if (opcode === CALLBACK_DONE && this.callbacks.has(id)) {
      const resolve = this.callbacks.get(id)!;
      this.callbacks.delete(id);
      resolve();
    }
  }
}

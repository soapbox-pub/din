// Preload for the hidden window that holds Trezors plugged in by USB
// (trezor.mts): WebUSB is a page's, so this page does main's USB for it.
// Its session lets it see Trezors and nothing else, and its page is empty;
// all it does is what main asks: list them, open one, write a 64-byte
// packet, read one, close. It never decides anything about what's sent.

const { ipcRenderer } = require('electron');

/**
 * The part of WebUSB used here (no typings for it in the project).
 * @typedef {{ status: string; data?: DataView }} USBInTransferResult
 * @typedef {{
 *   vendorId: number; productId: number; serialNumber?: string; productName?: string; opened: boolean;
 *   configuration: { configurationValue: number } | null;
 *   open(): Promise<void>; close(): Promise<void>; selectConfiguration(value: number): Promise<void>;
 *   claimInterface(n: number): Promise<void>; releaseInterface(n: number): Promise<void>;
 *   transferOut(endpoint: number, data: Uint8Array): Promise<{ status: string }>;
 *   transferIn(endpoint: number, length: number): Promise<USBInTransferResult>;
 * }} USBDevice
 * @typedef {{
 *   getDevices(): Promise<USBDevice[]>;
 *   addEventListener(type: 'connect' | 'disconnect', listener: (event: { device: USBDevice }) => void): void;
 * }} USB
 */

/** @type {USB} */
const usb = /** @type {Navigator & { usb: USB }} */ (navigator).usb;

/** Trezor's USB ids: the firmware's and the bootloader's. */
const TREZOR = [
  { vendorId: 0x1209, productId: 0x53c1 },
  { vendorId: 0x1209, productId: 0x53c0 },
];

/** @param {USBDevice} device */
const isTrezor = (device) => TREZOR.some((t) => t.vendorId === device.vendorId && t.productId === device.productId);

/** @type {WeakMap<USBDevice, string>} */
const ids = new WeakMap();
/** @type {Map<string, USBDevice>} */
const byId = new Map();
let next = 0;

/** @param {USBDevice} device */
function idOf(device) {
  let id = ids.get(device);
  if (!id) {
    id = `usb-${++next}`;
    ids.set(device, id);
    byId.set(id, device);
  }
  return id;
}

/** @param {string} id */
function deviceOf(id) {
  const device = byId.get(id);
  if (!device) throw new Error('gone');
  return device;
}

/** The interface and endpoint Trezor's messages go over. */
const INTERFACE = 0;
const ENDPOINT = 1;

const ops = {
  async list() {
    const all = await usb.getDevices();
    return all.filter(isTrezor).map((device) => ({
      id: idOf(device),
      serialNumber: device.serialNumber || '',
      productName: device.productName || '',
      bootloader: device.productId === 0x53c0,
    }));
  },
  /** @param {string} id */
  async open(id) {
    const device = deviceOf(id);
    if (!device.opened) await device.open();
    if (!device.configuration || device.configuration.configurationValue !== 1) await device.selectConfiguration(1);
    await device.claimInterface(INTERFACE);
  },
  /** @param {string} id @param {Uint8Array} packet */
  async write(id, packet) {
    const result = await deviceOf(id).transferOut(ENDPOINT, packet);
    if (result.status !== 'ok') throw new Error(`USB write: ${result.status}`);
  },
  /** @param {string} id */
  async read(id) {
    const result = await deviceOf(id).transferIn(ENDPOINT, 64);
    if (result.status !== 'ok' || !result.data) throw new Error(`USB read: ${result.status}`);
    return new Uint8Array(result.data.buffer, result.data.byteOffset, result.data.byteLength).slice();
  },
  /** @param {string} id */
  async close(id) {
    const device = byId.get(id);
    if (!device?.opened) return;
    try {
      await device.releaseInterface(INTERFACE);
    } catch {
      // Not claimed.
    }
    await device.close();
  },
};

/** @param {unknown} error */
function messageOf(error) {
  if (error instanceof DOMException && error.name === 'NotFoundError') return 'gone';
  return error instanceof Error ? error.message : String(error);
}

ipcRenderer.on('trezor-usb:request', async (_event, request) => {
  const { id, op, args } = request ?? {};
  const fn = Object.prototype.hasOwnProperty.call(ops, op) ? ops[/** @type {keyof typeof ops} */ (op)] : null;
  try {
    if (!fn) throw new Error(`No such operation: ${op}`);
    const value = await /** @type {(...a: unknown[]) => Promise<unknown>} */ (fn)(...(Array.isArray(args) ? args : []));
    ipcRenderer.send('trezor-usb:reply', { id, ok: true, value });
  } catch (error) {
    ipcRenderer.send('trezor-usb:reply', { id, ok: false, error: messageOf(error) });
  }
});

usb.addEventListener('connect', (event) => {
  if (isTrezor(event.device)) ipcRenderer.send('trezor-usb:changed');
});
usb.addEventListener('disconnect', (event) => {
  if (!isTrezor(event.device)) return;
  const id = ids.get(event.device);
  if (id) byId.delete(id);
  ipcRenderer.send('trezor-usb:changed');
});

ipcRenderer.send('trezor-usb:changed');

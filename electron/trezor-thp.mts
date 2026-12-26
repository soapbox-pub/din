// Trezor–Host Protocol (THP), which the Trezor Safe 7 speaks over USB and
// Bluetooth in place of protocol v1: Din's own implementation of Trezor's
// specification (trezor-firmware docs/common/thp/specification.md), used by
// trezor.mts. No Trezor Connect, whose license doesn't allow it.
//
// The layers, from the bottom:
//
//   - Packets of the link's size (64 bytes over USB, 244 over Bluetooth):
//     an initiation packet (control byte, channel, length) then
//     continuation packets, the payload ending in a CRC-32.
//   - Reliable delivery: each message a side sends carries a sequence bit,
//     and waits for the other side's ACK of it before the next one goes,
//     sent again if the ACK doesn't come (the Alternating Bit Protocol).
//     Din sends its own ACKs rather than riding them on its next message.
//   - A channel, allocated by the Trezor on the broadcast channel, then a
//     Noise XX handshake (X25519, AES-GCM, SHA-256) whose keys encrypt
//     everything after it. The Trezor's static key comes masked by its
//     ephemeral one, so it can't be tracked from one connection to the next.
//   - Pairing the first time (the user types into Din a code the Trezor
//     shows, checked with CPace so a computer in the middle can't learn or
//     guess it), after which the Trezor issues a credential that lets Din
//     connect again without pairing. trezor.mts runs those messages; the
//     arithmetic for them is here.
//   - Application messages: a session's byte, the message's type and its
//     protobuf bytes, in encrypted transport messages.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { _map_to_curve_elligator2_curve25519, x25519 } from '@noble/curves/ed25519.js';

// ---------------------------------------------------------------------------
// Packets
// ---------------------------------------------------------------------------

/** What carries a THP device's packets: USB, Bluetooth, or the emulator's UDP. */
export interface PacketLink {
  write(packet: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array>;
  close(): Promise<void>;
}

export const BROADCAST = 0xffff;

const CTRL = {
  continuation: 0x80,
  allocationRequest: 0x40,
  allocationResponse: 0x41,
  error: 0x42,
  ping: 0x43,
  pong: 0x44,
  codecV1: 0x3f,
  handshakeInitRequest: 0x00,
  handshakeInitResponse: 0x01,
  handshakeCompletionRequest: 0x02,
  handshakeCompletionResponse: 0x03,
  encrypted: 0x04,
} as const;

const isAck = (ctrl: number) => (ctrl & 0xf7) === 0x20;
/** Messages that carry a sequence bit, and are ACKed. */
const isSequenced = (ctrl: number) => (ctrl & 0xe0) === 0x00;
const seqBit = (ctrl: number) => (ctrl >> 4) & 1;
const ackBit = (ctrl: number) => (ctrl >> 3) & 1;

const TRANSPORT_ERRORS: Record<number, string> = {
  1: 'The Trezor is busy',
  2: 'The Trezor closed the connection',
  3: 'The Trezor couldn’t read what Din sent',
  5: 'The Trezor is locked',
};

export class ThpTransportError extends Error {
  code: number;
  constructor(code: number) {
    super(TRANSPORT_ERRORS[code] ?? `The Trezor reported transport error ${code}`);
    this.code = code;
  }
}

export const DEVICE_LOCKED = 5;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A message as its packets: the header, the payload and its CRC, cut to `size`. */
export function packets(ctrl: number, cid: number, payload: Uint8Array, size: number): Buffer[] {
  const length = payload.length + 4;
  if (length > 0xffff) throw new Error('A message too big for the Trezor');
  const whole = Buffer.alloc(5 + length);
  whole[0] = ctrl;
  whole.writeUInt16BE(cid, 1);
  whole.writeUInt16BE(length, 3);
  Buffer.from(payload).copy(whole, 5);
  whole.writeUInt32BE(crc32(whole.subarray(0, 5 + payload.length)), 5 + payload.length);
  const out: Buffer[] = [];
  const first = Buffer.alloc(size);
  whole.copy(first, 0, 0, Math.min(size, whole.length));
  out.push(first);
  for (let at = size; at < whole.length; at += size - 3) {
    const packet = Buffer.alloc(size);
    packet[0] = CTRL.continuation;
    packet.writeUInt16BE(cid, 1);
    whole.copy(packet, 3, at, Math.min(at + size - 3, whole.length));
    out.push(packet);
  }
  return out;
}

interface Received {
  ctrl: number;
  cid: number;
  data: Buffer;
}

// ---------------------------------------------------------------------------
// Noise and CPace
// ---------------------------------------------------------------------------

const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest();
};

const hmac = (key: Uint8Array, ...parts: Uint8Array[]) => {
  const mac = createHmac('sha256', key);
  for (const part of parts) mac.update(part);
  return mac.digest();
};

/** Noise's HKDF with two outputs. */
function hkdf(ck: Uint8Array, input: Uint8Array): [Buffer, Buffer] {
  const temp = hmac(ck, input);
  const one = hmac(temp, Buffer.from([1]));
  const two = hmac(temp, one, Buffer.from([2]));
  return [one, two];
}

/** AES-GCM's 96-bit IV from Noise's nonce: four zero bytes and the counter, big-endian. */
function iv(nonce: number): Buffer {
  const out = Buffer.alloc(12);
  out.writeBigUInt64BE(BigInt(nonce), 4);
  return out;
}

function encrypt(key: Uint8Array, nonce: number, ad: Uint8Array, plaintext: Uint8Array): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, iv(nonce));
  cipher.setAAD(ad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(key: Uint8Array, nonce: number, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
  if (ciphertext.length < 16) throw new Error('The Trezor sent a message too short to decrypt');
  const decipher = createDecipheriv('aes-256-gcm', key, iv(nonce));
  decipher.setAAD(ad);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  try {
    return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  } catch {
    throw new Error('A message from the Trezor didn’t decrypt: the connection was tampered with, or broke');
  }
}

const dh = (privateKey: Uint8Array, publicKey: Uint8Array) => Buffer.from(x25519.scalarMult(privateKey, publicKey));

export const publicKeyOf = (privateKey: Uint8Array) => Buffer.from(x25519.getPublicKey(privateKey));

/** A new X25519 private key. */
export const newPrivateKey = () => randomBytes(32);

const PROTOCOL_NAME = Buffer.concat([Buffer.from('Noise_XX_25519_AESGCM_SHA256', 'ascii'), Buffer.alloc(4)]);

const P = 2n ** 255n - 19n;

function modPow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let b = base % P;
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % P;
    b = (b * b) % P;
    e >>= 1n;
  }
  return result;
}

function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function toLittleEndian(value: bigint): Buffer {
  const out = Buffer.alloc(32);
  let v = value;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

/** Elligator 2 onto Curve25519 (RFC 9380), as a u-coordinate. */
function elligator2(bytes: Uint8Array): Buffer {
  const masked = Buffer.from(bytes);
  masked[31] &= 0x7f;
  const u = littleEndian(masked) % P;
  const { xMn, xMd } = _map_to_curve_elligator2_curve25519(u);
  return toLittleEndian((xMn * modPow(xMd, P - 2n)) % P);
}

/**
 * The host's half of CPace (draft-irtf-cfrg-cpace, CPace255) with the code
 * the Trezor shows as its password and the handshake hash as its channel:
 * the host's CPace public key and the tag proving it knows the code.
 */
export function cpaceHost(code: string, handshakeHash: Uint8Array, trezorPublicKey: Uint8Array): { publicKey: Buffer; tag: Buffer } {
  const dsi = Buffer.from('CPace255', 'ascii');
  const prs = Buffer.from(code, 'ascii');
  const zpad = Math.max(0, 128 - (1 + dsi.length + 1 + prs.length + 1));
  if (handshakeHash.length > 0x7f || prs.length > 0x7f) throw new Error('Too long for CPace');
  const generatorString = Buffer.concat([
    Buffer.from([dsi.length]),
    dsi,
    Buffer.from([prs.length]),
    prs,
    Buffer.from([zpad]),
    Buffer.alloc(zpad),
    Buffer.from([handshakeHash.length]),
    handshakeHash,
    Buffer.from([0]),
  ]);
  const generator = elligator2(createHash('sha512').update(generatorString).digest().subarray(0, 32));
  const privateKey = randomBytes(32);
  const publicKey = dh(privateKey, generator);
  const shared = dh(privateKey, trezorPublicKey);
  return { publicKey, tag: sha256(shared) };
}

/** The six digits a pairing code made from these must be, to check the Trezor's secret against what the user typed. */
export function codeEntryCode(handshakeHash: Uint8Array, secret: Uint8Array, challenge: Uint8Array): string {
  const hash = sha256(Buffer.from([2]), handshakeHash, secret, challenge);
  return (BigInt(`0x${hash.toString('hex')}`) % 1_000_000n).toString().padStart(6, '0');
}

export { sha256 };

// ---------------------------------------------------------------------------
// Protobuf, the little the transport needs before the codec
// ---------------------------------------------------------------------------

function readVarint(data: Uint8Array, at: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (let i = at; i < data.length; i++) {
    value += (data[i] & 0x7f) * 2 ** shift;
    if (!(data[i] & 0x80)) return [value, i + 1];
    shift += 7;
    if (shift > 49) break;
  }
  throw new Error('The Trezor sent a malformed message');
}

function varint(value: number): Buffer {
  const out: number[] = [];
  let v = value;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return Buffer.from(out);
}

export interface DeviceProperties {
  internalModel: string;
  modelVariant: number;
  protocolMajor: number;
  protocolMinor: number;
  /** 1 SkipPairing, 2 CodeEntry, 3 QrCode, 4 NFC. */
  pairingMethods: number[];
}

/** ThpDeviceProperties, from the allocation response. */
function decodeDeviceProperties(data: Uint8Array): DeviceProperties {
  const props: DeviceProperties = { internalModel: '', modelVariant: 0, protocolMajor: 0, protocolMinor: 0, pairingMethods: [] };
  let at = 0;
  while (at < data.length) {
    const [key, next] = readVarint(data, at);
    at = next;
    const field = Math.floor(key / 8);
    const wire = key & 7;
    if (wire === 0) {
      const [value, after] = readVarint(data, at);
      at = after;
      if (field === 2) props.modelVariant = value;
      else if (field === 3) props.protocolMajor = value;
      else if (field === 4) props.protocolMinor = value;
      else if (field === 5) props.pairingMethods.push(value);
    } else if (wire === 2) {
      const [length, after] = readVarint(data, at);
      const bytes = data.subarray(after, after + length);
      at = after + length;
      if (field === 1) props.internalModel = Buffer.from(bytes).toString('utf8');
      else if (field === 5) {
        // Packed repeated enum.
        for (let p = 0; p < bytes.length; ) {
          const [value, n] = readVarint(bytes, p);
          props.pairingMethods.push(value);
          p = n;
        }
      }
    } else if (wire === 5) at += 4;
    else if (wire === 1) at += 8;
    else throw new Error('The Trezor sent a malformed message');
  }
  return props;
}

// ---------------------------------------------------------------------------
// The channel
// ---------------------------------------------------------------------------

/** What Din keeps to connect to a paired Trezor again without pairing. */
export interface ThpCredential {
  /** The Trezor's static public key, hex. */
  trezorPublicKey: string;
  /** Din's static private key for this Trezor, hex. */
  hostPrivateKey: string;
  /** The credential the Trezor issued, hex (opaque to Din). */
  credential: string;
  autoconnect: boolean;
}

export type PairingState = 'unpaired' | 'paired' | 'autoconnect';

/** How long to wait for an ACK before sending again, and how many times. */
const ACK_TIMEOUT_MS = 800;
const MAX_RETRANSMISSIONS = 20;

class ChannelClosed extends Error {
  constructor(message = 'The connection to the Trezor closed') {
    super(message);
  }
}

/**
 * One THP channel to one Trezor over one link: it reads the link's packets
 * itself from when it's made until it's closed, answers the Trezor's
 * messages with ACKs, and hands on the rest in order.
 */
export class ThpChannel {
  readonly link: PacketLink;
  readonly packetSize: number;
  cid = BROADCAST;
  properties: DeviceProperties | null = null;
  private prologue: Buffer = Buffer.alloc(0);

  private sendSeq = 0;
  private recvSeq = 0;
  private sending: Promise<unknown> = Promise.resolve();
  private writing: Promise<void> = Promise.resolve();
  /** The ACKs being written, in order. */
  private acking: Promise<void> = Promise.resolve();
  private ackWaiter: { seq: number; resolve: () => void } | null = null;

  private inbox: Received[] = [];
  private inboxWaiter: { resolve: (message: Received) => void; reject: (error: Error) => void } | null = null;
  private failure: Error | null = null;
  private partial: { ctrl: number; cid: number; length: number; data: Buffer } | null = null;

  private keyRequest: Buffer | null = null;
  private keyResponse: Buffer | null = null;
  private nonceRequest = 0;
  private nonceResponse = 1;
  /** The handshake's final hash, which pairing binds to. */
  handshakeHash: Buffer = Buffer.alloc(0);
  hostPrivateKey: Buffer = newPrivateKey();
  state: PairingState = 'unpaired';
  /** Which credential opened it, if one did. */
  credentialUsed: ThpCredential | null = null;

  constructor(link: PacketLink, packetSize: number) {
    this.link = link;
    this.packetSize = packetSize;
    void this.pump();
  }

  get open(): boolean {
    return this.failure === null;
  }

  /** Read packets until the link fails, putting messages together. */
  private async pump(): Promise<void> {
    try {
      for (;;) {
        const packet = Buffer.from(await this.link.read());
        if (this.failure) return;
        this.ingest(packet);
      }
    } catch (error) {
      this.fail(error instanceof Error ? error : new ChannelClosed());
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.inboxWaiter?.reject(error);
    this.inboxWaiter = null;
    this.ackWaiter = null;
  }

  close(): void {
    this.fail(new ChannelClosed());
    // The last ACK goes first, or the Trezor sends its message again and again.
    void this.acking.finally(() => this.link.close());
  }

  private ingest(packet: Buffer): void {
    if (packet.length < 3) return;
    const ctrl = packet[0];
    const cid = packet.readUInt16BE(1);
    if (ctrl === CTRL.continuation) {
      const p = this.partial;
      if (!p || p.cid !== cid) return;
      p.data = Buffer.concat([p.data, packet.subarray(3)]);
    } else {
      if (packet.length < 5) return;
      this.partial = { ctrl, cid, length: packet.readUInt16BE(3), data: packet.subarray(5) };
    }
    const p = this.partial;
    if (!p || p.data.length < p.length) return;
    this.partial = null;
    if (p.length < 4) return;
    const payload = p.data.subarray(0, p.length - 4);
    const header = Buffer.alloc(5);
    header[0] = p.ctrl;
    header.writeUInt16BE(p.cid, 1);
    header.writeUInt16BE(p.length, 3);
    if (crc32(Buffer.concat([header, payload])) !== p.data.readUInt32BE(p.length - 4)) return;
    this.receive({ ctrl: p.ctrl, cid: p.cid, data: Buffer.from(payload) });
  }

  private receive(message: Received): void {
    if (message.cid !== this.cid && message.cid !== BROADCAST) return;
    if (isAck(message.ctrl)) {
      const waiter = this.ackWaiter;
      if (waiter && ackBit(message.ctrl) === waiter.seq) {
        this.ackWaiter = null;
        waiter.resolve();
      }
      return;
    }
    if (message.ctrl === CTRL.error) {
      this.fail(new ThpTransportError(message.data[0] ?? 0));
      return;
    }
    if (isSequenced(message.ctrl)) {
      const seq = seqBit(message.ctrl);
      // ACK it either way: a repeat means our ACK was lost.
      this.acking = this.acking.then(() => this.writeRaw(0x20 | (seq << 3), Buffer.alloc(0))).catch(() => {});
      if (seq !== this.recvSeq) return;
      this.recvSeq ^= 1;
    }
    if (this.inboxWaiter) {
      const { resolve } = this.inboxWaiter;
      this.inboxWaiter = null;
      resolve(message);
    } else this.inbox.push(message);
  }

  /** Write a message's packets, never between another's (an ACK mid-message would break it). */
  private writeRaw(ctrl: number, payload: Uint8Array, cid = this.cid): Promise<void> {
    const list = packets(ctrl, cid, payload, this.packetSize);
    const turn = this.writing.then(async () => {
      for (const packet of list) await this.link.write(packet);
    });
    this.writing = turn.catch(() => {});
    return turn;
  }

  /** The next message from the Trezor (no ACKs). */
  private next(timeoutMs?: number): Promise<Received> {
    if (this.inbox.length) return Promise.resolve(this.inbox.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      this.inboxWaiter = {
        resolve: (message) => {
          if (timer) clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      };
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.inboxWaiter = null;
          reject(new Error('The Trezor didn’t answer'));
        }, timeoutMs);
      }
    });
  }

  /** Send a message with a sequence bit, until the Trezor ACKs it. One at a time. */
  private sendReliable(ctrl: number, content: Uint8Array | (() => Uint8Array)): Promise<void> {
    const turn = this.sending.then(async () => {
      if (this.failure) throw this.failure;
      const payload = typeof content === 'function' ? content() : content;
      const seq = this.sendSeq;
      this.sendSeq ^= 1;
      const acked = new Promise<void>((resolve) => {
        this.ackWaiter = { seq, resolve };
      });
      for (let attempt = 0; ; attempt++) {
        await this.writeRaw(ctrl | (seq << 4), payload);
        let timer: NodeJS.Timeout | null = null;
        const timedOut = await Promise.race([
          acked.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), ACK_TIMEOUT_MS);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (this.failure) throw this.failure;
        if (!timedOut) return;
        if (attempt >= MAX_RETRANSMISSIONS) {
          this.fail(new ChannelClosed('The Trezor stopped answering'));
          throw this.failure!;
        }
      }
    });
    this.sending = turn.catch(() => {});
    return turn;
  }

  /** Ask the Trezor for a channel. */
  async allocate(): Promise<DeviceProperties> {
    const nonce = randomBytes(8);
    this.cid = BROADCAST;
    await this.writeRaw(CTRL.allocationRequest, nonce, BROADCAST);
    const deadline = Date.now() + 5000;
    for (;;) {
      const message = await this.next(Math.max(1, deadline - Date.now()));
      if (message.ctrl !== CTRL.allocationResponse || message.data.length < 10 || !message.data.subarray(0, 8).equals(nonce)) continue;
      this.cid = message.data.readUInt16BE(8);
      this.prologue = Buffer.from(message.data.subarray(10));
      this.properties = decodeDeviceProperties(this.prologue);
      return this.properties;
    }
  }

  /**
   * The Noise XX handshake, with `credentials` to find this Trezor's among.
   * With `tryToUnlock`, a locked Trezor asks for its PIN on its screen
   * instead of refusing; this waits for that.
   */
  async handshake(credentials: readonly ThpCredential[], tryToUnlock: boolean): Promise<PairingState> {
    let h = sha256(PROTOCOL_NAME, this.prologue);
    let ck: Buffer = PROTOCOL_NAME;
    let k: Buffer;
    const ePriv = newPrivateKey();
    const ePub = publicKeyOf(ePriv);
    const unlock = Buffer.from([tryToUnlock ? 1 : 0]);
    h = sha256(h, ePub);
    h = sha256(h, unlock);
    await this.sendReliable(CTRL.handshakeInitRequest, Buffer.concat([ePub, unlock]));

    const response = await this.expect(CTRL.handshakeInitResponse);
    if (response.data.length !== 96) throw new Error('The Trezor’s handshake was malformed');
    const re = response.data.subarray(0, 32);
    const encryptedStatic = response.data.subarray(32, 80);
    const tag = response.data.subarray(80, 96);
    h = sha256(h, re);
    [ck, k] = hkdf(ck, dh(ePriv, re));
    const rsMasked = decrypt(k, 0, h, encryptedStatic);
    h = sha256(h, encryptedStatic);
    [ck, k] = hkdf(ck, dh(ePriv, rsMasked));
    decrypt(k, 0, h, tag);
    h = sha256(h, tag);

    // A credential of this Trezor's, if Din has one: its key unmasks to the one sent.
    const credential =
      credentials.find((c) => {
        try {
          const pub = Buffer.from(c.trezorPublicKey, 'hex');
          return dh(sha256(pub, re), pub).equals(rsMasked);
        } catch {
          return false;
        }
      }) ?? null;
    this.credentialUsed = credential;
    this.hostPrivateKey = credential ? Buffer.from(credential.hostPrivateKey, 'hex') : newPrivateKey();
    const encryptedHostStatic = encrypt(k, 1, h, publicKeyOf(this.hostPrivateKey));
    h = sha256(h, encryptedHostStatic);
    [ck, k] = hkdf(ck, dh(this.hostPrivateKey, re));
    const credentialBytes = credential ? Buffer.from(credential.credential, 'hex') : null;
    const payload = credentialBytes ? Buffer.concat([Buffer.from([0x0a]), varint(credentialBytes.length), credentialBytes]) : Buffer.alloc(0);
    const encryptedPayload = encrypt(k, 0, h, payload);
    h = sha256(h, encryptedPayload);
    await this.sendReliable(CTRL.handshakeCompletionRequest, Buffer.concat([encryptedHostStatic, encryptedPayload]));

    const completion = await this.expect(CTRL.handshakeCompletionResponse);
    [this.keyRequest, this.keyResponse] = hkdf(ck, Buffer.alloc(0));
    const trezorState = decrypt(this.keyResponse, 0, Buffer.alloc(0), completion.data);
    this.nonceRequest = 0;
    this.nonceResponse = 1;
    this.handshakeHash = h;
    this.state = trezorState[0] === 2 ? 'autoconnect' : trezorState[0] === 1 ? 'paired' : 'unpaired';
    return this.state;
  }

  private async expect(base: number): Promise<Received> {
    for (;;) {
      const message = await this.next();
      if ((message.ctrl & 0xe7) === base) return message;
    }
  }

  /** Send an application message in a session, encrypted. */
  async send(session: number, type: number, body: Uint8Array): Promise<void> {
    if (!this.keyRequest) throw new Error('The connection to the Trezor isn’t set up');
    const plain = Buffer.alloc(3 + body.length);
    plain[0] = session;
    plain.writeUInt16BE(type, 1);
    Buffer.from(body).copy(plain, 3);
    // The nonce is taken in the send queue, so nonces go out in order.
    await this.sendReliable(CTRL.encrypted, () => encrypt(this.keyRequest!, this.nonceRequest++, Buffer.alloc(0), plain));
  }

  /** The next application message from the Trezor: its session, type and protobuf bytes. */
  async receiveMessage(): Promise<{ session: number; type: number; body: Buffer }> {
    if (!this.keyResponse) throw new Error('The connection to the Trezor isn’t set up');
    for (;;) {
      const message = await this.next();
      if ((message.ctrl & 0xe7) !== CTRL.encrypted) continue;
      let plain: Buffer;
      try {
        plain = decrypt(this.keyResponse, this.nonceResponse++, Buffer.alloc(0), message.data);
      } catch (error) {
        // The two sides' counts no longer agree, so nothing after it would decrypt either.
        this.fail(error as Error);
        throw error;
      }
      if (plain.length < 3) throw new Error('The Trezor sent a malformed message');
      return { session: plain[0], type: plain.readUInt16BE(1), body: plain.subarray(3) };
    }
  }
}

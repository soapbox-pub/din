/**
 * Telling a replaceable event that would wipe out most of what it replaces (a
 * follow list rebuilt from nothing, a profile with every field gone): the
 * signer always asks about one of those, whatever it was told to allow.
 *
 * Ported from chad's Geiger (geiger.dreamith.to, `src/lib/analyze.ts` and
 * `src/lib/kinds.ts`), which finds these after the fact in a key's history;
 * here the same measure and thresholds judge an event before it's signed.
 * Pure: what the latest version is comes from replaceableHistory.ts.
 */

/** Shortest, typical and longest plausible JSON length of one entry tag. */
interface EntryBytes {
  min: number;
  typical: number;
  max: number;
}

export interface GuardedKind {
  kind: number;
  /** What it is, in a sentence: "follow list". */
  label: string;
  /** One entry ("follow"), plural with an s. */
  unit: string;
  shape: 'profile' | 'list';
  /** Entries may be NIP-04/NIP-44 encrypted in `content` (NIP-51 private items). */
  privateContent: boolean;
  entryBytes?: EntryBytes;
}

/** `["p","<64 hex>"]`. */
const PUBKEY_TAG: EntryBytes = { min: 72, typical: 72, max: 90 };
/** Mostly `p` tags, but muted words and hashtags (`["word","gm"]`) are far shorter. */
const MUTE_TAG: EntryBytes = { min: 10, typical: 72, max: 90 };
/** `["e","<64 hex>"]`, up to one with a relay hint. */
const EVENT_TAG: EntryBytes = { min: 72, typical: 72, max: 110 };
/** `["a","30030:<64 hex>:name"]` */
const ADDR_TAG: EntryBytes = { min: 80, typical: 88, max: 140 };
/** `["relay","wss://nos.lol"]` to a long URL with a path and query. */
const RELAY_TAG: EntryBytes = { min: 24, typical: 36, max: 130 };
/** `["t","bitcoin"]` */
const HASHTAG_TAG: EntryBytes = { min: 10, typical: 16, max: 40 };
/** NIP-60's `["privkey","<64 hex>"]` and `["mint","https://…"]`. */
const WALLET_TAG: EntryBytes = { min: 24, typical: 50, max: 130 };

/** Replaceable kinds whose loss hurts. */
export const GUARDED_KINDS: readonly GuardedKind[] = [
  { kind: 0, label: 'profile', unit: 'field', shape: 'profile', privateContent: false },
  { kind: 3, label: 'follow list', unit: 'follow', shape: 'list', privateContent: false },
  { kind: 10000, label: 'mute list', unit: 'mute', shape: 'list', privateContent: true, entryBytes: MUTE_TAG },
  { kind: 10001, label: 'pinned notes', unit: 'pin', shape: 'list', privateContent: true, entryBytes: EVENT_TAG },
  { kind: 10002, label: 'relay list', unit: 'relay', shape: 'list', privateContent: false },
  { kind: 10003, label: 'bookmarks', unit: 'bookmark', shape: 'list', privateContent: true, entryBytes: EVENT_TAG },
  { kind: 10004, label: 'communities', unit: 'community', shape: 'list', privateContent: true, entryBytes: ADDR_TAG },
  { kind: 10005, label: 'public chats', unit: 'chat', shape: 'list', privateContent: true, entryBytes: EVENT_TAG },
  { kind: 10006, label: 'blocked relays', unit: 'relay', shape: 'list', privateContent: true, entryBytes: RELAY_TAG },
  { kind: 10007, label: 'search relays', unit: 'relay', shape: 'list', privateContent: true, entryBytes: RELAY_TAG },
  { kind: 10015, label: 'interests', unit: 'interest', shape: 'list', privateContent: true, entryBytes: HASHTAG_TAG },
  { kind: 10030, label: 'emoji list', unit: 'emoji', shape: 'list', privateContent: true, entryBytes: ADDR_TAG },
  { kind: 10050, label: 'DM relays', unit: 'relay', shape: 'list', privateContent: false },
  { kind: 10063, label: 'Blossom servers', unit: 'server', shape: 'list', privateContent: false },
  // NIP-60: the wallet's key and mints, encrypted. Losing it loses the wallet.
  { kind: 17375, label: 'Cashu wallet', unit: 'wallet entry', shape: 'list', privateContent: true, entryBytes: WALLET_TAG },
];

const BY_KIND = new Map(GUARDED_KINDS.map((k) => [k.kind, k]));

export function guardedKind(kind: number): GuardedKind | undefined {
  return BY_KIND.get(kind);
}

/** Tags that describe a list rather than being entries in it. */
const META_TAGS = new Set(['client', 'alt', 'published_at', 'd', 'title', 'description', 'image', 'expiration', 'summary', 'name', '-']);

interface EventLike {
  kind: number;
  content: string;
  tags: string[][];
}

interface Size {
  public: number;
  encryptedBytes: number;
  estPrivate: number;
  privateRange: [number, number];
  total: number;
}

function base64Bytes(b64: string): number {
  return Math.floor((b64.length * 3) / 4) - (b64.match(/=+$/)?.[0].length ?? 0);
}

/** Possible plaintext lengths of a NIP-04 or NIP-44 ciphertext. */
function plaintextBytes(content: string): [number, number] {
  const [cipher, iv] = content.split('?iv=');
  if (iv !== undefined) {
    // NIP-04: AES-CBC adds 1-16 bytes of padding.
    const padded = base64Bytes(cipher);
    return [Math.max(1, padded - 16), Math.max(1, padded - 1)];
  }
  // NIP-44 v2: version (1) + nonce (32) + length prefix (2) + padded plaintext + MAC (32).
  const padded = base64Bytes(content) - 67;
  if (padded <= 32) return [1, 32];
  const chunk = padded <= 256 ? 32 : 2 ** Math.ceil(Math.log2(padded)) / 8;
  return [padded - chunk + 1, padded];
}

/** How many private entries a ciphertext holds: a best guess, and the plausible range. */
function estimatePrivate(content: string, kind: GuardedKind): { guess: number; range: [number, number] } {
  const entry = kind.entryBytes ?? PUBKEY_TAG;
  const [lo, hi] = plaintextBytes(content);
  const count = (plain: number, entryBytes: number) => Math.max(1, (plain - 1) / (entryBytes + 1));
  const min = Math.ceil(count(lo, entry.max) - 0.01);
  const max = Math.max(min, Math.floor(count(hi, entry.min) + 0.01));
  const guess = Math.round(count((lo + hi) / 2, entry.typical));
  return { guess: Math.min(max, Math.max(min, guess)), range: [min, max] };
}

function profileFields(event: EventLike): number {
  try {
    const parsed: unknown = JSON.parse(event.content);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
    return Object.values(parsed).filter((v) => v !== null && v !== undefined && v !== '').length;
  } catch {
    return 0;
  }
}

function sizeOf(event: EventLike, kind: GuardedKind): Size {
  if (kind.shape === 'profile') {
    const n = profileFields(event);
    return { public: n, encryptedBytes: 0, estPrivate: 0, privateRange: [0, 0], total: n };
  }
  const pub = event.tags.filter(([name, value]) => !META_TAGS.has(name) && value !== undefined).length;
  const encryptedBytes = kind.privateContent ? event.content.length : 0;
  if (!encryptedBytes) return { public: pub, encryptedBytes, estPrivate: 0, privateRange: [0, 0], total: pub };
  const { guess, range } = estimatePrivate(event.content, kind);
  return { public: pub, encryptedBytes, estPrivate: guess, privateRange: range, total: pub + guess };
}

/** Plausible change in private entries between two versions' ciphertexts. */
function privateChange(prev: EventLike, prevSize: Size, cur: EventLike, curSize: Size, kind: GuardedKind): [number, number] {
  const entry = kind.entryBytes ?? PUBKEY_TAG;
  const plain = (e: EventLike, s: Size): [number, number] => (s.encryptedBytes ? plaintextBytes(e.content) : [1, 1]);
  const [prevLo, prevHi] = plain(prev, prevSize);
  const [curLo, curHi] = plain(cur, curSize);
  const lo = curLo - prevHi;
  const hi = curHi - prevLo;
  const fewest = Math.ceil(lo / (lo < 0 ? entry.min + 1 : entry.max + 1) - 0.01);
  const most = Math.floor(hi / (hi > 0 ? entry.min + 1 : entry.max + 1) + 0.01);
  return [fewest, Math.max(fewest, most)];
}

/** A nuke keeps this share of the previous size or less... */
const NUKE_KEEPS = 1 / 3;
/** ...or loses at least half and this many entries. */
const NUKE_BIG_LOSS = 100;
/** A partial nuke loses at least this many entries: trimming a short list is just editing. */
const NUKE_MIN_LOSS = 5;

export type Severity = 'nuke' | 'drop';

export interface ReplacementJudgement {
  severity: Severity;
  kind: GuardedKind;
  /** Entries before and after (best guesses where some are encrypted). */
  before: number;
  after: number;
  /** Some entries are encrypted and counted from the ciphertext's length. */
  approximate: boolean;
}

/**
 * Whether `next` would wipe out most of `prev`, the latest version it
 * replaces, as Geiger judges it: a "nuke" empties a list of two or more
 * entries, keeps a third or less of it while losing at least five, or loses
 * half of a big one; a "drop" loses at least three entries and a quarter of
 * the list. Null when it's neither, or for a kind that isn't guarded.
 * Entries that can't be counted exactly are judged by the fewest that can
 * have been lost.
 */
export function judgeReplacement(prev: EventLike, next: EventLike): ReplacementJudgement | null {
  const kind = guardedKind(next.kind);
  if (!kind || prev.kind !== next.kind) return null;
  const prevSize = sizeOf(prev, kind);
  const curSize = sizeOf(next, kind);
  const approximate = prevSize.encryptedBytes > 0 || curSize.encryptedBytes > 0;
  const judgement = (severity: Severity): ReplacementJudgement => ({
    severity,
    kind,
    before: prevSize.total,
    after: curSize.total,
    approximate,
  });
  const judge = (wiped: boolean, ratio: number, fewestLost: number): Severity | undefined => {
    if (wiped || (ratio <= NUKE_KEEPS && fewestLost >= NUKE_MIN_LOSS) || (ratio <= 0.5 && fewestLost >= NUKE_BIG_LOSS)) return 'nuke';
    if (ratio <= 0.75 && fewestLost >= 3) return 'drop';
    return undefined;
  };

  const contentChanged = kind.privateContent && prev.content !== next.content;
  const [, privHi] = contentChanged ? privateChange(prev, prevSize, next, curSize, kind) : [0, 0];
  const fewestLost = prevSize.public - curSize.public - privHi;
  const prevFewest = prevSize.public + prevSize.privateRange[0];
  if (fewestLost > 0 && prevSize.total > 0) {
    const severity = judge(curSize.total === 0 && prevFewest >= 2, curSize.total / prevSize.total, fewestLost);
    if (severity) return judgement(severity);
  }
  // Private entries lost even when public tags hid it.
  if (contentChanged && -privHi > 0 && prevSize.estPrivate > 0) {
    const wiped = curSize.encryptedBytes === 0 && prevSize.privateRange[0] >= 2;
    const severity = judge(wiped, curSize.estPrivate / prevSize.estPrivate, -privHi);
    if (severity) return judgement(severity);
  }
  return null;
}

/**
 * The emoji picker: a small panel by the caret that types an emoji where
 * the keyboard was, in any text field on the desktop: Din's own, an app's,
 * a web page's, the Terminal's or a Linux app's.
 *
 * Nothing shows until it's asked for: Super+. (the 'emoji-picker'
 * shortcut, src/lib/wmBindings.ts), "Emoji…" on a text field's right-click
 * menu (electron/emoji-picker.mts), or `din emoji pick`. The emoji goes in
 * the way dictation's words do (focusedDictationTarget in
 * src/lib/dictation.ts), so wherever dictation types, this does; with no
 * field to type into, it's copied instead.
 *
 * EmojiPickerHost draws it from the state here.
 */
import { toast } from '@/hooks/useToast';
import { focusedDictationTarget, type DictationTarget } from '@/lib/dictation';
import type { SkinTone } from '@/lib/emojiData';
import { findGuest, guestId, isGuestElement } from '@/platform/guest';
import { caretSpot } from '@/shared/caret';
import { screenRect } from '@/lib/monitors';

/** Where the caret is, in the desktop's CSS pixels: the picker opens below it, or above when there's no room. */
export interface EmojiAnchor {
  x: number;
  y: number;
  height: number;
}

export interface EmojiPickerState {
  open: boolean;
  /** Bumped at each opening, so the panel starts afresh. */
  session: number;
  anchor: EmojiAnchor | null;
  /** A point in the desktop window's DIPs (a right-click), for the host to scale by the interface zoom. */
  point: { x: number; y: number } | null;
  /** Whether there's a field to type into; otherwise a choice is copied. */
  typing: boolean;
}

/** The caret in a page, from main (electron/emoji-picker.mts). */
interface PageCaret {
  x: number;
  y: number;
  height: number;
  /** The page's viewport width, in its CSS pixels. */
  width: number;
}

interface EmojiBridge {
  caret(wcId: number): Promise<PageCaret | null>;
  onOpen(callback: (request: { guest: number | null; x: number; y: number }) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    emoji?: EmojiBridge;
  }
}

export function getEmojiBridge(): EmojiBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.emoji;
}

const CLOSED: EmojiPickerState = { open: false, session: 0, anchor: null, point: null, typing: false };

let state: EmojiPickerState = CLOSED;
const listeners = new Set<() => void>();
/** What had the keyboard when the picker opened, and how to type into it. */
let returnTo: HTMLElement | null = null;
let target: DictationTarget | null = null;

function setState(next: EmojiPickerState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function getEmojiPickerState(): EmojiPickerState {
  return state;
}

/** For useSyncExternalStore. */
export function subscribeEmojiPicker(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isEmojiPickerOpen(): boolean {
  return state.open;
}

/** The element with the keyboard, unless it's the picker's own. */
function focusedElement(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  if (active.closest('[data-emoji-picker]')) return returnTo;
  return active;
}

/** The middle of the element with the keyboard, or of the screen. */
function fallbackAnchor(el: HTMLElement | null): EmojiAnchor {
  const box = el?.getBoundingClientRect();
  if (box && box.width > 0 && box.height > 0) {
    return { x: box.left + box.width / 2 - 176, y: box.top + box.height / 3, height: 0 };
  }
  const screen = screenRect();
  return { x: screen.x + screen.width / 2 - 176, y: screen.y + screen.height / 3, height: 0 };
}

/** Where the caret is in `el`: a web page's, or a field of the desktop's own. */
async function caretAnchor(el: HTMLElement | null): Promise<EmojiAnchor | null> {
  if (!el) return null;
  if (isGuestElement(el)) {
    const id = guestId(el);
    const caret = id !== null ? await getEmojiBridge()?.caret(id).catch(() => null) : null;
    if (!caret || !(caret.width > 0)) return null;
    const box = el.getBoundingClientRect();
    const scale = box.width / caret.width;
    return { x: box.left + caret.x * scale, y: box.top + caret.y * scale, height: caret.height * scale };
  }
  const spot = caretSpot(document);
  if (!spot) return null;
  const line = 20;
  return { x: spot.x, y: spot.y - line / 2, height: line };
}

/**
 * Open the picker for whatever has the keyboard, by its caret, or at
 * `point` (in the desktop window's DIPs, a right-click's) for a page's or
 * field's own menu. Returns once it's showing.
 */
export async function openEmojiPicker(options: { guest?: number | null; point?: { x: number; y: number } } = {}): Promise<void> {
  if (state.open) return;
  const el = options.guest != null ? findGuest(options.guest) : focusedElement();
  returnTo = el;
  target = focusedDictationTarget();
  const anchor = options.point ? null : ((await caretAnchor(el)) ?? fallbackAnchor(el));
  setState({
    open: true,
    session: state.session + 1,
    anchor,
    point: options.point ?? null,
    typing: target !== null,
  });
}

/** Open it, or close it if it's open: what Super+. does. */
export function toggleEmojiPicker(): void {
  if (state.open) closeEmojiPicker();
  else void openEmojiPicker();
}

/**
 * Close it, the keyboard going back where it was, unless `refocus` is false
 * (a click somewhere else, which has put it there).
 */
export function closeEmojiPicker(refocus = true): void {
  if (!state.open) return;
  setState({ ...state, open: false });
  if (refocus && returnTo?.isConnected) returnTo.focus();
}

// ---------------------------------------------------------------------------
// Typing
// ---------------------------------------------------------------------------

/** A frame, for focus to have moved back before typing. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function copy(emoji: string): Promise<void> {
  await navigator.clipboard.writeText(emoji);
  toast({ title: `Copied ${emoji}`, description: 'There was no text field to type it into.' });
}

/**
 * Type `emoji` where the keyboard was when the picker opened (or, with it
 * closed, where it is now); with no field there, copy it. `keepOpen` leaves
 * the picker up for another.
 */
export async function chooseEmoji(emoji: string, keepOpen = false): Promise<'typed' | 'copied'> {
  rememberEmoji(emoji);
  const into = state.open ? target : focusedDictationTarget();
  if (state.open && !keepOpen) closeEmojiPicker();
  else if (state.open && returnTo?.isConnected) returnTo.focus();
  if (!into) {
    await copy(emoji);
    return 'copied';
  }
  await nextFrame();
  await into.insert(emoji);
  // Back to the picker for the next one.
  if (keepOpen && state.open) document.querySelector<HTMLInputElement>('[data-emoji-picker] input')?.focus();
  return 'typed';
}

// ---------------------------------------------------------------------------
// Recent emoji and the skin tone
// ---------------------------------------------------------------------------

const RECENT_KEY = 'din:emoji:recent';
const SKIN_KEY = 'din:emoji:skin-tone';
const MAX_RECENT = 27;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private storage full or off: the picker still works.
  }
}

/** The emoji chosen lately, latest first. */
export function recentEmoji(): string[] {
  try {
    const list: unknown = JSON.parse(read(RECENT_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((e): e is string => typeof e === 'string').slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function rememberEmoji(emoji: string): void {
  write(RECENT_KEY, JSON.stringify([emoji, ...recentEmoji().filter((e) => e !== emoji)].slice(0, MAX_RECENT)));
}

/** The skin tone people and hands are shown in. */
export function emojiSkinTone(): SkinTone {
  const tone = Number(read(SKIN_KEY));
  return tone >= 1 && tone <= 5 ? (tone as SkinTone) : 0;
}

export function setEmojiSkinTone(tone: SkinTone): void {
  write(SKIN_KEY, String(tone));
}

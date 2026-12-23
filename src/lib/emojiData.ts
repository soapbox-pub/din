/**
 * The emoji the picker offers (src/lib/emojiPicker.ts), from Emojibase's
 * English data: each with its name, the words it's found by, and its skin
 * tones. Loaded the first time it's wanted, as a chunk of its own, since
 * nothing else on the desktop needs it.
 */

/** A skin tone, as Unicode's modifiers have them, lightest first; 0 is none (the yellow default). */
export type SkinTone = 0 | 1 | 2 | 3 | 4 | 5;

export const SKIN_TONES: { tone: SkinTone; id: string; label: string; swatch: string }[] = [
  { tone: 0, id: 'none', label: 'Default', swatch: '✋' },
  { tone: 1, id: 'light', label: 'Light', swatch: '✋🏻' },
  { tone: 2, id: 'medium-light', label: 'Medium-light', swatch: '✋🏼' },
  { tone: 3, id: 'medium', label: 'Medium', swatch: '✋🏽' },
  { tone: 4, id: 'medium-dark', label: 'Medium-dark', swatch: '✋🏾' },
  { tone: 5, id: 'dark', label: 'Dark', swatch: '✋🏿' },
];

export interface Emoji {
  emoji: string;
  /** Its name: "grinning face". */
  label: string;
  group: number;
  /** Lowercase words it's found by: its name's and its tags. */
  words: string[];
  /** The emoji in each skin tone, light to dark, where it has them. */
  skins?: string[];
}

export interface EmojiGroup {
  id: number;
  label: string;
}

/** Emojibase's groups, less 2 (the skin tones and hair styles on their own). */
export const EMOJI_GROUPS: EmojiGroup[] = [
  { id: 0, label: 'Smileys & Emotion' },
  { id: 1, label: 'People & Body' },
  { id: 3, label: 'Animals & Nature' },
  { id: 4, label: 'Food & Drink' },
  { id: 5, label: 'Travel & Places' },
  { id: 6, label: 'Activities' },
  { id: 7, label: 'Objects' },
  { id: 8, label: 'Symbols' },
  { id: 9, label: 'Flags' },
];

interface CompactEmoji {
  unicode: string;
  label: string;
  hexcode: string;
  group?: number;
  order?: number;
  tags?: string[];
  skins?: CompactEmoji[];
}

const MODIFIERS = ['1F3FB', '1F3FC', '1F3FD', '1F3FE', '1F3FF'];

/**
 * The emoji's skins, one per tone: for one person, the one with that
 * modifier; for two (a handshake, a couple), the one where both are it.
 */
function skinsOf(skins: CompactEmoji[] | undefined): string[] | undefined {
  if (!skins?.length) return undefined;
  const out = MODIFIERS.map((modifier) => {
    const match = skins.find((skin) => {
      const used = skin.hexcode.split('-').filter((code) => MODIFIERS.includes(code));
      return used.length > 0 && used.every((code) => code === modifier);
    });
    return match?.unicode;
  });
  return out.every((s): s is string => typeof s === 'string') ? out : undefined;
}

/** Each emoji's cell when they're drawn to see which the font has. */
const PROBE_CELL = 20;
const PROBE_COLUMNS = 64;

/**
 * Fewer opaque pixels in its cell than this, and an emoji isn't drawn. Noto
 * Color Emoji leaves at most 10 for one newer than it (a stray mark, or
 * nothing) and at least 30 for the smallest it has (▪️), measured.
 */
const PROBE_MIN_PIXELS = 16;

/**
 * Which of `list` the emoji font can draw: an emoji newer than it comes out
 * blank, a gap in the grid. They're drawn on one canvas and read back at
 * once, a few milliseconds for all of them. Where there's no canvas to ask
 * (tests), they all are.
 */
function drawable(list: string[]): boolean[] {
  const rows = Math.ceil(list.length / PROBE_COLUMNS);
  const canvas = typeof document !== 'undefined' ? document.createElement('canvas') : null;
  const ctx = canvas?.getContext('2d', { willReadFrequently: true });
  if (!canvas || !ctx) return list.map(() => true);
  canvas.width = PROBE_COLUMNS * PROBE_CELL;
  canvas.height = rows * PROBE_CELL;
  ctx.font = `${PROBE_CELL - 4}px 'Noto Color Emoji', 'Apple Color Emoji', 'Segoe UI Emoji', sans-serif`;
  ctx.textBaseline = 'top';
  list.forEach((emoji, i) => {
    ctx.fillText(emoji, (i % PROBE_COLUMNS) * PROBE_CELL + 2, Math.floor(i / PROBE_COLUMNS) * PROBE_CELL + 2);
  });
  let pixels: Uint8ClampedArray;
  try {
    pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  } catch {
    return list.map(() => true);
  }
  const opaque = list.map((_, i) => {
    const left = (i % PROBE_COLUMNS) * PROBE_CELL;
    const top = Math.floor(i / PROBE_COLUMNS) * PROBE_CELL;
    let n = 0;
    for (let y = top; y < top + PROBE_CELL; y++) {
      for (let x = left; x < left + PROBE_CELL; x++) {
        if (pixels[(y * canvas.width + x) * 4 + 3] > 0) n++;
      }
    }
    return n;
  });
  // Nothing drew at all (a canvas that can't be read back): take them all.
  if (opaque.every((n) => n === 0)) return list.map(() => true);
  return opaque.map((n) => n >= PROBE_MIN_PIXELS);
}

let loading: Promise<Emoji[]> | null = null;

/** Every emoji, in Unicode's order. */
export function loadEmoji(): Promise<Emoji[]> {
  loading ??= import('emojibase-data/en/compact.json')
    .then((mod) => {
      const data = (mod.default ?? mod) as unknown as CompactEmoji[];
      return data
        .filter((e) => typeof e.group === 'number' && e.group !== 2)
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    })
    .then((list) => {
      const shown = drawable(list.map((e) => e.unicode));
      return list
        .filter((_, i) => shown[i])
        .map((e) => ({
          emoji: e.unicode,
          label: e.label,
          group: e.group as number,
          words: [...new Set([...e.label.toLowerCase().split(/[\s:,]+/), ...(e.tags ?? []).map((t) => t.toLowerCase())])].filter(Boolean),
          skins: skinsOf(e.skins),
        }));
    })
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
}

/** The emoji to show for `e` in a skin tone. */
export function withSkin(e: Emoji, tone: SkinTone): string {
  return tone === 0 || !e.skins ? e.emoji : e.skins[tone - 1];
}

/**
 * The emoji a search finds: every word of it begins a word of the emoji's
 * name or tags. Names that begin with it come first, then names with it,
 * then tags.
 */
export function searchEmoji(all: Emoji[], query: string): Emoji[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  const whole = terms.join(' ');
  const scored: { e: Emoji; score: number }[] = [];
  for (const e of all) {
    if (!terms.every((term) => e.words.some((word) => word.startsWith(term)))) continue;
    const label = e.label.toLowerCase();
    const score = label === whole ? 0 : label.startsWith(whole) ? 1 : label.includes(whole) ? 2 : 3;
    scored.push({ e, score });
  }
  // Stable: Unicode's order within each score.
  return scored.sort((a, b) => a.score - b.score).map((s) => s.e);
}

/**
 * The emoji someone means by `text`: the emoji itself, or the one a search
 * for it finds first.
 */
export function findEmoji(all: Emoji[], text: string): Emoji | null {
  const trimmed = text.trim().replace(/^:|:$/g, '');
  if (!trimmed) return null;
  const exact = all.find((e) => e.emoji === trimmed || e.skins?.includes(trimmed));
  if (exact) return exact;
  return searchEmoji(all, trimmed.replace(/[_-]+/g, ' '))[0] ?? null;
}

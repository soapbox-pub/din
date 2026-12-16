import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import { Apple, Car, Clock, Flag, Hand, Lightbulb, PawPrint, Shapes, Smile, Trophy, type LucideIcon } from 'lucide-react';
import { useAppContext } from '@/hooks/useAppContext';
import {
  EMOJI_GROUPS, loadEmoji, searchEmoji, SKIN_TONES, withSkin, type Emoji, type SkinTone,
} from '@/lib/emojiData';
import {
  chooseEmoji, closeEmojiPicker, emojiSkinTone, getEmojiBridge, getEmojiPickerState, openEmojiPicker,
  recentEmoji, setEmojiSkinTone, subscribeEmojiPicker, type EmojiPickerState,
} from '@/lib/emojiPicker';
import { cn } from '@/lib/utils';
import { SearchField } from '@/shared/appChrome';
import { focusRing, glassPanel } from '@/shared/appChromeStyles';
import { Skeleton } from '@/components/ui/skeleton';
import { screenRect } from '@/lib/monitors';

/** Emoji to a row. */
const COLUMNS = 9;
const WIDTH = 352;
const HEIGHT = 420;
/** Kept between the panel and the screen's edges, and the caret. */
const MARGIN = 8;
const GAP = 6;
/** Color emoji, not a text font's black-and-white ones. */
const EMOJI_FONT = "[font-family:'Noto_Color_Emoji','Apple_Color_Emoji','Segoe_UI_Emoji',sans-serif]";

const GROUP_ICONS: Record<number, LucideIcon> = {
  0: Smile, 1: Hand, 3: PawPrint, 4: Apple, 5: Car, 6: Trophy, 7: Lightbulb, 8: Shapes, 9: Flag,
};

/** What a cell shows: the emoji, its name and what it types. */
interface Cell {
  key: string;
  shown: string;
  label: string;
}

interface Section {
  id: string;
  label: string;
  icon: LucideIcon;
  cells: Cell[];
}

function cellOf(e: Emoji, tone: SkinTone, section: string): Cell {
  return { key: `${section}:${e.emoji}`, shown: withSkin(e, tone), label: e.label };
}

/**
 * The emoji picker (src/lib/emojiPicker.ts): a glass panel by the caret,
 * with a search that has the keyboard from the start, the emoji chosen
 * lately and Unicode's groups. The arrow keys move through the emoji while
 * the search keeps the keyboard; Enter types the one picked (Shift+Enter
 * keeps the panel up for another) and Esc closes it.
 */
export function EmojiPickerHost() {
  const state = useSyncExternalStore(subscribeEmojiPicker, getEmojiPickerState);

  // "Emoji…" on a text field's right-click menu, from main.
  useEffect(() => getEmojiBridge()?.onOpen((request) => {
    void openEmojiPicker({ guest: request.guest, point: { x: request.x, y: request.y } });
  }), []);

  if (!state.open) return null;
  return <EmojiPanel key={state.session} state={state} />;
}

function EmojiPanel({ state }: { state: EmojiPickerState }) {
  const { config } = useAppContext();
  const [all, setAll] = useState<Emoji[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [tone, setTone] = useState<SkinTone>(emojiSkinTone);
  const [choosingTone, setChoosingTone] = useState(false);
  const [active, setActive] = useState(0);
  const [inView, setInView] = useState<string | null>(null);
  const [recent] = useState(recentEmoji);
  const panel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    loadEmoji().then(
      (list) => live && setAll(list),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, []);

  // By the caret: below it, or above where there's no room below.
  const position = useMemo(() => {
    const zoom = config.zoomLevel / 100;
    const anchor = state.anchor ?? (state.point ? { x: state.point.x / zoom, y: state.point.y / zoom, height: 0 } : null);
    // Kept on the screen, never in the Assistant's area beyond it.
    const screen = screenRect();
    const right = screen.x + screen.width;
    const bottom = screen.y + screen.height;
    const a = anchor ?? { x: screen.x + screen.width / 2 - WIDTH / 2, y: screen.y + screen.height / 3, height: 0 };
    const left = Math.min(Math.max(a.x - 24, screen.x + MARGIN), right - WIDTH - MARGIN);
    let top = a.y + a.height + GAP;
    if (top + HEIGHT > bottom - MARGIN) top = a.y - HEIGHT - GAP;
    top = Math.min(Math.max(top, screen.y + MARGIN), bottom - HEIGHT - MARGIN);
    return { left, top };
  }, [state.anchor, state.point, config.zoomLevel]);

  useEffect(() => {
    input.current?.focus();
  }, []);

  // A press anywhere else closes it, leaving the keyboard where it went.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && panel.current?.contains(e.target)) return;
      closeEmojiPicker(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, []);

  const sections: Section[] = useMemo(() => {
    if (!all) return [];
    if (query.trim()) {
      const found = searchEmoji(all, query);
      return [{ id: 'results', label: found.length ? 'Results' : '', icon: Smile, cells: found.map((e) => cellOf(e, tone, 'results')) }];
    }
    const byGroup = new Map<number, Cell[]>();
    for (const e of all) {
      const cells = byGroup.get(e.group) ?? [];
      cells.push(cellOf(e, tone, String(e.group)));
      byGroup.set(e.group, cells);
    }
    const labels = new Map<string, string>();
    for (const e of all) {
      labels.set(e.emoji, e.label);
      for (const skin of e.skins ?? []) labels.set(skin, e.label);
    }
    const out: Section[] = [];
    if (recent.length) {
      out.push({
        id: 'recent',
        label: 'Recently Used',
        icon: Clock,
        cells: recent.map((emoji) => ({ key: `recent:${emoji}`, shown: emoji, label: labels.get(emoji) ?? emoji })),
      });
    }
    for (const group of EMOJI_GROUPS) {
      const cells = byGroup.get(group.id);
      if (cells?.length) out.push({ id: String(group.id), label: group.label, icon: GROUP_ICONS[group.id] ?? Smile, cells });
    }
    return out;
  }, [all, query, tone, recent]);

  // Every cell in order, and the rows they're laid out in, for the arrow keys.
  const { cells, rows, rowOf } = useMemo(() => {
    const cells: Cell[] = [];
    const rows: number[][] = [];
    const rowOf: number[] = [];
    for (const section of sections) {
      for (let i = 0; i < section.cells.length; i += COLUMNS) {
        const row: number[] = [];
        for (const cell of section.cells.slice(i, i + COLUMNS)) {
          rowOf.push(rows.length);
          row.push(cells.length);
          cells.push(cell);
        }
        rows.push(row);
      }
    }
    return { cells, rows, rowOf };
  }, [sections]);

  const current = cells[Math.min(active, cells.length - 1)] ?? null;

  // The picked emoji stays in sight as the keys move it.
  useEffect(() => {
    if (!current) return;
    document.getElementById(cellId(active))?.scrollIntoView({ block: 'nearest' });
  }, [active, current]);

  const choose = (cell: Cell, keepOpen: boolean) => {
    void chooseEmoji(cell.shown, keepOpen);
  };

  const move = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!cells.length) return false;
    const index = Math.min(active, cells.length - 1);
    const r = rowOf[index];
    const col = rows[r].indexOf(index);
    let next: number;
    if (e.key === 'ArrowRight') next = Math.min(index + 1, cells.length - 1);
    else if (e.key === 'ArrowLeft') next = Math.max(index - 1, 0);
    else if (e.key === 'ArrowDown' && r + 1 < rows.length) next = rows[r + 1][Math.min(col, rows[r + 1].length - 1)];
    else if (e.key === 'ArrowUp' && r > 0) next = rows[r - 1][Math.min(col, rows[r - 1].length - 1)];
    else if (e.key === 'PageDown') next = rows[Math.min(r + 6, rows.length - 1)][0];
    else if (e.key === 'PageUp') next = rows[Math.max(r - 6, 0)][0];
    else return false;
    setActive(next);
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // The search clears itself first (SearchField).
      if (query) return;
      e.preventDefault();
      e.stopPropagation();
      closeEmojiPicker();
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (current) choose(current, e.shiftKey);
      return;
    }
    if (e.key === 'Tab') {
      // The keyboard stays in the panel: there's nowhere else in it to go but the skin tone.
      e.preventDefault();
      return;
    }
    if (!e.altKey && !e.ctrlKey && !e.metaKey && move(e)) e.preventDefault();
  };

  const onScroll = () => {
    const box = scroller.current;
    if (!box) return;
    let seen: string | null = null;
    for (const el of box.querySelectorAll<HTMLElement>('[data-section]')) {
      if (el.offsetTop <= box.scrollTop + 8) seen = el.dataset.section ?? null;
    }
    setInView(seen);
  };

  const jumpTo = (id: string) => {
    const box = scroller.current;
    const el = box?.querySelector<HTMLElement>(`[data-section="${id}"]`);
    if (!box || !el) return;
    box.scrollTop = el.offsetTop;
    const first = cells.findIndex((cell) => cell.key.startsWith(`${id}:`));
    if (first !== -1) setActive(first);
    input.current?.focus();
  };

  let index = 0;
  return (
    <div
      ref={panel}
      data-emoji-picker
      role="dialog"
      aria-label="Emoji"
      className={cn(
        'fixed z-[9999] flex flex-col overflow-hidden text-foreground',
        glassPanel,
        'motion-safe:animate-in motion-safe:fade-in-0 motion-safe:zoom-in-95 motion-safe:duration-150',
      )}
      style={{ width: WIDTH, height: HEIGHT, left: position.left, top: position.top }}
    >
      <div className="shrink-0 px-2 pt-2">
        <SearchField
          ref={input}
          size="sm"
          value={query}
          onValueChange={(value) => {
            setQuery(value);
            setActive(0);
            scroller.current?.scrollTo({ top: 0 });
          }}
          onKeyDown={onKeyDown}
          placeholder="Search emoji"
          aria-label="Search emoji"
          role="combobox"
          aria-expanded
          aria-controls="emoji-picker-grid"
          aria-activedescendant={current ? cellId(Math.min(active, cells.length - 1)) : undefined}
          autoComplete="off"
          spellCheck={false}
        />
      </div>

      {!query.trim() && (
        <div role="toolbar" aria-label="Emoji groups" className="flex shrink-0 justify-between px-2 pt-1">
          {sections.map((section) => {
            const Icon = section.icon;
            const here = (inView ?? sections[0]?.id) === section.id;
            return (
              <button
                key={section.id}
                type="button"
                tabIndex={-1}
                title={section.label}
                aria-label={section.label}
                aria-pressed={here}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpTo(section.id)}
                className={cn(
                  'grid size-8 place-items-center rounded-full text-muted-foreground transition-colors',
                  'hover:bg-foreground/[0.07] hover:text-foreground',
                  here && 'text-ink-accent',
                  focusRing,
                )}
              >
                <Icon className="size-4.5" strokeWidth={1.75} aria-hidden />
              </button>
            );
          })}
        </div>
      )}

      <div
        ref={scroller}
        id="emoji-picker-grid"
        role="listbox"
        aria-label="Emoji"
        onScroll={onScroll}
        className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-2"
      >
        {failed ? (
          <p className="px-2 py-8 text-center text-sm text-muted-foreground">The emoji couldn’t be loaded.</p>
        ) : !all ? (
          <div className="grid grid-cols-9 gap-0.5 pt-2" aria-hidden>
            {Array.from({ length: 54 }, (_, i) => (
              <Skeleton key={i} className="size-9 rounded-lg" />
            ))}
          </div>
        ) : cells.length === 0 ? (
          <p className="px-2 py-8 text-center text-sm text-muted-foreground">No emoji match “{query.trim()}”.</p>
        ) : (
          sections.map((section) => (
            <div key={section.id} data-section={section.id} role="group" aria-label={section.label || undefined}>
              {section.label && (
                <div className="px-1 pt-2 pb-1 text-xs font-semibold text-muted-foreground">{section.label}</div>
              )}
              <div className="grid grid-cols-9 gap-0.5">
                {section.cells.map((cell) => {
                  const i = index++;
                  const selected = i === Math.min(active, cells.length - 1);
                  return (
                    <button
                      key={cell.key}
                      id={cellId(i)}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected}
                      aria-label={cell.label}
                      title={cell.label}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseMove={() => {
                        if (active !== i) setActive(i);
                      }}
                      onClick={(e) => choose(cell, e.shiftKey)}
                      className={cn(
                        'grid size-9 place-items-center rounded-lg text-2xl leading-none',
                        EMOJI_FONT,
                        'hover:bg-foreground/[0.07]',
                        selected && 'bg-selected hover:bg-selected',
                      )}
                    >
                      {cell.shown}
                    </button>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>

      <div className="flex h-12 shrink-0 items-center gap-2 border-t border-foreground/5 px-3">
        {choosingTone ? (
          <div role="radiogroup" aria-label="Skin tone" className="flex flex-1 items-center justify-between">
            {SKIN_TONES.map((option) => (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={tone === option.tone}
                aria-label={option.label}
                title={option.label}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  setTone(option.tone);
                  setEmojiSkinTone(option.tone);
                  setChoosingTone(false);
                  input.current?.focus();
                }}
                className={cn(
                  'grid size-8 place-items-center rounded-full text-xl leading-none hover:bg-foreground/[0.07]',
                  EMOJI_FONT,
                  tone === option.tone && 'bg-selected',
                  focusRing,
                )}
              >
                {option.swatch}
              </button>
            ))}
          </div>
        ) : (
          <>
            <span aria-hidden className={cn('text-2xl leading-none', EMOJI_FONT)}>{current?.shown ?? ''}</span>
            <span className="min-w-0 flex-1 truncate text-sm first-letter:uppercase">
              {current?.label ?? ''}
            </span>
            {!state.typing && <span className="shrink-0 text-xs text-muted-foreground">Copies</span>}
            <button
              type="button"
              aria-label={`Skin tone: ${SKIN_TONES[tone].label}`}
              title="Skin tone"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setChoosingTone(true)}
              className={cn('grid size-8 shrink-0 place-items-center rounded-full text-xl leading-none hover:bg-foreground/[0.07]', EMOJI_FONT, focusRing)}
            >
              {SKIN_TONES[tone].swatch}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function cellId(index: number): string {
  return `emoji-picker-${index}`;
}

import { findEmoji, loadEmoji, searchEmoji, SKIN_TONES, withSkin } from '@/lib/emojiData';
import { chooseEmoji, emojiSkinTone, openEmojiPicker, setEmojiSkinTone } from '@/lib/emojiPicker';
import { CommandError, type Area } from './types';
import { command } from './util';

/**
 * `din emoji`: the emoji picker (src/lib/emojiPicker.ts), and typing an
 * emoji by name where the keyboard is, as the picker would.
 */
export const emojiArea: Area = {
  name: 'emoji',
  summary: 'Type emoji where the keyboard is, find them by name, and pick their skin tone',
  commands: [
    command('emoji', 'pick', 'Open the emoji picker by the caret (Super+.)', [], async () => {
      await openEmojiPicker();
      return { text: 'The emoji picker is open' };
    }),
    command('emoji', 'type', 'Type an emoji where the keyboard is, or copy it when no field has it', [
      { name: 'emoji', type: 'string', positional: true, rest: true, help: 'The emoji, or its name: "thumbs up", :fire:' },
    ], async (args) => {
      const text = args.list('emoji').join(' ');
      const found = findEmoji(await loadEmoji(), text);
      if (!found) throw new CommandError(`No emoji is called “${text}”. See din emoji search.`);
      const emoji = text.trim() === found.emoji || found.skins?.includes(text.trim()) ? text.trim() : withSkin(found, emojiSkinTone());
      const how = await chooseEmoji(emoji);
      return { data: { emoji, label: found.label, result: how }, text: how === 'typed' ? `Typed ${emoji}` : `Copied ${emoji}` };
    }),
    command('emoji', 'search', 'Find emoji by name or keyword', [
      { name: 'query', type: 'string', positional: true, rest: true, help: 'Words to find them by' },
      { name: 'limit', type: 'integer', optional: true, min: 1, max: 500, help: 'At most this many (20)' },
    ], async (args) => {
      const query = args.list('query').join(' ');
      if (!query.trim()) throw new CommandError('Say what to search for', 'usage');
      const tone = emojiSkinTone();
      const found = searchEmoji(await loadEmoji(), query).slice(0, args.optNumber('limit') ?? 20);
      const rows = found.map((e) => ({ emoji: withSkin(e, tone), label: e.label }));
      return { data: rows, text: rows.length ? rows.map((r) => `${r.emoji}\t${r.label}`).join('\n') : 'No emoji match' };
    }),
    command('emoji', 'skin-tone', 'Show or set the skin tone people and hands come in', [
      { name: 'tone', type: 'string', positional: true, optional: true, choices: SKIN_TONES.map((t) => t.id), help: 'The tone' },
    ], (args) => {
      const id = args.optString('tone');
      if (id) {
        const option = SKIN_TONES.find((t) => t.id === id);
        if (!option) throw new CommandError(`Unknown skin tone: ${id}`, 'usage');
        setEmojiSkinTone(option.tone);
      }
      const current = SKIN_TONES[emojiSkinTone()];
      return { data: { tone: current.id }, text: `${current.swatch} ${current.label}` };
    }),
  ],
};

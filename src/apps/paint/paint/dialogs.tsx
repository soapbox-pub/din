import { useState } from 'react';
import { cn } from '@/lib/utils';
import { bundledIconProps } from '@/shared/iconSizes';
import { RetroDialog } from './chrome';
import { CANVAS_PRESETS } from './presets';
import { hsl, unpack } from './raster';
import { FIELD, FOCUS, SUNKEN } from './styles';

/** Paint's dialogs for more than a question: Canvas Size, Edit Colors and About. */

export function AttributesDialog({
  width,
  height,
  onClose,
  onApply,
}: {
  width: number;
  height: number;
  onClose: () => void;
  onApply: (w: number, h: number, stretch: boolean) => void;
}) {
  const [w, setW] = useState(String(width));
  const [h, setH] = useState(String(height));
  const [stretch, setStretch] = useState(false);
  const wn = Number(w);
  const hn = Number(h);
  const valid = Number.isInteger(wn) && Number.isInteger(hn) && wn >= 1 && hn >= 1 && wn <= 8192 && hn <= 8192;
  const input = cn('h-[21px] w-20 bg-white px-1 text-black outline-none', FIELD, FOCUS);
  return (
    <RetroDialog title="Canvas Size" onClose={onClose} onOk={() => onApply(wn, hn, stretch)} okDisabled={!valid} className="w-72">
      <div className="space-y-3">
        <div className="grid grid-cols-[auto_1fr] items-center gap-x-2 gap-y-1.5">
          <label htmlFor="paint-width">Width:</label>
          <input id="paint-width" data-autofocus inputMode="numeric" value={w} onChange={(e) => setW(e.target.value)} className={input} />
          <label htmlFor="paint-height">Height:</label>
          <input id="paint-height" inputMode="numeric" value={h} onChange={(e) => setH(e.target.value)} className={input} />
        </div>
        <fieldset className="border border-[#808080] p-2 shadow-[1px_1px_#fff]">
          <legend className="px-1">Presets</legend>
          <div className="flex flex-wrap gap-1">
            {CANVAS_PRESETS.map((p) => (
              <button
                key={p.name}
                type="button"
                onClick={() => {
                  setW(String(p.width));
                  setH(String(p.height));
                }}
                className={cn('px-1 text-left underline decoration-dotted', FOCUS)}
              >
                {p.name}
              </button>
            ))}
          </div>
        </fieldset>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={stretch} onChange={(e) => setStretch(e.target.checked)} className="accent-[#000080]" />
          Stretch the picture to fit
        </label>
      </div>
    </RetroDialog>
  );
}

const BASIC_COLORS = [
  '#ff8080', '#ffff80', '#80ff80', '#00ff80', '#80ffff', '#0080ff', '#ff80c0', '#ff80ff',
  '#ff0000', '#ffff00', '#80ff00', '#00ff40', '#00ffff', '#0080c0', '#8080c0', '#ff00ff',
  '#804040', '#ff8040', '#00ff00', '#008080', '#004080', '#8080ff', '#800040', '#ff0080',
  '#800000', '#ff8000', '#008000', '#008040', '#0000ff', '#0000a0', '#800080', '#8000ff',
  '#400000', '#804000', '#004000', '#004040', '#000080', '#000040', '#400040', '#400080',
  '#000000', '#808000', '#808040', '#808080', '#408080', '#c0c0c0', '#202020', '#ffffff',
];

function toHsl(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)];
}

/** The Edit Colors dialog: basic colors, or mix your own. */
export function EditColorsDialog({
  color,
  onClose,
  onOk,
}: {
  color: string;
  onClose: () => void;
  onOk: (color: string) => void;
}) {
  const [value, setValue] = useState(color);
  const [hex, setHex] = useState(color);
  const [h, s, l] = toHsl(value);
  const set = (c: string) => {
    setValue(c);
    setHex(c);
  };
  const fromHsl = (nh: number, ns: number, nl: number) => set(unpack(hsl(nh, ns / 100, nl / 100)));
  const slider = (label: string, v: number, max: number, onChange: (n: number) => void, background: string) => (
    <label className="grid grid-cols-[4.5rem_1fr_2.5rem] items-center gap-2">
      <span>{label}</span>
      <input
        type="range"
        min={0}
        max={max}
        value={v}
        onChange={(e) => onChange(Number(e.target.value))}
        className="h-3 w-full cursor-pointer appearance-none accent-[#000080]"
        style={{ background }}
      />
      <span className="text-right tabular-nums">{v}</span>
    </label>
  );
  return (
    <RetroDialog title="Edit Colors" onClose={onClose} onOk={() => onOk(value)} className="w-[22rem]">
      <p className="mb-1">Basic colors:</p>
      <div className="grid grid-cols-8 gap-1">
        {BASIC_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={c}
            aria-pressed={value === c}
            onClick={() => set(c)}
            className={cn('h-4 w-full', SUNKEN, FOCUS, value === c && 'outline outline-1 outline-black outline-offset-1')}
            style={{ background: c }}
          />
        ))}
      </div>
      <div className="mt-3 space-y-1.5">
        {slider('Hue', h, 359, (v) => fromHsl(v, s, l), 'linear-gradient(to right, red, yellow, lime, cyan, blue, magenta, red)')}
        {slider('Saturation', s, 100, (v) => fromHsl(h, v, l), `linear-gradient(to right, hsl(${h} 0% ${l}%), hsl(${h} 100% ${l}%))`)}
        {slider('Lightness', l, 100, (v) => fromHsl(h, s, v), `linear-gradient(to right, #000, hsl(${h} ${s}% 50%), #fff)`)}
      </div>
      <div className="mt-3 flex items-center gap-2">
        <div className={cn('h-10 w-16 shrink-0', SUNKEN)} style={{ background: value }} aria-label="Color preview" role="img" />
        <label className="flex items-center gap-1">
          Hex:
          <input
            value={hex}
            onChange={(e) => {
              setHex(e.target.value);
              const v = e.target.value.trim().toLowerCase();
              const m = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/.exec(v);
              if (m) set(`#${m[1].length === 3 ? [...m[1]].map((ch) => ch + ch).join('') : m[1]}`);
            }}
            onBlur={() => setHex(value)}
            spellCheck={false}
            className={cn('h-[21px] w-20 bg-white px-1 font-mono text-black outline-none', FIELD, FOCUS)}
          />
        </label>
      </div>
    </RetroDialog>
  );
}

export function AboutDialog({ onClose }: { onClose: () => void }) {
  return (
    <RetroDialog title="About Paint" onClose={onClose} closeLabel="OK" className="w-[22rem]">
      <div className="flex gap-3">
        <img {...bundledIconProps('/icons/apps/paint.png')} alt="" className="size-12 shrink-0" />
        <div className="space-y-2">
          <p className="font-bold">Din Paint</p>
          <p>Version 1.0 for Din</p>
          <p>
            Pencils for pixels, stamps for silliness, and dynamite for fresh starts. Zoom way in, turn on the grid,
            pick the Underground palette and make a monster.
          </p>
          <p className="italic">* Despite everything, it’s still you.</p>
        </div>
      </div>
    </RetroDialog>
  );
}

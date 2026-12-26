import { useState } from 'react';
import { parseAmount, showAmount, type Unit } from './amounts';

export interface AmountEntry {
  unit: Unit;
  text: string;
  /** What's typed, in sats; null when it isn't an amount (or is dollars and the price isn't known). */
  sats: number | null;
  /** Everything there is, whatever's typed. */
  max: boolean;
  setText: (text: string) => void;
  setUnit: (unit: Unit) => void;
  setMax: (max: boolean) => void;
  /** Fill it in from a bitcoin: link's amount, which is in bitcoin. */
  setSats: (sats: number) => void;
}

/**
 * How much to send, as it's typed: in dollars while the price is known, as
 * Wallet shows amounts, or in BTC or sats. What's typed is never taken in
 * another unit than the one it was typed in: the price arriving (or going)
 * only changes the unit of an empty field.
 */
export function useAmount(price: number | null | undefined, initial?: number, everything = false): AmountEntry {
  const [entry, setEntry] = useState<{
    unit: Unit | null;
    text: string;
    /** What was typed before the unit was changed, to go back to it exactly: cents are coarser than sats. */
    typed?: { unit: Unit; text: string };
  }>(() => (initial ? { unit: 'btc', text: showAmount(initial, 'btc', null) } : { unit: null, text: '' }));
  const [max, setMax] = useState(everything);
  const unit = entry.unit ?? (price ? 'usd' : 'btc');
  const sats = parseAmount(entry.text, unit, price);

  return {
    unit,
    text: entry.text,
    sats,
    max,
    setText: (text) => setEntry({ unit, text }),
    setUnit: (next) => {
      if (next === unit) return;
      const typed = entry.typed ?? { unit, text: entry.text };
      if (typed.unit === next) setEntry({ unit: next, text: typed.text });
      else setEntry({ unit: next, text: sats === null ? '' : showAmount(sats, next, price), typed });
    },
    setMax,
    setSats: (value) => {
      setMax(false);
      setEntry({ unit: 'btc', text: showAmount(value, 'btc', null) });
    },
  };
}

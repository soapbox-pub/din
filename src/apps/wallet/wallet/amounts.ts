import { amountLines, formatBtc, parseBtc, parseUsd, plainUsd } from '@/shared/bitcoinAmounts';

export type Unit = 'usd' | 'btc' | 'sats';
export type Speed = 'fast' | 'normal' | 'slow';

export const SPEEDS: { value: Speed; label: string; wait: string }[] = [
  { value: 'fast', label: 'Fast', wait: 'about 10 minutes' },
  { value: 'normal', label: 'Normal', wait: 'about 30 minutes' },
  { value: 'slow', label: 'Slow', wait: 'about an hour' },
];

/** What someone typed as an amount, in sats, or null (dollars always are without a price). */
export function parseAmount(text: string, unit: Unit, price: number | null | undefined): number | null {
  if (unit === 'usd') return price ? parseUsd(text, price) : null;
  if (unit === 'btc') return parseBtc(text);
  const t = text.replace(/[\s,_]/g, '');
  return /^\d+$/.test(t) ? Number(t) : null;
}

/** An amount as it's typed in a unit; dollars are empty without a price. */
export function showAmount(sats: number, unit: Unit, price: number | null | undefined): string {
  if (unit === 'usd') return price ? plainUsd(sats, price) : '';
  return unit === 'btc' ? formatBtc(sats) : String(sats);
}

/** A short balance for a sidebar row or a menu: dollars, or bitcoin with no price yet. */
export function shortAmount(sats: number, price: number | null | undefined): string {
  return amountLines(sats, price).primary;
}

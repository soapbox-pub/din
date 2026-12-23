import { formatBtc, formatSats, formatUsd, parseBtc, parseUsd, plainUsd } from '@/shared/bitcoinAmounts';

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

/*
 * How Wallet shows an amount: what it's worth in dollars first, and the
 * bitcoin under or beside it, quieter. Until the price is known (or if it
 * can't be), the bitcoin takes the dollars' place.
 */

/** The amount's two lines: the prominent one (dollars, or bitcoin with no price) and the quiet one. */
export function amountLines(sats: number, price: number | null | undefined, sign = ''): { primary: string; secondary: string } {
  const abs = Math.abs(sats);
  return price
    ? { primary: `${sign}${formatUsd(abs, price)}`, secondary: `${sign}${formatBtc(abs)} BTC` }
    : { primary: `${sign}${formatBtc(abs)} BTC`, secondary: formatSats(abs) };
}

/** An amount in one line of text: "$12.34 (0.0002 BTC)". */
export function amountLabel(sats: number, price: number | null | undefined): string {
  const { primary, secondary } = amountLines(sats, price);
  return price ? `${primary} (${secondary})` : primary;
}

/** A short balance for a sidebar row or a menu: dollars, or bitcoin with no price yet. */
export function shortAmount(sats: number, price: number | null | undefined): string {
  return amountLines(sats, price).primary;
}

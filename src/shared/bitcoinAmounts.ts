/** Bitcoin amounts as people read and type them: BTC, sats, dollars. Small, so the desktop can show them without loading src/shared/bitcoin.ts. */

const SATS_PER_BTC = 100_000_000;

/** "0.0012345" for 123,450 sats: BTC with no trailing zeros. */
export function formatBtc(sats: number): string {
  const sign = sats < 0 ? '-' : '';
  const abs = Math.abs(sats);
  const whole = Math.floor(abs / SATS_PER_BTC);
  const frac = String(abs % SATS_PER_BTC).padStart(8, '0').replace(/0+$/, '');
  return `${sign}${whole}${frac ? `.${frac}` : ''}`;
}

/** "123,450 sats". */
export function formatSats(sats: number): string {
  return `${sats.toLocaleString()} ${Math.abs(sats) === 1 ? 'sat' : 'sats'}`;
}

/** What `sats` is worth at `price` dollars a bitcoin: "$12.34". */
export function formatUsd(sats: number, price: number): string {
  return ((sats / SATS_PER_BTC) * price).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
}

/** What `sats` is worth in dollars as someone would type it: "1234.50". */
export function plainUsd(sats: number, price: number): string {
  return ((sats / SATS_PER_BTC) * price).toFixed(2);
}

/**
 * Satoshis worth the dollars someone typed ("25", "$1,234.50", ".5") at
 * `price` dollars a bitcoin, or null if it isn't an amount of dollars. A
 * comma only counts between thousands: "12,50" isn't read as 1250.
 */
export function parseUsd(text: string, price: number): number | null {
  const m = /^\s*\$?\s*(\d{1,3}(?:,\d{3})+|\d*)(?:\.(\d{0,2}))?\s*$/.exec(text);
  if (!m || (!m[1] && !m[2]) || !(price > 0)) return null;
  const dollars = Number(`${m[1].replace(/,/g, '') || '0'}.${m[2] || '0'}`);
  const sats = Math.round((dollars / price) * SATS_PER_BTC);
  return Number.isSafeInteger(sats) ? sats : null;
}

/** Satoshis in a BTC amount someone typed ("0.001", ".5"), or null if it isn't one. */
export function parseBtc(text: string): number | null {
  const m = /^\s*(\d*)(?:\.(\d{0,8}))?\s*$/.exec(text);
  if (!m || (!m[1] && !m[2])) return null;
  return Number(m[1] || '0') * SATS_PER_BTC + Number((m[2] ?? '').padEnd(8, '0'));
}

/*
 * How Din shows an amount: what it's worth in dollars first, and the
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

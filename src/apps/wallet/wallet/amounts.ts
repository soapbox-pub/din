import { formatBtc, parseBtc } from '@/shared/bitcoinAmounts';

export type Unit = 'btc' | 'sats';
export type Speed = 'fast' | 'normal' | 'slow';

export const SPEEDS: { value: Speed; label: string; wait: string }[] = [
  { value: 'fast', label: 'Fast', wait: 'about 10 minutes' },
  { value: 'normal', label: 'Normal', wait: 'about 30 minutes' },
  { value: 'slow', label: 'Slow', wait: 'about an hour' },
];

/** What someone typed as an amount, in sats, or null. */
export function parseAmount(text: string, unit: Unit): number | null {
  if (unit === 'btc') return parseBtc(text);
  const t = text.replace(/[\s,_]/g, '');
  return /^\d+$/.test(t) ? Number(t) : null;
}

export function showAmount(sats: number, unit: Unit): string {
  return unit === 'btc' ? formatBtc(sats) : String(sats);
}

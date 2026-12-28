/**
 * How Wallet and the Web Browser's bitcoin: pages show an amount: what it's worth in dollars first, and the
 * bitcoin under or beside it, quieter. Until the price is known (or if it
 * can't be), the bitcoin takes the dollars' place.
 */
import { cn } from '@/lib/utils';
import { amountLines, formatSats } from '@/shared/bitcoinAmounts';

/** An amount in a row: dollars on top, bitcoin under them. */
export function Money({
  sats,
  price,
  sign,
  className,
  primaryClassName,
  align = 'end',
}: {
  sats: number;
  price: number | null | undefined;
  sign?: string;
  className?: string;
  primaryClassName?: string;
  align?: 'start' | 'end';
}) {
  const { primary, secondary } = amountLines(sats, price, sign);
  return (
    <span className={cn('block shrink-0 tabular-nums', align === 'end' ? 'text-right' : 'text-left', className)}>
      <span className={cn('block text-sm font-medium text-foreground', primaryClassName)}>{primary}</span>
      <span className="block text-xs text-muted-foreground">{secondary}</span>
    </span>
  );
}

/** A balance as an account's page leads with it. */
export function BalanceHero({ sats, price }: { sats: number; price: number | null | undefined }) {
  const { primary, secondary } = amountLines(sats, price);
  return (
    <>
      <p className="mt-1 font-[family-name:var(--font-title)] text-5xl font-semibold tracking-tight tabular-nums text-foreground">{primary}</p>
      <p className="mt-1 text-lg text-muted-foreground tabular-nums">
        {secondary}
        {price ? ` · ${formatSats(sats)}` : ''}
      </p>
    </>
  );
}

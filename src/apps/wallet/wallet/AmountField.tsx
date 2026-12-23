import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';
import { PillButton, SegmentedControl } from '@/shared/appChrome';
import { formatBtc, formatUsd } from '@/shared/bitcoinAmounts';
import { showAmount } from './amounts';
import type { AmountEntry } from './useAmount';

/** How much to send, in dollars, BTC or sats, or all of it; and what that is in the other money. */
export function AmountField({
  id,
  amount,
  price,
  planned,
  balance,
  canSendAll,
  busy,
  onEdit,
}: {
  id: string;
  amount: AmountEntry;
  price: number | null | undefined;
  /** What Send All comes to after the fee, once it's worked out. */
  planned: number | null;
  /** What there is to send, in words. */
  balance: string;
  canSendAll: boolean;
  busy: boolean;
  onEdit: () => void;
}) {
  const { unit, text, max } = amount;
  const sats = max ? planned : amount.sats;
  const noPrice = unit === 'usd' && !price;
  const other = sats && price ? (unit === 'usd' ? `${formatBtc(sats)} BTC. ` : `${formatUsd(sats, price)}. `) : '';
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id}>Amount</Label>
        <SegmentedControl
          label="Unit"
          value={unit}
          onValueChange={amount.setUnit}
          disabled={busy || max}
          options={[
            { value: 'usd', label: 'USD', disabled: !price },
            { value: 'btc', label: 'BTC' },
            { value: 'sats', label: 'sats' },
          ]}
        />
      </div>
      <div className="flex gap-2">
        <div className="relative min-w-0 flex-1">
          {unit === 'usd' && (
            <span className="pointer-events-none absolute inset-y-0 left-4 z-10 grid place-items-center text-base text-muted-foreground" aria-hidden>
              $
            </span>
          )}
          <Input
            id={id}
            inputMode={unit === 'sats' ? 'numeric' : 'decimal'}
            value={max ? (planned === null || noPrice ? 'Everything' : showAmount(planned, unit, price)) : text}
            onChange={(e) => {
              // The field has a $ of its own.
              amount.setText(unit === 'usd' ? e.target.value.replace(/^\s*\$\s*/, '') : e.target.value);
              onEdit();
            }}
            placeholder={unit === 'sats' ? '0' : '0.00'}
            autoComplete="off"
            disabled={busy || max}
            aria-invalid={!max && !noPrice && text.trim() !== '' && amount.sats === null}
            aria-describedby={`${id}-about`}
            className={cn('h-11 rounded-full px-4 text-base tabular-nums', unit === 'usd' && 'pl-8')}
          />
        </div>
        <PillButton className="h-11" onClick={() => amount.setMax(!max)} disabled={busy || !canSendAll} aria-pressed={max}>
          {max ? 'Enter Amount' : 'Send All'}
        </PillButton>
      </div>
      <p id={`${id}-about`} className="px-1 text-sm text-muted-foreground tabular-nums">
        {noPrice && !max ? 'The price of bitcoin isn’t known right now: enter the amount in BTC or sats. ' : other}
        {balance}
      </p>
    </div>
  );
}

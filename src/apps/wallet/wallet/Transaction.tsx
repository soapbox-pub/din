import type { ReactNode } from 'react';
import { ArrowDownLeft, ArrowUpRight, Bitcoin, Clock, Copy, ExternalLink, Tag } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { EmptyState, PillButton, StatusPill, ToolButton } from '@/shared/appChrome';
import { activityTitle, copyText } from '@/shared/bitcoinActivityText';
import { amountLabel, amountLines } from '@/shared/bitcoinAmounts';
import { Money } from '@/shared/BitcoinMoney';
import { feeRateLabel, txEffect, type TxCoin, type TxDetails } from '@/shared/bitcoinTx';
import { explorerUrl, type Activity } from '@/shared/esplora';
import { PanelGroup, PanelNote, PanelRow } from '@/shared/panelWindow';

/** What the page needs of the query that looks the transaction up. */
interface TxQuery {
  data: TxDetails | undefined;
  error: Error | null;
  refetch: () => unknown;
}

function ExplorerButton({ txid }: { txid: string }) {
  return (
    <PillButton onClick={() => window.open(explorerUrl('tx', txid))}>
      <ExternalLink aria-hidden />
      View on mempool.space
    </PillButton>
  );
}

/** A row whose value is words, at its end. */
function ValueRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <PanelRow label={label}>
      <span className="min-w-0 text-right text-sm text-muted-foreground tabular-nums">{children}</span>
    </PanelRow>
  );
}

/** A row whose value is long and wanted elsewhere: an address, the transaction's ID. */
function CopyRow({ label, value, what }: { label: string; value: string; what: string }) {
  return (
    <PanelRow label={label} detail={<span className="font-mono break-all select-text">{value}</span>}>
      <ToolButton label={`Copy ${what}`} onClick={() => copyText(value, what)}>
        <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
      </ToolButton>
    </PanelRow>
  );
}

/** The coins a transaction spent or made, the account's own marked. */
function Coins({ heading, coins, own, labels, price }: { heading: string; coins: TxCoin[]; own: ReadonlySet<string>; labels?: Record<string, string>; price: number | null | undefined }) {
  return (
    <PanelGroup heading={heading}>
      {coins.map((coin, i) => {
        const { address } = coin;
        const about = address && [own.has(address) ? 'This account' : null, labels?.[address]].filter(Boolean).join(' · ');
        return (
          <PanelRow
            key={i}
            label={address ? <span className="font-mono text-xs break-all select-text">{address}</span> : coin.mined ? 'Newly mined bitcoin' : 'No address (data or an unusual script)'}
            detail={about || undefined}
          >
            {!coin.mined && <Money sats={coin.value} price={price} />}
          </PanelRow>
        );
      })}
    </PanelGroup>
  );
}

/**
 * A transaction's page: what it did to the account, when, who with, the fee,
 * and every coin in it. What the activity list knows already (`item`) shows
 * at once, and the rest as it's looked up.
 */
export function TransactionView({
  txid,
  item,
  query,
  own,
  price,
  label,
  labels,
  onLabel,
}: {
  txid: string;
  item: Activity | undefined;
  query: TxQuery;
  /** The account's addresses, once they're known. */
  own: ReadonlySet<string> | undefined;
  price: number | null | undefined;
  /** The user's own label for it. */
  label?: string;
  /** Their labels for addresses. */
  labels?: Record<string, string>;
  onLabel?: () => void;
}) {
  const tx = query.data;
  const effect = tx && own ? txEffect(tx, own) : null;
  const touches = effect ? effect.touches : !!item;
  const net = effect?.net ?? item?.net ?? 0;
  const confirmed = tx?.confirmed ?? item?.confirmed ?? false;
  const known = !!effect || !!item;

  if (query.error && !tx) {
    return (
      <EmptyState
        title="The transaction couldn’t be loaded"
        className="m-auto"
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <PillButton variant="primary" onClick={() => void query.refetch()}>
              Try Again
            </PillButton>
            <ExplorerButton txid={txid} />
          </div>
        }
      >
        {query.error.message}
      </EmptyState>
    );
  }

  const received = net >= 0;
  const Icon = !touches ? Bitcoin : received ? ArrowDownLeft : ArrowUpRight;
  const lines = amountLines(net, price, received ? '+' : '−');
  const rate = tx && feeRateLabel(tx);
  const people = effect ? [...new Set(effect.others.flatMap((c) => c.address ?? []))] : [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6 px-4 pt-8 pb-8">
        <header className="flex flex-col items-center text-center">
          {known ? (
            <>
              <span className={cn('grid size-14 place-items-center rounded-full', touches && received ? 'bg-success/15 text-success' : 'bg-foreground/[0.07] text-foreground/80')}>
                <Icon className="size-6" strokeWidth={2} aria-hidden />
              </span>
              <h2 className="mt-3 max-w-full text-sm font-medium break-words text-muted-foreground">{label || (touches ? activityTitle({ net, confirmed }) : 'Transaction')}</h2>
              {touches && (
                <>
                  <p className={cn('mt-1 font-[family-name:var(--font-title)] text-4xl font-semibold tracking-tight tabular-nums', received ? 'text-success' : 'text-foreground')}>{lines.primary}</p>
                  <p className="mt-1 text-base text-muted-foreground tabular-nums">{lines.secondary}</p>
                </>
              )}
              {!confirmed && (
                <StatusPill className="mt-3">
                  <Clock className="size-3" aria-hidden />
                  Waiting to confirm
                </StatusPill>
              )}
              {!touches && <p className="mt-2 text-sm text-muted-foreground">It didn’t pay this account or spend from it.</p>}
            </>
          ) : (
            <>
              <Skeleton className="size-14 rounded-full" />
              <Skeleton className="mt-3 h-4 w-20" />
              <Skeleton className="mt-2 h-10 w-48" />
            </>
          )}
        </header>

        {tx && effect ? (
          <>
            <PanelGroup label="Details">
              <ValueRow label="Status">
                {!tx.confirmed
                  ? 'Waiting for a block to include it'
                  : tx.confirmations === null
                    ? 'Confirmed'
                    : `Confirmed, ${tx.confirmations.toLocaleString()} ${tx.confirmations === 1 ? 'confirmation' : 'confirmations'}`}
              </ValueRow>
              {tx.time && <ValueRow label="Date">{new Date(tx.time * 1000).toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' })}</ValueRow>}
              {touches &&
                (people.length === 1 ? (
                  <CopyRow label={received ? 'From' : 'To'} value={people[0]} what="Address" />
                ) : people.length > 1 ? (
                  <ValueRow label={received ? 'From' : 'To'}>{people.length.toLocaleString()} addresses, listed below</ValueRow>
                ) : effect.others.length === 0 ? (
                  <ValueRow label={received ? 'From' : 'To'}>This account</ValueRow>
                ) : null)}
              {/* What was paid and the fee add up to what left, when the fee was all the account's. */}
              {effect.paidFee && !received && -net > tx.fee && <ValueRow label="Amount">{amountLabel(-net - tx.fee, price)}</ValueRow>}
              <PanelRow label="Network fee" detail={[effect.paidFee ? null : touches && received ? 'Paid by the sender' : null, rate].filter(Boolean).join(' · ') || undefined}>
                <span className="text-right text-sm text-muted-foreground tabular-nums">{amountLabel(tx.fee, price)}</span>
              </PanelRow>
              {tx.height !== undefined && <ValueRow label="Block">{tx.height.toLocaleString()}</ValueRow>}
              <CopyRow label="Transaction ID" value={tx.txid} what="Transaction ID" />
            </PanelGroup>
            <Coins heading="Spent from" coins={tx.inputs} own={own!} labels={labels} price={price} />
            <Coins heading="Paid to" coins={tx.outputs} own={own!} labels={labels} price={price} />
            {price ? <PanelNote>Dollars are at today’s price, not the price when it was sent.</PanelNote> : null}
          </>
        ) : (
          <div className="space-y-2" aria-label="Loading the transaction">
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
            <Skeleton className="h-14 rounded-xl" />
          </div>
        )}

        <div className="flex flex-wrap justify-center gap-2">
          {onLabel && (
            <PillButton onClick={onLabel}>
              <Tag aria-hidden />
              {label ? 'Change Label…' : 'Label…'}
            </PillButton>
          )}
          <ExplorerButton txid={txid} />
        </div>
      </div>
    </div>
  );
}

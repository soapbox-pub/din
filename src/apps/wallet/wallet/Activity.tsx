import { useMemo } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, Copy, ExternalLink, ReceiptText, RefreshCw, Tag } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { cn, middleEllipsis } from '@/lib/utils';
import { EmptyState, PillButton, StatusPill } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { explorerUrl, type Activity as ActivityItem } from '@/shared/esplora';
import { activityTitle, copyText } from './activityText';
import { useActivity, useBalance, usePrice, useTransaction } from './data';
import { amountLabel } from './amounts';
import { BalanceHero, Money } from './Money';
import { TransactionView } from './Transaction';

const DAY_MS = 86_400_000;

function when(item: ActivityItem): string {
  if (!item.confirmed || !item.time) return 'Pending';
  const date = new Date(item.time * 1000);
  const age = Date.now() - date.getTime();
  if (age < DAY_MS && date.getDate() === new Date().getDate()) {
    return `Today, ${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  }
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
  });
}

/** What a row's right-click menu does with a transaction. */
function ActivityMenuItems({ item, onOpen, onLabel }: { item: ActivityItem; onOpen: () => void; onLabel?: () => void }) {
  return (
    <>
      <ContextMenuItem onSelect={onOpen}>
        <ReceiptText className="size-4.5" strokeWidth={1.75} aria-hidden />
        View Transaction
      </ContextMenuItem>
      {onLabel && (
        <ContextMenuItem onSelect={onLabel}>
          <Tag className="size-4.5" strokeWidth={1.75} aria-hidden />
          Label…
        </ContextMenuItem>
      )}
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => window.open(explorerUrl('tx', item.txid))}>
        <ExternalLink className="size-4.5" strokeWidth={1.75} aria-hidden />
        View on mempool.space
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => copyText(item.txid, 'Transaction ID')}>
        <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
        Copy Transaction ID
      </ContextMenuItem>
      {item.counterparty && (
        <ContextMenuItem onSelect={() => copyText(item.counterparty!, 'Address')}>
          <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
          {item.net < 0 ? 'Copy Recipient’s Address' : 'Copy Sender’s Address'}
        </ContextMenuItem>
      )}
    </>
  );
}

/** A transaction in a list: what it did, when, with whom, and its own label if it has one. */
export function ActivityRow({ item, price, label: own, onOpen, onLabel }: { item: ActivityItem; price: number | null | undefined; label?: string; onOpen: () => void; onLabel?: () => void }) {
  const received = item.net >= 0;
  const Icon = received ? ArrowDownLeft : ArrowUpRight;
  const label = own || activityTitle(item);
  return (
    <li>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            onClick={onOpen}
            className={cn('flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-foreground/5', focusRing)}
          >
            {/* Received is green, sent the text's own color; one still waiting has a clock on it. */}
            <span
              className={cn(
                'relative grid size-10 shrink-0 place-items-center rounded-full',
                received ? 'bg-success/15 text-success' : 'bg-foreground/[0.07] text-foreground/80',
              )}
            >
              <Icon className="size-4.5" strokeWidth={2} aria-hidden />
              {!item.confirmed && (
                <span className="absolute -right-0.5 -bottom-0.5 grid size-4.5 place-items-center rounded-full bg-background text-muted-foreground">
                  <Clock className="size-3.5" strokeWidth={2} aria-label="Waiting to confirm" />
                </span>
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-foreground">{label}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {when(item)}
                {item.counterparty && <> · {received ? 'from' : 'to'} <span className="font-mono">{middleEllipsis(item.counterparty, 18)}</span></>}
              </span>
            </span>
            <Money sats={item.net} price={price} sign={received ? '+' : '−'} primaryClassName={cn(received && 'text-success', !item.confirmed && 'opacity-70')} />
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-60">
          <ActivityMenuItems item={item} onOpen={onOpen} onLabel={onLabel} />
        </ContextMenuContent>
      </ContextMenu>
    </li>
  );
}

export function RowsSkeleton() {
  return (
    <ul className="space-y-1 px-3" aria-hidden>
      {[0, 1, 2, 3].map((i) => (
        <li key={i} className="flex items-center gap-3 py-2.5">
          <Skeleton className="size-10 rounded-full" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-3 w-40" />
          </div>
          <Skeleton className="h-4 w-20" />
        </li>
      ))}
    </ul>
  );
}

/**
 * The balance, and every transaction that touched the address; or the page
 * of one of them (`tx`), with the list kept behind it where it was scrolled.
 */
export function ActivityView({
  address,
  tx,
  onOpen,
  onSend,
  onReceive,
}: {
  address: string;
  tx: string | null;
  onOpen: (txid: string) => void;
  onSend: () => void;
  onReceive: () => void;
}) {
  const balance = useBalance(address);
  const activity = useActivity(address);
  const price = usePrice().data;
  const transaction = useTransaction(tx);
  const own = useMemo(() => new Set([address]), [address]);
  const total = balance.data ? balance.data.confirmed + balance.data.pending : 0;

  return (
    <>
      {tx && <TransactionView key={tx} txid={tx} item={activity.items.find((i) => i.txid === tx)} query={transaction} own={own} price={price} />}
      <div className={cn('min-h-0 flex-1 overflow-y-auto', tx && 'hidden')}>
        <div className="mx-auto w-full max-w-2xl px-4 pt-8 pb-6 @2xl:px-8">
          <header className="px-3">
            <h2 className="text-sm font-medium text-muted-foreground">Balance</h2>
            {balance.data ? (
              <>
                <BalanceHero sats={total} price={price} />
                {balance.data.pending !== 0 && (
                  <StatusPill className="mt-3">
                    <Clock className="size-3" aria-hidden />
                    {balance.data.pending > 0
                      ? `${amountLabel(balance.data.pending, price)} on its way`
                      : `${amountLabel(-balance.data.pending, price)} leaving, waiting to confirm`}
                  </StatusPill>
                )}
              </>
            ) : balance.isError ? (
              <div className="mt-2 space-y-3">
                <p className="text-sm text-muted-foreground">The Bitcoin network couldn’t be reached. {balance.error.message}</p>
                <PillButton size="sm" onClick={() => void balance.refetch()}>
                  <RefreshCw aria-hidden />
                  Try Again
                </PillButton>
              </div>
            ) : (
              <div className="mt-2 space-y-2" aria-label="Loading the balance">
                <Skeleton className="h-12 w-64" />
                <Skeleton className="h-5 w-40" />
              </div>
            )}
            <div className="mt-6 flex gap-2">
              <PillButton variant="primary" onClick={onSend} disabled={!balance.data || total <= 0}>
                <ArrowUpRight aria-hidden />
                Send
              </PillButton>
              <PillButton onClick={onReceive}>
                <ArrowDownLeft aria-hidden />
                Receive
              </PillButton>
            </div>
          </header>

          <section className="mt-10" aria-labelledby="wallet-activity">
            <h2 id="wallet-activity" className="px-3 pb-2 text-sm font-semibold text-foreground">
              Activity
            </h2>
            {activity.isPending ? (
              <RowsSkeleton />
            ) : activity.isError && activity.items.length === 0 ? (
              <EmptyState
                title="Your activity couldn’t be loaded"
                action={
                  <PillButton size="sm" onClick={() => void activity.refetch()}>
                    Try Again
                  </PillButton>
                }
              >
                {activity.error.message}
              </EmptyState>
            ) : activity.items.length === 0 ? (
              <EmptyState
                icon={ArrowDownLeft}
                title="No bitcoin yet"
                action={<PillButton onClick={onReceive}>Receive Bitcoin</PillButton>}
              >
                What’s sent to your address shows up here.
              </EmptyState>
            ) : (
              <>
                <ul className="space-y-0.5">
                  {activity.items.map((item) => (
                    <ActivityRow key={item.txid} item={item} price={price} onOpen={() => onOpen(item.txid)} />
                  ))}
                </ul>
                {activity.hasNextPage && (
                  <div className="mt-4 flex justify-center">
                    <PillButton size="sm" disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
                      {activity.isFetchingNextPage ? 'Loading…' : 'Show Older'}
                    </PillButton>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

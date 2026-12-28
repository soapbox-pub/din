import { useMemo } from 'react';
import { ArrowDownLeft, ArrowUpRight, Clock, RefreshCw } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { EmptyState, PillButton, StatusPill } from '@/shared/appChrome';
import { ActivityRow, RowsSkeleton } from '@/shared/BitcoinActivity';
import { amountLabel } from '@/shared/bitcoinAmounts';
import { BalanceHero } from '@/shared/BitcoinMoney';
import { useActivity, useBalance, usePrice, useTransaction } from './data';
import { TransactionView } from './Transaction';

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

import { useMemo, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Bitcoin, Clock, Copy, ExternalLink, RefreshCw, Search } from 'lucide-react';

import { OpenInApp } from '@/components/desktop/apps/OpenInApp';
import { QRCodeCanvas } from '@/components/ui/qrcode';
import { Skeleton } from '@/components/ui/skeleton';
import { useSchemeLinks } from '@/hooks/useSchemeLinks';
import { useToast } from '@/hooks/useToast';
import { parseBitcoinUri, type BitcoinLink } from '@/lib/bitcoinLinks';
import { cn } from '@/lib/utils';
import { EmptyState, PillButton, StatusPill, ToolButton } from '@/shared/appChrome';
import { focusRing, toolIcon } from '@/shared/appChromeStyles';
import { bitcoinQr, bitcoinUri } from '@/shared/bitcoin';
import { ActivityRow, RowsSkeleton } from '@/shared/BitcoinActivity';
import { amountLabel, formatBtc } from '@/shared/bitcoinAmounts';
import { BalanceHero, Money } from '@/shared/BitcoinMoney';
import { feeRateLabel, type TxCoin } from '@/shared/bitcoinTx';
import { explorerUrl, fetchActivity, fetchBalance, fetchBtcPrice, fetchTransaction, nextActivityPage } from '@/shared/esplora';
import { PanelError, PanelGroup, PanelNote, PanelRow } from '@/shared/panelWindow';

/** Looked at again this often while its tab is in front, so a payment shows as it arrives. */
const REFRESH_MS = 60_000;
/** Most coins of one side of a transaction listed at first. */
const COINS_SHOWN = 20;

/** How a page's lookups go: whether they may, whether its tab is in front, and whether they leave no trace. */
interface Lookup {
  enabled: boolean;
  active: boolean;
  isPrivate: boolean;
}

const queryOptions = ({ enabled, active, isPrivate }: Lookup) => ({
  enabled,
  refetchInterval: active ? REFRESH_MS : (false as const),
  staleTime: 10_000,
  retry: 1,
  ...(isPrivate ? { gcTime: 0 } : {}),
});

function usePrice(lookup: Lookup) {
  return useQuery({ ...queryOptions(lookup), queryKey: ['bitcoin-price'], queryFn: ({ signal }) => fetchBtcPrice(signal) }).data;
}

/**
 * A `bitcoin:` link in the Web Browser: the address it pays, what it asks
 * for and what's on the chain at it, with buttons to pay it in an app; or a
 * transaction. An internal page, painted over the tab's parked surface like a
 * nostr: link's. What's on the chain is asked of the servers Wallet asks
 * (src/shared/esplora.ts), who learn which address is of interest to whom, so
 * a private window asks first.
 */
export function BitcoinPage({
  uri,
  active,
  isPrivate,
  onOpen,
  onOpenInTab,
}: {
  uri: string;
  /** Its tab is the one in front. */
  active: boolean;
  isPrivate: boolean;
  /** Go to another link in this tab. */
  onOpen: (url: string) => void;
  onOpenInTab: (url: string) => void;
}) {
  const link = useMemo(() => parseBitcoinUri(uri), [uri]);
  // For this tab, for as long as it goes from one of these pages to another.
  const [allowed, setAllowed] = useState(false);
  const lookup: Lookup = { enabled: !isPrivate || allowed, active, isPrivate };
  const { toast } = useToast();

  const copy = (text: string, what: string) => {
    void navigator.clipboard?.writeText(text).then(
      () => toast({ title: `${what} copied` }),
      () => toast({ title: `Couldn’t copy the ${what.toLowerCase()}`, variant: 'destructive' }),
    );
  };

  const shown = !link ? uri : link.type === 'tx' ? link.txid : link.address;
  const what = !link ? 'Link' : link.type === 'tx' ? 'Transaction ID' : 'Address';
  const title = !link
    ? 'Not a valid Bitcoin link'
    : link.type === 'tx'
      ? 'Bitcoin transaction'
      : link.amount
        ? `Pay ${formatBtc(link.amount)} BTC`
        : 'Bitcoin address';

  return (
    // Opaque: the surface underneath is a white about:blank.
    <div className="@container absolute inset-0 overflow-auto bg-background px-6 py-12 text-foreground">
      <div className="mx-auto flex w-full max-w-xl flex-col gap-6 [&>*]:shrink-0">
        <header className="flex items-center gap-4">
          <div className="grid size-12 shrink-0 place-items-center rounded-full bg-pigment text-primary-foreground clay-pigment">
            <Bitcoin className="size-6" strokeWidth={1.75} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="font-[family-name:var(--font-title)] text-2xl font-semibold tracking-tight">{title}</h1>
            <p className="font-mono text-sm break-all text-muted-foreground select-text">{shown}</p>
          </div>
          <ToolButton label={`Copy ${what}`} onClick={() => copy(shown, what)}>
            <Copy {...toolIcon} aria-hidden />
          </ToolButton>
        </header>

        {!link ? (
          <EmptyState>
            {/^bitcoin:tx:/i.test(uri)
              ? 'A transaction’s ID is 64 letters and digits, from 0 to 9 and a to f. Part of this one may be missing.'
              : 'The address in this link has a mistake in it, or isn’t a Bitcoin one, so nothing can be sent to it. Part of it may be missing.'}
          </EmptyState>
        ) : (
          <>
            {link.type === 'address' && <Payment link={link} lookup={lookup} />}
            {!lookup.enabled ? (
              <EmptyState
                title="Not looked up"
                action={
                  <PillButton onClick={() => setAllowed(true)}>
                    <Search aria-hidden />
                    Look Up
                  </PillButton>
                }
              >
                This is a private window. Looking it up tells mempool.space, or blockstream.info when that doesn’t answer, which{' '}
                {link.type === 'tx' ? 'transaction' : 'address'} you’re interested in.
              </EmptyState>
            ) : link.type === 'tx' ? (
              <Transaction key={link.txid} txid={link.txid} lookup={lookup} onOpen={onOpen} onOpenInTab={onOpenInTab} />
            ) : (
              <OnChain key={link.address} address={link.address} lookup={lookup} onOpen={onOpen} onOpenInTab={onOpenInTab} onCopy={copy} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

/** What a link asks for, the code for a phone's wallet to scan, and the apps to pay it in. */
function Payment({ link, lookup }: { link: Extract<BitcoinLink, { type: 'address' }>; lookup: Lookup }) {
  const { handlersFor, defaultFor, setDefault, openWith } = useSchemeLinks();
  const price = usePrice(lookup);
  const apps = handlersFor('bitcoin');
  const asks = link.amount !== null || link.label !== null || link.message !== null;

  return (
    <>
      {link.unsupported && (
        <PanelError>This link says it can’t be paid without something Din doesn’t know about. Paying the address may not do what whoever made it expects.</PanelError>
      )}
      <div className="flex flex-col items-center gap-6 @md:flex-row @md:items-start">
        {/* A QR code reads best dark on white, whatever the theme. */}
        <div className="shrink-0 rounded-2xl bg-white p-4 clay">
          <QRCodeCanvas
            value={link.amount ? bitcoinUri(link.address, link.amount) : bitcoinQr(link.address)}
            size={160}
            level="M"
            className="block size-40"
          />
        </div>
        <div className="flex w-full min-w-0 flex-1 flex-col gap-4">
          {asks && (
            <PanelGroup label="What the link asks for" note={link.label || link.message ? 'These are the link’s own words. Din can’t check who made it.' : undefined}>
              {link.amount !== null && (
                <PanelRow label="Amount">
                  <Money sats={link.amount} price={price} />
                </PanelRow>
              )}
              {link.label && <PanelRow label="To" detail={<span className="break-words">{link.label}</span>} />}
              {link.message && <PanelRow label="For" detail={<span className="break-words">{link.message}</span>} />}
            </PanelGroup>
          )}
          {apps.length > 0 ? (
            <OpenInApp
              apps={apps}
              current={defaultFor('bitcoin')}
              always="Bitcoin Links"
              onOpen={(app, always) => {
                if (always) setDefault('bitcoin', app.id);
                openWith(app, link.payUri);
              }}
            />
          ) : (
            <p className="px-1 text-sm text-muted-foreground">No app on this computer opens Bitcoin links. Scan the code with a phone’s wallet to pay it.</p>
          )}
        </div>
      </div>
    </>
  );
}

function LoadFailed({ what, error, onRetry }: { what: string; error: Error; onRetry: () => void }) {
  return (
    <EmptyState
      title={`${what} couldn’t be loaded`}
      action={
        <PillButton onClick={onRetry}>
          <RefreshCw aria-hidden />
          Try Again
        </PillButton>
      }
    >
      {error.message}
    </EmptyState>
  );
}

function ExplorerButton({ kind, id, onOpenInTab }: { kind: 'tx' | 'address'; id: string; onOpenInTab: (url: string) => void }) {
  return (
    <div className="flex justify-center">
      <PillButton onClick={() => onOpenInTab(explorerUrl(kind, id))}>
        <ExternalLink aria-hidden />
        View on mempool.space
      </PillButton>
    </div>
  );
}

/** An address's balance and its transactions, newest first. */
function OnChain({
  address,
  lookup,
  onOpen,
  onOpenInTab,
  onCopy,
}: {
  address: string;
  lookup: Lookup;
  onOpen: (url: string) => void;
  onOpenInTab: (url: string) => void;
  onCopy: (text: string, what: string) => void;
}) {
  const price = usePrice(lookup);
  const balance = useQuery({
    ...queryOptions(lookup),
    queryKey: ['bitcoin-balance', address],
    queryFn: ({ signal }) => fetchBalance(address, signal),
  });
  const activity = useInfiniteQuery({
    ...queryOptions(lookup),
    queryKey: ['bitcoin-activity', address],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fetchActivity(address, pageParam, signal),
    getNextPageParam: nextActivityPage,
  });
  const items = useMemo(() => {
    const seen = new Set<string>();
    return (activity.data?.pages ?? []).flat().filter((a) => !seen.has(a.txid) && seen.add(a.txid));
  }, [activity.data]);

  const error = (!balance.data && balance.error) || (!activity.data && activity.error);
  if (error) {
    return (
      <LoadFailed
        what="Its balance"
        error={error}
        onRetry={() => {
          void balance.refetch();
          void activity.refetch();
        }}
      />
    );
  }

  return (
    <>
      <section aria-label="Balance" className="px-1">
        <h2 className="text-sm font-medium text-muted-foreground">Balance</h2>
        {balance.data ? (
          <>
            <BalanceHero sats={balance.data.confirmed + balance.data.pending} price={price} />
            {balance.data.pending !== 0 && (
              <StatusPill className="mt-3">
                <Clock className="size-3" aria-hidden />
                {balance.data.pending > 0
                  ? `${amountLabel(balance.data.pending, price)} on its way`
                  : `${amountLabel(-balance.data.pending, price)} leaving, waiting to confirm`}
              </StatusPill>
            )}
          </>
        ) : (
          <div className="mt-2 space-y-2" role="status" aria-label="Loading the balance">
            <Skeleton className="h-12 w-64 max-w-full" />
            <Skeleton className="h-5 w-40" />
          </div>
        )}
      </section>

      <section aria-label="Transactions">
        <h2 className="px-1 pb-2 text-sm font-semibold">
          Transactions
          {balance.data && balance.data.txCount > 0 && (
            <span className="font-normal text-muted-foreground"> · {balance.data.txCount.toLocaleString()}</span>
          )}
        </h2>
        {!activity.data ? (
          <RowsSkeleton />
        ) : items.length === 0 ? (
          <EmptyState>Nothing has been sent to this address yet.</EmptyState>
        ) : (
          <>
            <ul className="-mx-3 space-y-1">
              {items.map((item) => (
                <ActivityRow
                  key={item.txid}
                  item={item}
                  price={price}
                  onOpen={() => onOpen(`bitcoin:tx:${item.txid}`)}
                  onExplore={() => onOpenInTab(explorerUrl('tx', item.txid))}
                  onCopy={onCopy}
                />
              ))}
            </ul>
            {activity.hasNextPage && (
              <div className="mt-3 flex justify-center">
                <PillButton disabled={activity.isFetchingNextPage} onClick={() => void activity.fetchNextPage()}>
                  {activity.isFetchingNextPage ? 'Loading…' : 'Show More'}
                </PillButton>
              </div>
            )}
          </>
        )}
      </section>
      <ExplorerButton kind="address" id={address} onOpenInTab={onOpenInTab} />
    </>
  );
}

/** A row whose value is words, at its end. */
function ValueRow({ label, detail, children }: { label: string; detail?: string; children: ReactNode }) {
  return (
    <PanelRow label={label} detail={detail}>
      <span className="min-w-0 text-right text-sm text-muted-foreground tabular-nums">{children}</span>
    </PanelRow>
  );
}

/** One side of a transaction: the coins it spent, or the ones it made. */
function Coins({ heading, coins, price, onOpen }: { heading: string; coins: TxCoin[]; price: number | null | undefined; onOpen: (url: string) => void }) {
  const [all, setAll] = useState(false);
  const listed = all ? coins : coins.slice(0, COINS_SHOWN);
  return (
    <PanelGroup heading={heading}>
      {listed.map((coin, i) => {
        const { address } = coin;
        return (
          <PanelRow
            key={i}
            label={
              address ? (
                <button
                  type="button"
                  onClick={() => onOpen(`bitcoin:${address}`)}
                  className={cn('rounded-sm text-left font-mono text-xs break-all text-ink-accent hover:underline', focusRing)}
                >
                  {address}
                </button>
              ) : coin.mined ? (
                'Newly mined bitcoin'
              ) : (
                'No address (data or an unusual script)'
              )
            }
          >
            {!coin.mined && <Money sats={coin.value} price={price} />}
          </PanelRow>
        );
      })}
      {coins.length > listed.length && (
        <PanelRow label={`${(coins.length - listed.length).toLocaleString()} more`}>
          <PillButton size="sm" onClick={() => setAll(true)}>
            Show All
          </PillButton>
        </PanelRow>
      )}
    </PanelGroup>
  );
}

/** A transaction: how far along it is, the fee, and every coin in it. */
function Transaction({ txid, lookup, onOpen, onOpenInTab }: { txid: string; lookup: Lookup; onOpen: (url: string) => void; onOpenInTab: (url: string) => void }) {
  const price = usePrice(lookup);
  const { data: tx, error, refetch } = useQuery({
    ...queryOptions(lookup),
    queryKey: ['bitcoin-transaction', txid],
    queryFn: ({ signal }) => fetchTransaction(txid, signal),
  });

  if (!tx) {
    return error ? (
      <>
        <LoadFailed what="The transaction" error={error} onRetry={() => void refetch()} />
        <ExplorerButton kind="tx" id={txid} onOpenInTab={onOpenInTab} />
      </>
    ) : (
      <div className="space-y-2" role="status" aria-label="Loading the transaction">
        <Skeleton className="h-14 rounded-xl" />
        <Skeleton className="h-14 rounded-xl" />
        <Skeleton className="h-14 rounded-xl" />
      </div>
    );
  }

  const mined = tx.inputs.some((coin) => coin.mined);
  return (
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
        <PanelRow label="Total paid out">
          <Money sats={tx.outputs.reduce((sum, coin) => sum + coin.value, 0)} price={price} />
        </PanelRow>
        {!mined && (
          <ValueRow label="Network fee" detail={feeRateLabel(tx) ?? undefined}>
            {amountLabel(tx.fee, price)}
          </ValueRow>
        )}
        {tx.height !== undefined && <ValueRow label="Block">{tx.height.toLocaleString()}</ValueRow>}
      </PanelGroup>
      <Coins heading="Spent from" coins={tx.inputs} price={price} onOpen={onOpen} />
      <Coins heading="Paid to" coins={tx.outputs} price={price} onOpen={onOpen} />
      {price ? <PanelNote>Dollars are at today’s price, not the price when it was sent. Paid to usually includes the sender’s own change.</PanelNote> : null}
      <ExplorerButton kind="tx" id={txid} onOpenInTab={onOpenInTab} />
    </>
  );
}

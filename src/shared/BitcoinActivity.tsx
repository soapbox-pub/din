/** A list of the transactions that touched an address, for Wallet and the Web Browser's bitcoin: pages. */
import { ArrowDownLeft, ArrowUpRight, Clock, Copy, ExternalLink, ReceiptText, Tag } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { cn, middleEllipsis } from '@/lib/utils';
import { focusRing } from '@/shared/appChromeStyles';
import { activityTitle, copyText } from '@/shared/bitcoinActivityText';
import { Money } from '@/shared/BitcoinMoney';
import { explorerUrl, type Activity } from '@/shared/esplora';

const DAY_MS = 86_400_000;

function when(item: Activity): string {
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

/** What can be done with a row's transaction. */
interface RowActions {
  onOpen: () => void;
  onLabel?: () => void;
  /** See it on mempool.space; an app opens it as its own links do. */
  onExplore: () => void;
  /** Copy its ID or an address; an app says so with its own toast. */
  onCopy: (text: string, what: string) => void;
}

/** What a row's right-click menu does with a transaction. */
function ActivityMenuItems({ item, onOpen, onLabel, onExplore, onCopy }: RowActions & { item: Activity }) {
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
      <ContextMenuItem onSelect={onExplore}>
        <ExternalLink className="size-4.5" strokeWidth={1.75} aria-hidden />
        View on mempool.space
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => onCopy(item.txid, 'Transaction ID')}>
        <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
        Copy Transaction ID
      </ContextMenuItem>
      {item.counterparty && (
        <ContextMenuItem onSelect={() => onCopy(item.counterparty!, 'Address')}>
          <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
          {item.net < 0 ? 'Copy Recipient’s Address' : 'Copy Sender’s Address'}
        </ContextMenuItem>
      )}
    </>
  );
}

/** A transaction in a list: what it did, when, with whom, and its own label if it has one. */
export function ActivityRow({
  item,
  price,
  label: own,
  onOpen,
  onLabel,
  onExplore = () => window.open(explorerUrl('tx', item.txid)),
  onCopy = copyText,
}: Pick<RowActions, 'onOpen' | 'onLabel'> &
  Partial<RowActions> & {
    item: Activity;
    price: number | null | undefined;
    label?: string;
  }) {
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
          <ActivityMenuItems item={item} onOpen={onOpen} onLabel={onLabel} onExplore={onExplore} onCopy={onCopy} />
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

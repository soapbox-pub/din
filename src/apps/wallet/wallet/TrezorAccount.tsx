import { useMemo, useState, type FormEvent } from 'react';
import { ArrowDownLeft, ArrowUpRight, CircleCheck, Clock, Copy, Link, Loader2, ReceiptText, RefreshCw, ShieldCheck, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { QRCodeCanvas } from '@/components/ui/qrcode';
import { Skeleton } from '@/components/ui/skeleton';
import type { TrezorAccount, TrezorDevice, TrezorWallet } from '@/lib/trezor';
import { cn, middleEllipsis } from '@/lib/utils';
import { EmptyState, PillButton, SegmentedControl, StatusPill } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { bitcoinQr, bitcoinUri, formatBtc, parseRecipient } from '@/shared/bitcoin';
import { toast } from '@/shared/toast';
import {
  accountKind,
  accountName,
  nextAddress,
  PaymentUnsent,
  planTrezorPayment,
  sendFromTrezor,
  sendSigned,
  trezorFailure,
  verifyAddress,
  type SignedPayment,
  type TrezorPlan,
  type TrezorSendStage,
} from '@/shared/trezorWallet';
import { ActivityRow, RowsSkeleton } from '@/shared/BitcoinActivity';
import { copyText } from '@/shared/bitcoinActivityText';
import { amountLabel, amountLines } from '@/shared/bitcoinAmounts';
import { BalanceHero, Money } from '@/shared/BitcoinMoney';
import { AmountField } from './AmountField';
import { SPEEDS, type Speed } from './amounts';
import { usePrice } from './data';
import { TransactionView } from './Transaction';
import { useBlockbookFees, useRefreshTrezor, useTrezorAccount, useTrezorBridge, useTrezorTransaction, useTrezorUtxos } from './trezor';
import { TrezorConfirmBar } from './TrezorPrompts';
import { useAmount } from './useAmount';

export type AccountView = 'activity' | 'send' | 'receive';

interface AccountProps {
  server: string | null;
  wallet: TrezorWallet;
  account: TrezorAccount;
  /** The device holding it, when it's plugged in. */
  device: TrezorDevice | undefined;
}

/** A label of the user's own for a transaction or address: a quick question. */
export function LabelDialog({ title, initial, onClose, onSave }: { title: string; initial: string; onClose: () => void; onSave: (label: string) => Promise<void> }) {
  const [label, setLabel] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave(label.trim()).then(onClose, (err: unknown) => toast(trezorFailure(err), { destructive: true }));
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>Kept on this computer with the wallet. Leave it empty to take it off.</DialogDescription>
          </DialogHeader>
          <Input autoFocus aria-label="Label" value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A Trezor account's balance and every transaction that touched it; or the page of one (`tx`), over the list. */
export function TrezorActivityView({
  server,
  wallet,
  account,
  tx,
  onOpen,
  onView,
}: AccountProps & { tx: string | null; onOpen: (txid: string) => void; onView: (view: AccountView) => void }) {
  const bridge = useTrezorBridge();
  const query = useTrezorAccount(server, wallet, account);
  const price = usePrice().data;
  const [labeling, setLabeling] = useState<string | null>(null);
  const info = query.info;
  const total = info ? info.balance + info.pending : 0;
  const transaction = useTrezorTransaction(server, tx);
  const own = useMemo(() => info && new Set(info.addresses.map((a) => a.address)), [info]);

  return (
    <>
      {tx && (
        <TransactionView
          key={tx}
          txid={tx}
          item={query.transactions.find((i) => i.txid === tx)}
          // Which side of it is the account's takes the account's addresses too.
          query={own || !query.error ? transaction : { data: undefined, error: query.error, refetch: query.refetch }}
          own={own}
          price={price}
          label={wallet.labels[tx]}
          labels={wallet.labels}
          onLabel={bridge ? () => setLabeling(tx) : undefined}
        />
      )}
      <div className={cn('min-h-0 flex-1 overflow-y-auto', tx && 'hidden')}>
        <div className="mx-auto w-full max-w-2xl px-4 pt-8 pb-6 @2xl:px-8">
          <header className="px-3">
            <h2 className="text-sm font-medium text-muted-foreground">
              {accountName(account)} · {wallet.name}
            </h2>
            {info ? (
              <>
                <BalanceHero sats={total} price={price} />
                {info.pending !== 0 && (
                  <StatusPill className="mt-3">
                    <Clock className="size-3" aria-hidden />
                    {info.pending > 0 ? `${amountLabel(info.pending, price)} on its way` : `${amountLabel(-info.pending, price)} leaving, waiting to confirm`}
                  </StatusPill>
                )}
              </>
            ) : query.isError ? (
              <div className="mt-2 space-y-3">
                <p className="text-sm text-muted-foreground">The Bitcoin network couldn’t be reached. {query.error.message}</p>
                <PillButton size="sm" onClick={() => void query.refetch()}>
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
              <PillButton variant="primary" onClick={() => onView('send')} disabled={!info || total <= 0}>
                <ArrowUpRight aria-hidden />
                Send
              </PillButton>
              <PillButton onClick={() => onView('receive')}>
                <ArrowDownLeft aria-hidden />
                Receive
              </PillButton>
            </div>
          </header>

          <section className="mt-10" aria-labelledby="trezor-activity">
            <h2 id="trezor-activity" className="px-3 pb-2 text-sm font-semibold text-foreground">
              Activity
            </h2>
            {query.isPending ? (
              <RowsSkeleton />
            ) : query.isError && query.transactions.length === 0 ? (
              <EmptyState
                title="The activity couldn’t be loaded"
                action={
                  <PillButton size="sm" onClick={() => void query.refetch()}>
                    Try Again
                  </PillButton>
                }
              >
                {query.error.message}
              </EmptyState>
            ) : query.transactions.length === 0 ? (
              <EmptyState icon={ArrowDownLeft} title="No bitcoin yet" action={<PillButton onClick={() => onView('receive')}>Receive Bitcoin</PillButton>}>
                What’s sent to this account shows up here.
              </EmptyState>
            ) : (
              <>
                <ul className="space-y-0.5">
                  {query.transactions.map((item) => (
                    <ActivityRow key={item.txid} item={item} price={price} label={wallet.labels[item.txid]} onOpen={() => onOpen(item.txid)} onLabel={bridge ? () => setLabeling(item.txid) : undefined} />
                  ))}
                </ul>
                {query.hasNextPage && (
                  <div className="mt-4 flex justify-center">
                    <PillButton size="sm" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                      {query.isFetchingNextPage ? 'Loading…' : 'Show Older'}
                    </PillButton>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </div>
      {labeling && bridge && (
        <LabelDialog
          title="Label the transaction"
          initial={wallet.labels[labeling] ?? ''}
          onClose={() => setLabeling(null)}
          onSave={(label) => bridge.setLabel(wallet.key, labeling, label || null)}
        />
      )}
    </>
  );
}

/** The address in fours, easier to read aloud or check against the Trezor's screen. */
function groups(address: string): string[] {
  return address.match(/.{1,4}/g) ?? [address];
}

/**
 * The account's next unused address, derived here from its xpub, to be paid
 * at, and checked on the Trezor (which derives it itself) before it's given
 * out.
 */
export function TrezorReceiveView({ server, wallet, account, device }: AccountProps) {
  const bridge = useTrezorBridge();
  const query = useTrezorAccount(server, wallet, account);
  const [check, setCheck] = useState<{ address: string; state: 'checking' | 'ok' | 'failed'; message?: string } | null>(null);
  const next = useMemo(() => (query.info ? nextAddress(account, query.info, 0) : null), [account, query.info]);

  if (!next) {
    return query.isError ? (
      <EmptyState title="The address couldn’t be worked out" className="m-auto" action={<PillButton onClick={() => void query.refetch()}>Try Again</PillButton>}>
        {query.error.message}
      </EmptyState>
    ) : (
      <div className="mx-auto flex w-full max-w-md flex-col items-center gap-4 px-6 pt-10" aria-label="Loading">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="size-64 rounded-2xl" />
      </div>
    );
  }

  const checked = check?.address === next.address ? check : null;
  const runCheck = async () => {
    if (!bridge || !device) return;
    setCheck({ address: next.address, state: 'checking' });
    try {
      await verifyAddress(bridge, device, wallet, account, next.path, next.address);
      setCheck({ address: next.address, state: 'ok' });
    } catch (e) {
      setCheck({ address: next.address, state: 'failed', message: trezorFailure(e) });
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pt-10 pb-8 text-center">
          <h2 className="font-[family-name:var(--font-title)] text-2xl font-semibold text-foreground">Receive Bitcoin</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            {accountName(account)} on {wallet.name}. A new address each time keeps your payments apart.
          </p>
          <div className="mt-8 rounded-2xl bg-white p-4 clay">
            <QRCodeCanvas value={bitcoinQr(next.address)} size={224} level="M" className="block size-56" />
          </div>
          <p className="mt-6 flex max-w-sm flex-wrap justify-center gap-x-2.5 font-mono text-base leading-relaxed text-foreground" aria-label={`The address: ${next.address}`}>
            {groups(next.address).map((group, i) => (
              <span key={i} aria-hidden>
                {group}
              </span>
            ))}
          </p>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{next.path}</p>

          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <PillButton variant="primary" onClick={() => void runCheck()} disabled={!device || checked?.state === 'checking'}>
              {checked?.state === 'checking' ? <Loader2 className="animate-spin" aria-hidden /> : <ShieldCheck aria-hidden />}
              {checked?.state === 'ok' ? 'Check Again on Trezor' : 'Check on Trezor'}
            </PillButton>
            <PillButton onClick={() => copyText(next.address, 'Address')}>
              <Copy aria-hidden />
              Copy Address
            </PillButton>
            <PillButton onClick={() => copyText(bitcoinUri(next.address), 'Link')}>
              <Link aria-hidden />
              Copy Link
            </PillButton>
          </div>
          <div className="mt-6 min-h-10 text-sm" aria-live="polite">
            {checked?.state === 'ok' ? (
              <p className="flex items-center justify-center gap-1.5 text-foreground">
                <CircleCheck className="size-4.5 text-ink-accent" strokeWidth={1.75} aria-hidden />
                Your Trezor showed the same address.
              </p>
            ) : checked?.state === 'failed' ? (
              <p className="flex items-center justify-center gap-1.5 text-destructive">
                <ShieldAlert className="size-4.5" strokeWidth={1.75} aria-hidden />
                {checked.message}
              </p>
            ) : device ? (
              <p className="text-muted-foreground">Before giving it out, check it on your Trezor’s screen: that one can’t be changed by anything on this computer.</p>
            ) : (
              <p className="text-muted-foreground">Plug in your Trezor to check this address on its screen before giving it out.</p>
            )}
          </div>
        </div>
      </div>
      <TrezorConfirmBar className="mx-4 mb-4" />
    </div>
  );
}

const STAGE_LABEL: Record<TrezorSendStage, string> = {
  preparing: 'Preparing…',
  confirm: 'Confirm on your Trezor…',
  sending: 'Sending…',
};

/** What a launch fills Send in with (`din wallet send --account … --compose`). */
export interface TrezorSendSeed {
  to?: string;
  /** In sats. */
  amount?: number | 'max';
}

/**
 * Payments signed but not known to have gone out, by account: kept while the
 * window's open, whatever else it shows, so what's sent again is the same one.
 */
const unsentPayments = new Map<string, { payment: SignedPayment; reason: string }>();

/** Paying someone from a Trezor account: who, how much, how fast, which coins; the Trezor shows it and signs once confirmed on it. */
export function TrezorSendView({ server, wallet, account, device, seed, onDone, onView }: AccountProps & { seed?: TrezorSendSeed; onDone: () => void; onView: (txid: string) => void }) {
  const bridge = useTrezorBridge();
  const query = useTrezorAccount(server, wallet, account);
  const utxos = useTrezorUtxos(server, wallet, account);
  const fees = useBlockbookFees(server);
  const price = usePrice().data;
  const refresh = useRefreshTrezor();
  const [to, setTo] = useState(seed?.to ?? '');
  const entry = useAmount(price, typeof seed?.amount === 'number' ? seed.amount : seed?.to ? parseRecipient(seed.to)?.amount : undefined, seed?.amount === 'max');
  const [speed, setSpeed] = useState<Speed>('normal');
  const [coinControl, setCoinControl] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [stage, setStage] = useState<TrezorSendStage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ txid: string; plan: TrezorPlan; to: string } | null>(null);
  const accountKey = `${wallet.key}/${account.path}`;
  const [unsent, setUnsentState] = useState(() => unsentPayments.get(accountKey) ?? null);
  const setUnsent = (next: { payment: SignedPayment; reason: string } | null) => {
    if (next) unsentPayments.set(accountKey, next);
    else unsentPayments.delete(accountKey);
    setUnsentState(next);
  };

  const recipient = useMemo(() => parseRecipient(to), [to]);
  const amount = entry.max ? 'max' : entry.sats;
  const feeRate = fees.data?.[speed];
  const pool = useMemo(() => {
    const all = utxos.data ?? [];
    return coinControl ? all.filter((u) => picked.has(`${u.txid}:${u.vout}`)) : all;
  }, [utxos.data, coinControl, picked]);
  const available = pool.reduce((n, u) => n + u.value, 0);
  const change = useMemo(() => (query.info ? nextAddress(account, query.info, 1) : null), [account, query.info]);

  const preview = useMemo((): { plan: TrezorPlan } | { error: string } | null => {
    if (!recipient || amount === null || !utxos.data || !feeRate || !change) return null;
    try {
      return { plan: planTrezorPayment({ account, utxos: pool, to: recipient.address, amount, feeRate, change }) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [recipient, amount, utxos.data, feeRate, change, account, pool]);

  const busy = stage !== null;
  const ready = Boolean(preview && 'plan' in preview) && !busy && !!device && !!bridge;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !recipient || amount === null || !feeRate || !device || !bridge) return;
    setError(null);
    try {
      const result = await sendFromTrezor({
        bridge,
        server,
        device,
        wallet,
        account,
        to: recipient.address,
        amount,
        feeRate,
        coins: coinControl ? [...picked] : undefined,
        onStage: setStage,
      });
      setSent({ ...result, to: recipient.address });
      void refresh();
    } catch (e) {
      if (e instanceof PaymentUnsent) setUnsent({ payment: e.payment, reason: e.message });
      else setError(trezorFailure(e));
    } finally {
      setStage(null);
    }
  };

  const sendAgain = async () => {
    if (!unsent) return;
    const { payment } = unsent;
    setStage('sending');
    try {
      await sendSigned(server, payment.tx);
      setUnsent(null);
      setSent(payment);
      void refresh();
    } catch (e) {
      setUnsent({ payment, reason: e instanceof Error ? e.message : String(e) });
    } finally {
      setStage(null);
    }
  };

  if (unsent) {
    const { payment } = unsent;
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pt-16 pb-8 text-center">
          <Clock className="size-14 text-ink-accent" strokeWidth={1.5} aria-hidden />
          <h2 className="mt-4 font-[family-name:var(--font-title)] text-2xl font-semibold text-foreground">It may not have been sent</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            Your Trezor signed {amountLabel(payment.plan.amount, price)} to <span className="font-mono break-all">{payment.to}</span>, but the network didn’t say it took it.
          </p>
          <p className="mt-2 text-sm break-words text-muted-foreground" role="status">
            {unsent.reason}
          </p>
          <p className="mt-2 text-sm text-foreground">Sending it again can’t pay twice: it’s the same payment. A new one could, if this one did go out.</p>
          <p className="mt-2 font-mono text-xs break-all text-muted-foreground">{payment.txid}</p>
          <div className="mt-8 flex flex-wrap justify-center gap-2">
            <PillButton variant="primary" disabled={busy} onClick={() => void sendAgain()}>
              {busy ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
              {busy ? 'Sending…' : 'Send It Again'}
            </PillButton>
            <PillButton disabled={busy} onClick={() => copyText(payment.tx, 'Signed transaction')}>
              <Copy aria-hidden />
              Copy Transaction
            </PillButton>
            <PillButton disabled={busy} onClick={() => setUnsent(null)}>
              Start a New Payment
            </PillButton>
          </div>
        </div>
      </div>
    );
  }

  if (sent) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 pt-16 pb-8 text-center">
          <CircleCheck className="size-14 text-ink-accent" strokeWidth={1.5} aria-hidden />
          <h2 className="mt-4 font-[family-name:var(--font-title)] text-2xl font-semibold text-foreground">Sent {amountLines(sent.plan.amount, price).primary}</h2>
          {price ? <p className="mt-1 text-sm text-muted-foreground tabular-nums">{formatBtc(sent.plan.amount)} BTC</p> : null}
          <p className="mt-2 text-sm text-muted-foreground">
            It’s on its way to <span className="font-mono break-all">{sent.to}</span>, and confirms once a block includes it.
          </p>
          <p className="mt-1 text-sm text-muted-foreground">Network fee: {amountLabel(sent.plan.fee, price)}</p>
          <div className="mt-8 flex flex-wrap justify-center gap-2">
            <PillButton variant="primary" onClick={onDone}>
              Done
            </PillButton>
            <PillButton onClick={() => onView(sent.txid)}>
              <ReceiptText aria-hidden />
              View Transaction
            </PillButton>
          </div>
        </div>
      </div>
    );
  }

  const field = 'h-11 rounded-full px-4 text-base';
  const togglePick = (key: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <form onSubmit={submit} className="mx-auto flex w-full max-w-lg flex-col gap-6 px-6 pt-10 pb-8">
          <header>
            <h2 className="font-[family-name:var(--font-title)] text-2xl font-semibold text-foreground">Send Bitcoin</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              From {accountName(account)} on {wallet.name}
            </p>
          </header>

          <div className="space-y-2">
            <Label htmlFor="trezor-to">To</Label>
            <Input
              id="trezor-to"
              value={to}
              onChange={(e) => {
                setTo(e.target.value);
                setError(null);
                const parsed = parseRecipient(e.target.value);
                if (parsed?.amount && !entry.text) entry.setSats(parsed.amount);
              }}
              placeholder="A Bitcoin address, bitcoin: link or npub"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              aria-invalid={to.trim() !== '' && !recipient}
              className={cn(field, 'font-mono text-sm')}
            />
            {to.trim() !== '' &&
              (recipient ? (
                recipient.pubkey ? (
                  <p className="px-1 text-sm text-muted-foreground">
                    A Nostr account’s address: <span className="font-mono break-all">{recipient.address}</span>
                  </p>
                ) : recipient.label ? (
                  <p className="px-1 text-sm text-muted-foreground">{recipient.label}</p>
                ) : null
              ) : (
                <p className="px-1 text-sm text-destructive">That isn’t a Bitcoin address or Nostr account.</p>
              ))}
          </div>

          <AmountField
            id="trezor-amount"
            amount={entry}
            price={price}
            planned={preview && 'plan' in preview ? preview.plan.amount : null}
            balance={utxos.data ? `${amountLabel(available, price)} ${coinControl ? 'in the coins picked' : 'available'}` : utxos.isError ? 'The balance couldn’t be loaded' : 'Loading the balance…'}
            canSendAll={available > 0}
            busy={busy}
            onEdit={() => setError(null)}
          />

          <div className="space-y-2">
            <span className="text-sm font-medium">Speed</span>
            <SegmentedControl
              label="Speed"
              size="md"
              value={speed}
              onValueChange={setSpeed}
              disabled={busy}
              options={SPEEDS.map((s) => ({ value: s.value, label: s.label, title: `${s.label}: ${s.wait}` }))}
            />
            <p className="px-1 text-sm text-muted-foreground">
              {fees.data
                ? `Confirms in ${SPEEDS.find((s) => s.value === speed)!.wait}, at ${fees.data[speed]} sat/vB.`
                : fees.isError
                  ? 'Fee rates couldn’t be loaded.'
                  : 'Looking up fee rates…'}
            </p>
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox checked={coinControl} onCheckedChange={(on) => setCoinControl(on === true)} disabled={busy} />
              Choose which coins to spend
            </label>
            {coinControl && (
              <ul className="space-y-0.5 rounded-xl bg-muted/50 p-2" aria-label="Coins">
                {(utxos.data ?? []).length === 0 ? (
                  <li className="px-2 py-1.5 text-sm text-muted-foreground">{utxos.isPending ? 'Loading the coins…' : 'There are no coins to spend.'}</li>
                ) : (
                  [...(utxos.data ?? [])]
                    .sort((a, b) => b.value - a.value)
                    .map((u) => {
                      const key = `${u.txid}:${u.vout}`;
                      const label = wallet.labels[u.address] ?? wallet.labels[u.txid];
                      return (
                        <li key={key}>
                          <label className={cn('flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-foreground/5', focusRing)}>
                            <Checkbox checked={picked.has(key)} onCheckedChange={(on) => togglePick(key, on === true)} disabled={busy} />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-mono text-xs text-foreground">{middleEllipsis(u.address, 26)}</span>
                              <span className="block truncate text-xs text-muted-foreground">{label ?? (u.confirmations ? `${u.confirmations.toLocaleString()} confirmations` : 'Waiting to confirm')}</span>
                            </span>
                            <Money sats={u.value} price={price} />
                          </label>
                        </li>
                      );
                    })
                )}
              </ul>
            )}
          </div>

          {preview && (
            <div className="rounded-xl bg-muted/50 px-4 py-3 text-sm" aria-live="polite">
              {'plan' in preview ? (
                <dl className="space-y-1.5 tabular-nums">
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Network fee</dt>
                    <dd>{amountLabel(preview.plan.fee, price)}</dd>
                  </div>
                  {preview.plan.change > 0 && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Back to the account</dt>
                      <dd>{amountLabel(preview.plan.change, price)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-4 font-medium">
                    <dt>Total</dt>
                    <dd>{amountLabel(preview.plan.amount + preview.plan.fee, price)}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-destructive">{preview.error}</p>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}

          <div className="flex items-center gap-3">
            <PillButton type="submit" variant="primary" className="h-11 px-6 text-base" disabled={!ready}>
              {busy ? <Loader2 className="animate-spin" aria-hidden /> : <ArrowUpRight aria-hidden />}
              {busy ? STAGE_LABEL[stage] : 'Send'}
            </PillButton>
            {!busy && (
              <p className="text-xs text-muted-foreground">
                {device ? 'Your Trezor shows where it goes, and signs once you confirm on it.' : `Plug in the Trezor that holds ${wallet.name} to send.`}
              </p>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {accountKind(account.type).label} account · {middleEllipsis(account.path, 24)}
          </p>
        </form>
      </div>
      <TrezorConfirmBar className="mx-4 mb-4" />
    </div>
  );
}

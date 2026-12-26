import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Bitcoin,
  Check,
  ChevronLeft,
  ChevronsUpDown,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Signature,
  Trash2,
  Wallet as WalletIcon,
} from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import type { TrezorAccount, TrezorBridge, TrezorState, TrezorWallet } from '@/lib/trezor';
import { cn } from '@/lib/utils';
import { useWindowTitle, WindowControls, WindowDragRegion } from '@/sdk/react';
import { EmptyState, SidebarHeading, SidebarRow, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { isTxid } from '@/shared/bitcoinTx';
import { flushPane, focusRing, sidebarWidthClass, toolIcon } from '@/shared/appChromeStyles';
import { restoredState, saveState, useOnLaunch, windowLaunch, type Launch } from '@/shared/launch';
import { toast } from '@/shared/toast';
import { TrezorIcon } from '@/shared/TrezorIcon';
import { ACCOUNT_KINDS, accountName, addAccount, canSignMessages, deviceFor, openWallet, trezorFailure } from '@/shared/trezorWallet';
import { ActivityView } from './wallet/Activity';
import { useAddress, useBalance, usePrice, usePubkey, useRefresh } from './wallet/data';
import { DeviceWindow } from './wallet/DeviceWindow';
import { MenuItems, type MenuAction } from './wallet/MenuItems';
import { shortAmount } from './wallet/amounts';
import { ReceiveView } from './wallet/Receive';
import { SendView, type SendSeed } from './wallet/Send';
import { SignMessageWindow } from './wallet/SignMessageWindow';
import { balanceKey, findAccount, useRefreshTrezor, useTrezorBalances, useTrezorBridge, useTrezorState, walletTotal } from './wallet/trezor';
import { TrezorActivityView, TrezorReceiveView, TrezorSendView, type AccountView, type TrezorSendSeed } from './wallet/TrezorAccount';
import { TrezorDevicesView } from './wallet/TrezorDevices';
import { TrezorPrompts } from './wallet/TrezorPrompts';
import { openWalletWindow, useWalletWindowMessages, walletWindowOf } from './wallet/windows';

type Section = 'activity' | 'send' | 'receive';

type AccountType = TrezorAccount['type'];

/** What the window shows: the Nostr account's sections, a Trezor account, or the Trezors plugged in. In an account's activity, `tx` is the transaction whose page is open. */
type Selection =
  | { kind: 'nostr'; section: Section; tx?: string }
  | { kind: 'trezor'; wallet: string; account: string; view: AccountView; tx?: string }
  | { kind: 'devices' };

/** The picker's "device": the Nostr account, or one of the Trezor wallets kept, by its key. */
type DeviceKey = 'nostr' | string;

function deviceOf(selection: Selection, fallback: DeviceKey): DeviceKey {
  return selection.kind === 'trezor' ? selection.wallet : selection.kind === 'nostr' ? 'nostr' : fallback;
}

const ICON = '/icons/apps/wallet.png';

function isSection(value: unknown): value is Section {
  return value === 'activity' || value === 'send' || value === 'receive';
}

function isSelection(value: unknown): value is Selection {
  const s = value as Selection | null;
  if (!s || typeof s !== 'object') return false;
  if (s.kind !== 'devices' && s.tx !== undefined && !isTxid(s.tx)) return false;
  if (s.kind === 'nostr') return isSection(s.section);
  if (s.kind === 'trezor') return typeof s.wallet === 'string' && typeof s.account === 'string' && isSection(s.view);
  return s.kind === 'devices';
}

/**
 * What a launch asks for: a section of the Nostr account, and for Send who
 * and how much (`{ section: 'send', to, amount }`, amount in sats; `din
 * wallet send`); a Trezor account (`{ wallet, account, view }`, with the same
 * for its Send, where the amount may be 'max'); either's
 * transaction (`tx`, its ID; `din wallet transaction --show`); or the Trezors
 * (`{ trezor: true }`).
 */
function fromLaunch({ params }: Launch): { selection?: Selection; seed?: SendSeed; trezorSeed?: TrezorSendSeed } {
  if (params.trezor === true) return { selection: { kind: 'devices' } };
  const tx = isTxid(params.tx) ? params.tx : undefined;
  const to = typeof params.to === 'string' ? params.to : undefined;
  const amount = typeof params.amount === 'number' && Number.isSafeInteger(params.amount) && params.amount > 0 ? params.amount : undefined;
  if (typeof params.wallet === 'string' && typeof params.account === 'string') {
    const sum = params.amount === 'max' ? ('max' as const) : amount;
    return {
      selection: { kind: 'trezor', wallet: params.wallet, account: params.account, view: !tx && isSection(params.view) ? params.view : 'activity', tx },
      ...(to || sum ? { trezorSeed: { to, amount: sum } } : {}),
    };
  }
  if (tx) return { selection: { kind: 'nostr', section: 'activity', tx } };
  const section = isSection(params.section) ? params.section : undefined;
  if (to || amount) return { selection: { kind: 'nostr', section: section ?? 'send' }, seed: { to, amount } };
  return section ? { selection: { kind: 'nostr', section } } : {};
}

function initial(): { selection: Selection; seed?: SendSeed; trezorSeed?: TrezorSendSeed; device: DeviceKey } {
  const launch = fromLaunch(windowLaunch());
  const saved = restoredState() as { selection?: unknown; section?: unknown; device?: unknown } | null;
  const savedDevice = typeof saved?.device === 'string' ? saved.device : 'nostr';
  if (launch.selection) return { ...launch, selection: launch.selection, device: deviceOf(launch.selection, savedDevice) };
  if (isSelection(saved?.selection)) return { selection: saved.selection, device: deviceOf(saved.selection, savedDevice) };
  return { selection: { kind: 'nostr', section: isSection(saved?.section) ? saved.section : 'activity' }, device: 'nostr' };
}

/** A new name for a wallet or an account: a quick question. */
function RenameDialog({ title, initial, onClose, onRename }: { title: string; initial: string; onClose: () => void; onRename: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onRename(name.trim()).then(onClose, (err: unknown) => toast(trezorFailure(err), { destructive: true }));
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>Its name in Wallet. Leave it empty for the usual one.</DialogDescription>
          </DialogHeader>
          <Input autoFocus aria-label="Name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">Rename</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Adding an account to a wallet: which kind, a quick question. */
function AddAccountDialog({ wallet, onClose, onAdd }: { wallet: TrezorWallet; onClose: () => void; onAdd: (type: AccountType) => Promise<void> }) {
  const [type, setType] = useState<AccountType>('segwit');
  const [busy, setBusy] = useState(false);
  const kind = ACCOUNT_KINDS.find((k) => k.type === type)!;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    void onAdd(type).then(onClose, (err: unknown) => {
      setBusy(false);
      toast(trezorFailure(err), { destructive: true });
    });
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Add an account to “{wallet.name}”</DialogTitle>
            <DialogDescription>Its next unused account of the kind you choose. The Trezor gives Din its public key.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="wallet-account-kind">Kind of account</Label>
            <Select value={type} onValueChange={(v) => setType(v as AccountType)} disabled={busy}>
              <SelectTrigger id="wallet-account-kind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCOUNT_KINDS.map((k) => (
                  <SelectItem key={k.type} value={k.type}>
                    {k.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="px-1 text-sm text-muted-foreground">{kind.about}</p>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={busy}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Adding…' : 'Add Account'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type Pending =
  | { kind: 'add-account'; wallet: TrezorWallet }
  | { kind: 'rename-wallet'; wallet: TrezorWallet }
  | { kind: 'rename-account'; wallet: TrezorWallet; account: TrezorAccount }
  | { kind: 'forget'; wallet: TrezorWallet };

/** The actions on a wallet and its accounts, shared by their ⋯ and right-click menus. */
function useTrezorActions(state: TrezorState | undefined, onSelect: (selection: Selection) => void, onPending: (pending: Pending) => void) {
  const bridge = useTrezorBridge();
  const run = (work: () => Promise<unknown>, done?: string) =>
    void work().then(
      () => done && toast(done),
      (e: unknown) => toast(trezorFailure(e), { destructive: true }),
    );

  const walletActions = (wallet: TrezorWallet): MenuAction[][] => {
    const device = deviceFor(state, wallet);
    const ready = !!bridge && !!device;
    return [
      [
        { id: 'settings', label: 'Trezor Settings…', icon: Settings2, disabled: !device, onSelect: () => device && openWalletWindow({ window: 'device', device: device.id }) },
        {
          id: 'rescan',
          label: 'Look for New Accounts',
          icon: Search,
          disabled: !ready,
          onSelect: () =>
            run(async () => {
              const next = await openWallet(bridge!, state?.server ?? null, device!, { hidden: wallet.hidden, existing: state?.wallets });
              if (next.key !== wallet.key) throw new Error('That passphrase opens a different wallet');
            }, 'Up to date'),
        },
      ],
      [{ id: 'add', label: 'Add Account…', icon: Plus, disabled: !ready, onSelect: () => onPending({ kind: 'add-account', wallet }) }],
      [
        { id: 'rename', label: 'Rename…', icon: Pencil, disabled: !bridge, onSelect: () => onPending({ kind: 'rename-wallet', wallet }) },
        ...(wallet.hidden
          ? [
              {
                id: 'remember',
                label: wallet.temporary ? 'Remember on This Computer' : 'Don’t Remember on This Computer',
                icon: wallet.temporary ? Eye : EyeOff,
                disabled: !bridge || (!wallet.temporary && !device),
                onSelect: () =>
                  run(
                    () => bridge!.saveWallet({ ...wallet, temporary: !wallet.temporary }),
                    wallet.temporary ? 'It stays in Wallet when its Trezor is unplugged' : 'It leaves Wallet when its Trezor is unplugged',
                  ),
              },
            ]
          : []),
        { id: 'forget', label: 'Forget Wallet…', icon: Trash2, destructive: true, disabled: !bridge, onSelect: () => onPending({ kind: 'forget', wallet }) },
      ],
    ];
  };

  const accountActions = (wallet: TrezorWallet, account: TrezorAccount): MenuAction[][] => {
    const go = (view: AccountView) => () => onSelect({ kind: 'trezor', wallet: wallet.key, account: account.path, view });
    return [
      [
        { id: 'receive', label: 'Receive', icon: ArrowDownLeft, onSelect: go('receive') },
        { id: 'send', label: 'Send', icon: ArrowUpRight, onSelect: go('send') },
        { id: 'sign', label: 'Sign Message…', icon: Signature, disabled: !canSignMessages(account), onSelect: () => openWalletWindow({ window: 'sign', wallet: wallet.key, account: account.path }) },
      ],
      [
        {
          id: 'xpub',
          label: 'Copy Public Key (xpub)',
          icon: KeyRound,
          onSelect: () => void navigator.clipboard.writeText(account.xpub).then(() => toast('Public key copied: whoever has it sees all of this account’s history')),
        },
        { id: 'rename', label: 'Rename…', icon: Pencil, disabled: !bridge, onSelect: () => onPending({ kind: 'rename-account', wallet, account }) },
        {
          id: 'hide',
          label: 'Hide Account',
          icon: EyeOff,
          disabled: !bridge || wallet.accounts.length <= 1,
          onSelect: () => run(() => bridge!.saveWallet({ ...wallet, accounts: wallet.accounts.filter((a) => a.path !== account.path) }), 'Hidden. Look for New Accounts brings it back if it’s used.'),
        },
      ],
    ];
  };

  return { walletActions, accountActions };
}

/** A device's picture: Wallet's own for the Nostr account, a Trezor's (an eye shut on a hidden wallet's) for the rest. */
function DeviceIcon({ wallet, className }: { wallet: TrezorWallet | null; className?: string }) {
  if (!wallet) return <SidebarTitleIcon src={ICON} />;
  const Icon = wallet.hidden ? EyeOff : TrezorIcon;
  return (
    <span className={cn('grid size-6 shrink-0 place-items-center rounded-full bg-foreground/[0.08] text-ink-accent', className)} aria-hidden>
      <Icon className="size-3.5" strokeWidth={2} />
    </span>
  );
}

/** Whether a Trezor wallet's device is connected, as a dot. */
function ConnectionDot({ connected }: { connected: boolean }) {
  return (
    <span
      className={cn('size-2 shrink-0 rounded-full', connected ? 'bg-success' : 'bg-muted-foreground/40')}
      role="img"
      aria-label={connected ? 'Connected' : 'Not connected'}
      title={connected ? 'Connected' : 'Not connected: its accounts can be looked at, and it’s needed to send'}
    />
  );
}

/** A total as the picker shows it, a placeholder while it's worked out, or why there isn't one. */
function Total({ sats, price, className }: { sats: number | null | string; price: number | null | undefined; className?: string }) {
  if (typeof sats === 'string') return <span className={className}>{sats}</span>;
  if (sats === null) return <span aria-label="Loading the balance" className={cn('inline-block h-3 w-12 animate-pulse rounded bg-muted align-middle', className)} />;
  return <span className={cn('tabular-nums', className)}>{shortAmount(sats, price)}</span>;
}

/**
 * The sidebar's title: which device the sidebar shows (the Nostr account,
 * or a Trezor wallet), with its total, and a menu of the others.
 */
function DevicePicker({
  current,
  wallets,
  trezor,
  totals,
  price,
  menu,
  onPick,
  onDevices,
}: {
  current: TrezorWallet | null;
  wallets: TrezorWallet[];
  trezor: TrezorState | undefined;
  totals: { nostr: number | null | string; wallet: (wallet: TrezorWallet) => number | null };
  price: number | null | undefined;
  menu: MenuAction[][];
  onPick: (device: DeviceKey) => void;
  onDevices: (() => void) | null;
}) {
  const name = current?.name ?? 'Nostr account';
  const total = current ? totals.wallet(current) : totals.nostr;
  return (
    <ContextMenu>
      <DropdownMenu>
        <ContextMenuTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`${name}: choose a wallet`}
              className={cn('flex h-10 min-w-0 flex-1 items-center gap-2 rounded-xl px-1.75 text-left hover:bg-foreground/5', focusRing)}
            >
              <DeviceIcon wallet={current} />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="truncate font-[family-name:var(--font-title)] text-[15px] leading-5 font-medium text-foreground/90">{name}</span>
                  {current && <ConnectionDot connected={!!deviceFor(trezor, current)} />}
                </span>
                <Total sats={total} price={price} className="block text-xs leading-4 text-muted-foreground" />
              </span>
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden />
            </button>
          </DropdownMenuTrigger>
        </ContextMenuTrigger>
        <DropdownMenuContent align="start" className="w-72">
          <DropdownMenuLabel className="text-xs font-semibold text-muted-foreground">Wallets</DropdownMenuLabel>
          {[null, ...wallets].map((wallet) => {
            const chosen = wallet ? current?.key === wallet.key : !current;
            const sats = wallet ? totals.wallet(wallet) : totals.nostr;
            const connected = wallet ? !!deviceFor(trezor, wallet) : true;
            return (
              <DropdownMenuItem key={wallet?.key ?? 'nostr'} className="h-auto py-1.5" onSelect={() => onPick(wallet?.key ?? 'nostr')}>
                <DeviceIcon wallet={wallet} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate">{wallet?.name ?? 'Nostr account'}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {wallet ? `${wallet.hidden ? 'Hidden wallet' : wallet.model} · ${connected ? 'Connected' : 'Not connected'}` : 'Your account’s own bitcoin'}
                  </span>
                </span>
                <Total sats={sats} price={price} className="shrink-0 text-sm text-muted-foreground" />
                <Check className={cn('size-4 shrink-0', chosen ? 'text-foreground' : 'invisible')} aria-hidden />
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="truncate text-xs font-semibold text-muted-foreground">{name}</DropdownMenuLabel>
          <MenuItems groups={menu} kind="dropdown" />
          {onDevices && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onDevices}>
                <TrezorIcon className="size-4.5" strokeWidth={1.75} />
                {wallets.length ? 'Trezors…' : 'Connect a Trezor…'}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ContextMenuContent className="w-60">
        <MenuItems groups={menu} kind="context" />
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** An account's row: its name and its balance. */
function AccountRow({ label, sats, price, selected, onClick, menu }: { label: string; sats: number | null | string; price: number | null | undefined; selected: boolean; onClick: () => void; menu: MenuAction[][] }) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <SidebarRow
          icon={Bitcoin}
          label={label}
          selected={selected}
          onClick={onClick}
          trailing={<Total sats={sats} price={price} className={cn('shrink-0 text-xs', selected ? 'font-semibold' : 'text-muted-foreground')} />}
        />
      </ContextMenuTrigger>
      <ContextMenuContent className="w-60">
        <MenuItems groups={menu} kind="context" />
      </ContextMenuContent>
    </ContextMenu>
  );
}

function Sidebar({
  selection,
  current,
  onSelect,
  onPick,
  address,
  trezor,
  actions,
  onRefresh,
  className,
}: {
  selection: Selection;
  current: DeviceKey;
  onSelect: (selection: Selection) => void;
  onPick: (device: DeviceKey) => void;
  address: string | null;
  trezor: TrezorState | undefined;
  actions: ReturnType<typeof useTrezorActions> | null;
  onRefresh: () => void;
  className?: string;
}) {
  const price = usePrice().data;
  const balance = useBalance(address);
  const nostrTotal = balance.data ? balance.data.confirmed + balance.data.pending : address ? null : 'Not signed in';
  const wallets = trezor?.wallets ?? [];
  const balances = useTrezorBalances(trezor?.server ?? null, wallets);
  const wallet = current === 'nostr' ? null : (wallets.find((w) => w.key === current) ?? null);
  const connected = wallet ? !!deviceFor(trezor, wallet) : true;

  const nostrMenu: MenuAction[][] = [
    [
      { id: 'receive', label: 'Receive', icon: ArrowDownLeft, onSelect: () => onSelect({ kind: 'nostr', section: 'receive' }) },
      { id: 'send', label: 'Send', icon: ArrowUpRight, disabled: !address, onSelect: () => onSelect({ kind: 'nostr', section: 'send' }) },
    ],
    [
      {
        id: 'copy',
        label: 'Copy Address',
        icon: Copy,
        disabled: !address,
        onSelect: () => address && void navigator.clipboard.writeText(address).then(() => toast('Address copied')),
      },
    ],
  ];
  const menu = wallet && actions ? actions.walletActions(wallet) : nostrMenu;

  return (
    <nav aria-label="Wallet" className={cn('flex h-full shrink-0 flex-col', sidebarWidthClass, className)}>
      {/* The picker's icon sits where a sidebar title's does, over the rows' icons. */}
      <WindowDragRegion className="flex h-12 shrink-0 items-center gap-1 pr-2 pl-2">
        <DevicePicker
          current={wallet}
          wallets={wallets}
          trezor={trezor}
          totals={{ nostr: nostrTotal, wallet: (w) => walletTotal(balances, w) }}
          price={price}
          menu={menu}
          onPick={onPick}
          onDevices={actions ? () => onSelect({ kind: 'devices' }) : null}
        />
        <ToolButton label="Refresh" onClick={onRefresh}>
          <RefreshCw {...toolIcon} />
        </ToolButton>
      </WindowDragRegion>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
        <SidebarHeading>Accounts</SidebarHeading>
        {wallet ? (
          <>
            {wallet.accounts.map((account) => (
              <AccountRow
                key={account.path}
                label={accountName(account)}
                sats={balances.get(balanceKey(wallet, account)) ?? null}
                price={price}
                selected={selection.kind === 'trezor' && selection.wallet === wallet.key && selection.account === account.path}
                onClick={() => onSelect({ kind: 'trezor', wallet: wallet.key, account: account.path, view: 'activity' })}
                menu={actions ? actions.accountActions(wallet, account) : []}
              />
            ))}
            {actions && (
              <SidebarRow
                icon={Plus}
                label="Add Account…"
                disabled={!connected}
                title={connected ? undefined : `Connect the Trezor that holds ${wallet.name} to add an account`}
                className="disabled:opacity-50"
                onClick={() => actions.walletActions(wallet).flat().find((a) => a.id === 'add')?.onSelect()}
              />
            )}
          </>
        ) : (
          <AccountRow
            label="Bitcoin"
            sats={nostrTotal}
            price={price}
            selected={selection.kind === 'nostr'}
            onClick={() => onSelect({ kind: 'nostr', section: 'activity' })}
            menu={nostrMenu}
          />
        )}
      </div>
    </nav>
  );
}

/** The dialogs the sidebar's menus open. */
function PendingDialogs({
  pending,
  bridge,
  state,
  onClose,
  onForgotten,
  onSelect,
}: {
  pending: Pending | null;
  bridge: TrezorBridge | undefined;
  state: TrezorState | undefined;
  onClose: () => void;
  onForgotten: () => void;
  onSelect: (selection: Selection) => void;
}) {
  if (!pending || !bridge) return null;
  if (pending.kind === 'add-account') {
    const { wallet } = pending;
    return (
      <AddAccountDialog
        wallet={wallet}
        onClose={onClose}
        onAdd={async (type) => {
          const device = deviceFor(state, wallet);
          if (!device) throw new Error(`Connect the Trezor that holds ${wallet.name} first`);
          const account = await addAccount(bridge, device, wallet, type);
          onSelect({ kind: 'trezor', wallet: wallet.key, account: account.path, view: 'activity' });
        }}
      />
    );
  }
  if (pending.kind === 'rename-wallet') {
    const { wallet } = pending;
    return (
      <RenameDialog
        title={`Rename “${wallet.name}”`}
        initial={wallet.name}
        onClose={onClose}
        onRename={(name) => bridge.saveWallet({ ...wallet, name: name || (wallet.hidden ? 'Hidden wallet' : wallet.model) })}
      />
    );
  }
  if (pending.kind === 'rename-account') {
    const { wallet, account } = pending;
    return (
      <RenameDialog
        title={`Rename “${accountName(account)}”`}
        initial={account.name ?? accountName(account)}
        onClose={onClose}
        onRename={(name) =>
          bridge.saveWallet({ ...wallet, accounts: wallet.accounts.map((a) => (a.path === account.path ? { ...a, name: name && name !== accountName({ ...a, name: undefined }) ? name : undefined } : a)) })
        }
      />
    );
  }
  const { wallet } = pending;
  return (
    <AlertDialog open onOpenChange={(o) => !o && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Forget “{wallet.name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            Din forgets its accounts and your labels. The bitcoin stays on the Trezor, and opening the wallet again brings the accounts back.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-white hover:bg-destructive/90"
            onClick={() =>
              void bridge.removeWallet(wallet.key).then(
                () => {
                  onForgotten();
                  onClose();
                },
                (e: unknown) => toast(trezorFailure(e), { destructive: true }),
              )
            }
          >
            Forget
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function MainWindow() {
  const [{ selection, seed, trezorSeed, device: current }, setView] = useState(initial);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const { pubkey, loading } = usePubkey();
  const address = useAddress(pubkey);
  const refresh = useRefresh();
  const refreshTrezor = useRefreshTrezor();
  const bridge = useTrezorBridge();
  const trezor = useTrezorState();
  const state = trezor.data;

  useWindowTitle(null);
  useEffect(() => saveState({ selection, device: current }), [selection, current]);
  useWalletWindowMessages(() => void refreshTrezor());

  useOnLaunch((launch) => {
    // `din wallet sign-message --compose` asks for a window of its own.
    const child = walletWindowOf(launch.params);
    if (child) return openWalletWindow(child);
    const next = fromLaunch(launch);
    if (next.selection) setView((v) => ({ selection: next.selection!, seed: next.seed, trezorSeed: next.trezorSeed, device: deviceOf(next.selection!, v.device) }));
  });

  const go = (next: Selection) => {
    setView((v) => ({ selection: next, device: deviceOf(next, v.device) }));
    setSidebarOpen(false);
  };
  /** The picker's choice: the device's first account. */
  const pick = (device: DeviceKey) => {
    if (device === 'nostr') return go({ kind: 'nostr', section: 'activity' });
    const wallet = state?.wallets.find((w) => w.key === device);
    if (wallet?.accounts[0]) go({ kind: 'trezor', wallet: wallet.key, account: wallet.accounts[0].path, view: 'activity' });
  };
  const actions = useTrezorActions(state, go, setPending);
  // Send, Receive and a transaction are pages of an account: back goes to its activity.
  const back =
    selection.kind === 'trezor' && (selection.view !== 'activity' || selection.tx)
      ? () => go({ ...selection, view: 'activity', tx: undefined })
      : selection.kind === 'nostr' && (selection.section !== 'activity' || selection.tx)
        ? () => go({ kind: 'nostr', section: 'activity' })
        : null;

  let body;
  if (selection.kind === 'devices') {
    body = <TrezorDevicesView state={state} onOpened={(wallet) => wallet.accounts[0] && go({ kind: 'trezor', wallet: wallet.key, account: wallet.accounts[0].path, view: 'activity' })} />;
  } else if (selection.kind === 'trezor') {
    const found = findAccount(state, selection.wallet, selection.account);
    if (!found) {
      body = trezor.isPending ? null : (
        <EmptyState icon={WalletIcon} title="That account isn’t in Wallet anymore" className="m-auto" action={<Button onClick={() => go({ kind: 'devices' })}>Show Trezors</Button>} />
      );
    } else {
      const props = { server: state?.server ?? null, wallet: found.wallet, account: found.account, device: deviceFor(state, found.wallet) };
      const view = (v: AccountView) => go({ ...selection, view: v, tx: undefined });
      const open = (tx: string) => go({ ...selection, view: 'activity', tx });
      body =
        selection.view === 'send' ? (
          <TrezorSendView key={`${found.wallet.key}:${found.account.path}:${trezorSeed?.to ?? ''}:${trezorSeed?.amount ?? ''}`} {...props} seed={trezorSeed} onDone={() => view('activity')} onView={open} />
        ) : selection.view === 'receive' ? (
          <TrezorReceiveView key={`${found.wallet.key}:${found.account.path}`} {...props} />
        ) : (
          <TrezorActivityView key={`${found.wallet.key}:${found.account.path}`} {...props} tx={selection.tx ?? null} onOpen={open} onView={view} />
        );
    }
  } else if (loading) {
    body = (
      <div className="mx-auto w-full max-w-2xl space-y-3 px-8 pt-8" aria-label="Loading">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-12 w-64" />
      </div>
    );
  } else if (!pubkey || !address) {
    body = (
      <EmptyState icon={WalletIcon} title="Sign in to use your wallet" className="m-auto">
        Your Nostr account is a Bitcoin wallet too. Sign in to Din to see it.
      </EmptyState>
    );
  } else if (selection.section === 'send') {
    // Keyed so a new launch's recipient replaces what was typed.
    body = (
      <SendView
        key={`${pubkey}:${seed?.to ?? ''}:${seed?.amount ?? ''}`}
        pubkey={pubkey}
        address={address}
        seed={seed}
        onDone={() => go({ kind: 'nostr', section: 'activity' })}
        onView={(tx) => go({ kind: 'nostr', section: 'activity', tx })}
      />
    );
  } else if (selection.section === 'receive') {
    body = <ReceiveView address={address} pubkey={pubkey} />;
  } else {
    body = (
      <ActivityView
        address={address}
        tx={selection.tx ?? null}
        onOpen={(tx) => go({ kind: 'nostr', section: 'activity', tx })}
        onSend={() => go({ kind: 'nostr', section: 'send' })}
        onReceive={() => go({ kind: 'nostr', section: 'receive' })}
      />
    );
  }

  return (
    <div className="@container/wallet relative flex h-full w-full text-foreground">
      {/* The strip above the inset content still drags the window. */}
      <WindowDragRegion className="absolute inset-x-0 top-0 h-2" />
      <Sidebar
        selection={selection}
        current={current}
        onSelect={go}
        onPick={pick}
        address={address}
        trezor={state}
        actions={bridge ? actions : null}
        onRefresh={() => {
          void refresh();
          void refreshTrezor();
          void bridge?.refresh().catch(() => {});
        }}
        className={cn(
          sidebarOpen ? 'absolute inset-y-0 left-0 z-30 flex bg-background shadow-xl' : 'hidden',
          '@3xl/wallet:static @3xl/wallet:flex @3xl/wallet:bg-transparent @3xl/wallet:shadow-none',
        )}
      />
      {sidebarOpen && (
        <button type="button" aria-label="Close the sidebar" className="absolute inset-0 z-20 bg-background/40 @3xl/wallet:hidden" onClick={() => setSidebarOpen(false)} />
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <WindowDragRegion className="flex h-12 shrink-0 items-center gap-2 px-3">
          <ToolButton label="Show the sidebar" className="@3xl/wallet:hidden" onClick={() => setSidebarOpen(true)}>
            <PanelLeft {...toolIcon} />
          </ToolButton>
          {back && (
            <ToolButton label="Back to the account" title="Back" onClick={back}>
              <ChevronLeft {...toolIcon} aria-hidden />
            </ToolButton>
          )}
          <div className="min-w-2 flex-1" />
          <WindowControls />
        </WindowDragRegion>
        <main
          className={cn(
            '@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-t border-border/60 bg-background',
            '@3xl/wallet:mr-2 @3xl/wallet:mb-2 @3xl/wallet:rounded-2xl @3xl/wallet:border-t-0 @3xl/wallet:clay',
            flushPane,
          )}
        >
          {body}
        </main>
      </div>
      <TrezorPrompts />
      <PendingDialogs
        pending={pending}
        bridge={bridge}
        state={state}
        onSelect={go}
        onClose={() => setPending(null)}
        onForgotten={() => {
          if (pending?.kind === 'forget' && current === pending.wallet.key) go({ kind: 'nostr', section: 'activity' });
        }}
      />
    </div>
  );
}

/**
 * Wallet: the signed-in account's onchain bitcoin, and Trezor hardware
 * wallets'. A Nostr pubkey is a Taproot key, so the account already has an
 * address (src/shared/bitcoin.ts): this shows its balance and history from
 * an Esplora server (src/shared/esplora.ts), takes payments at it, and sends
 * from it, signing with Din's signer (`window.nostr.signPsbt`), whose prompt
 * shows where the money goes before anything is signed. A Trezor's accounts
 * are kept watch-only and read from Blockbook (src/shared/blockbook.ts);
 * the Trezor shows each payment and signs it once the user confirms on it
 * (src/shared/trezorWallet.ts, din.system.trezor). Child windows: a
 * Trezor's settings, and signing a message.
 */
export function Wallet() {
  const [kind] = useState(() => walletWindowOf(windowLaunch().params));
  if (kind?.window === 'device') return <DeviceWindow deviceId={kind.device} />;
  if (kind?.window === 'sign') return <SignMessageWindow walletKey={kind.wallet} accountPath={kind.account} initialMessage={kind.message} />;
  return <MainWindow />;
}

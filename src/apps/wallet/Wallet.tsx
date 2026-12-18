import { useEffect, useState, type ComponentType, type FormEvent } from 'react';
import {
  ArrowDownLeft,
  ArrowUpRight,
  Bitcoin,
  Copy,
  EyeOff,
  History,
  KeyRound,
  MoreHorizontal,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Signature,
  Trash2,
  Usb,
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
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import type { TrezorAccount, TrezorBridge, TrezorDevice, TrezorState, TrezorWallet } from '@/lib/trezor';
import { cn, middleEllipsis } from '@/lib/utils';
import { useWindowTitle, WindowControls, WindowDragRegion } from '@/sdk/react';
import { EmptyState, SidebarHeading, SidebarRow, SidebarTitle, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { flushPane, focusRing, sidebarWidthClass, toolIcon } from '@/shared/appChromeStyles';
import { formatBtc } from '@/shared/bitcoinAmounts';
import { restoredState, saveState, useOnLaunch, windowLaunch, type Launch } from '@/shared/launch';
import { toast } from '@/shared/toast';
import { ACCOUNT_KINDS, accountName, addAccount, deviceFor, openWallet, trezorFailure } from '@/shared/trezorWallet';
import { ActivityView } from './wallet/Activity';
import { useAddress, useBalance, usePubkey, useRefresh } from './wallet/data';
import { DeviceWindow } from './wallet/DeviceWindow';
import { MenuItems, type MenuAction } from './wallet/MenuItems';
import { ReceiveView } from './wallet/Receive';
import { SendView, type SendSeed } from './wallet/Send';
import { SignMessageWindow } from './wallet/SignMessageWindow';
import { findAccount, useRefreshTrezor, useTrezorBridge, useTrezorState } from './wallet/trezor';
import { TrezorActivityView, TrezorReceiveView, TrezorSendView, type AccountView } from './wallet/TrezorAccount';
import { TrezorDevicesView } from './wallet/TrezorDevices';
import { TrezorPrompts } from './wallet/TrezorPrompts';
import { openWalletWindow, useWalletWindowMessages, walletWindowOf } from './wallet/windows';

type Section = 'activity' | 'send' | 'receive';

/** What the window shows: the Nostr account's sections, a Trezor account, or the Trezors plugged in. */
type Selection = { kind: 'nostr'; section: Section } | { kind: 'trezor'; wallet: string; account: string; view: AccountView } | { kind: 'devices' };

const SECTIONS: { id: Section; label: string; icon: ComponentType<{ className?: string; strokeWidth?: number }> }[] = [
  { id: 'activity', label: 'Activity', icon: History },
  { id: 'send', label: 'Send', icon: ArrowUpRight },
  { id: 'receive', label: 'Receive', icon: ArrowDownLeft },
];

const ICON = '/icons/apps/wallet.png';

function isSection(value: unknown): value is Section {
  return value === 'activity' || value === 'send' || value === 'receive';
}

function isSelection(value: unknown): value is Selection {
  const s = value as Selection | null;
  if (!s || typeof s !== 'object') return false;
  if (s.kind === 'nostr') return isSection(s.section);
  if (s.kind === 'trezor') return typeof s.wallet === 'string' && typeof s.account === 'string' && isSection(s.view);
  return s.kind === 'devices';
}

/**
 * What a launch asks for: a section of the Nostr account, and for Send who
 * and how much (`{ section: 'send', to, amount }`, amount in sats; `din
 * wallet send`); a Trezor account (`{ wallet, account, view }`); or the
 * Trezors (`{ trezor: true }`).
 */
function fromLaunch({ params }: Launch): { selection?: Selection; seed?: SendSeed } {
  if (params.trezor === true) return { selection: { kind: 'devices' } };
  if (typeof params.wallet === 'string' && typeof params.account === 'string') {
    return { selection: { kind: 'trezor', wallet: params.wallet, account: params.account, view: isSection(params.view) ? params.view : 'activity' } };
  }
  const section = isSection(params.section) ? params.section : undefined;
  const to = typeof params.to === 'string' ? params.to : undefined;
  const amount = typeof params.amount === 'number' && Number.isSafeInteger(params.amount) && params.amount > 0 ? params.amount : undefined;
  if (to || amount) return { selection: { kind: 'nostr', section: section ?? 'send' }, seed: { to, amount } };
  return section ? { selection: { kind: 'nostr', section } } : {};
}

function initial(): { selection: Selection; seed?: SendSeed } {
  const launch = fromLaunch(windowLaunch());
  if (launch.selection) return { selection: launch.selection, seed: launch.seed };
  const saved = restoredState() as { selection?: unknown; section?: unknown } | null;
  if (isSelection(saved?.selection)) return { selection: saved.selection };
  return { selection: { kind: 'nostr', section: isSection(saved?.section) ? saved.section : 'activity' } };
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

type Pending =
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
      ACCOUNT_KINDS.map((kind) => ({
        id: `add-${kind.type}`,
        label: `Add ${kind.label} Account`,
        icon: Plus,
        disabled: !ready,
        onSelect: () =>
          run(async () => {
            const account = await addAccount(bridge!, device!, wallet, kind.type);
            onSelect({ kind: 'trezor', wallet: wallet.key, account: account.path, view: 'activity' });
          }),
      })),
      [
        { id: 'rename', label: 'Rename…', icon: Pencil, disabled: !bridge, onSelect: () => onPending({ kind: 'rename-wallet', wallet }) },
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
        { id: 'sign', label: 'Sign Message…', icon: Signature, onSelect: () => openWalletWindow({ window: 'sign', wallet: wallet.key, account: account.path }) },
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

function WalletSection({
  wallet,
  device,
  selection,
  onSelect,
  actions,
}: {
  wallet: TrezorWallet;
  device: TrezorDevice | undefined;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  actions: ReturnType<typeof useTrezorActions>;
}) {
  const groups = actions.walletActions(wallet);
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <SidebarHeading className="group mt-3 flex items-center gap-2 pr-1">
            <span className="min-w-0 flex-1 truncate" title={wallet.model}>
              {wallet.name}
            </span>
            <span
              className={cn('size-2 shrink-0 rounded-full', device ? 'bg-ink-accent' : 'bg-muted-foreground/40')}
              role="img"
              aria-label={device ? 'Plugged in' : 'Not plugged in'}
              title={device ? 'Plugged in' : 'Not plugged in'}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <ToolButton label={`${wallet.name} options`} className="size-6">
                  <MoreHorizontal className="size-4" strokeWidth={1.75} />
                </ToolButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <MenuItems groups={groups} kind="dropdown" />
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarHeading>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-60">
          <MenuItems groups={groups} kind="context" />
        </ContextMenuContent>
      </ContextMenu>
      {wallet.accounts.map((account) => {
        const selected = selection.kind === 'trezor' && selection.wallet === wallet.key && selection.account === account.path;
        return (
          <ContextMenu key={account.path}>
            <ContextMenuTrigger asChild>
              <SidebarRow icon={Bitcoin} label={accountName(account)} selected={selected} onClick={() => onSelect({ kind: 'trezor', wallet: wallet.key, account: account.path, view: 'activity' })} />
            </ContextMenuTrigger>
            <ContextMenuContent className="w-60">
              <MenuItems groups={actions.accountActions(wallet, account)} kind="context" />
            </ContextMenuContent>
          </ContextMenu>
        );
      })}
    </>
  );
}

function Sidebar({
  selection,
  onSelect,
  address,
  trezor,
  actions,
  onRefresh,
  className,
}: {
  selection: Selection;
  onSelect: (selection: Selection) => void;
  address: string | null;
  trezor: TrezorState | undefined;
  actions: ReturnType<typeof useTrezorActions> | null;
  onRefresh: () => void;
  className?: string;
}) {
  const balance = useBalance(address);
  const total = balance.data ? balance.data.confirmed + balance.data.pending : null;
  const plugged = trezor?.devices.length ?? 0;
  return (
    <nav aria-label="Wallet" className={cn('flex h-full shrink-0 flex-col', sidebarWidthClass, className)}>
      <SidebarTitle icon={<SidebarTitleIcon src={ICON} />} title="Wallet">
        <ToolButton label="Refresh" onClick={onRefresh}>
          <RefreshCw {...toolIcon} />
        </ToolButton>
      </SidebarTitle>
      <div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2">
        <SidebarHeading>Nostr account</SidebarHeading>
        {SECTIONS.map((s) => (
          <SidebarRow
            key={s.id}
            icon={s.icon}
            label={s.label}
            selected={selection.kind === 'nostr' && selection.section === s.id}
            onClick={() => onSelect({ kind: 'nostr', section: s.id })}
          />
        ))}
        {actions &&
          trezor?.wallets.map((wallet) => (
            <WalletSection key={wallet.key} wallet={wallet} device={deviceFor(trezor, wallet)} selection={selection} onSelect={onSelect} actions={actions} />
          ))}
        {actions && (
          <>
            <SidebarHeading className="mt-3">Hardware wallets</SidebarHeading>
            <SidebarRow
              icon={Usb}
              label={trezor?.wallets.length ? 'Trezor' : 'Connect a Trezor'}
              selected={selection.kind === 'devices'}
              onClick={() => onSelect({ kind: 'devices' })}
              trailing={plugged ? <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{plugged}</span> : null}
            />
          </>
        )}
      </div>
      {address && (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <button
              type="button"
              onClick={() => onSelect({ kind: 'nostr', section: 'receive' })}
              className={cn('m-2 rounded-xl px-3 py-2.5 text-left hover:bg-foreground/5', focusRing)}
            >
              <span className="block text-xs text-muted-foreground">Nostr account</span>
              {total === null ? (
                <span aria-label="Loading the balance" className="my-0.5 block h-4 w-24 animate-pulse rounded-md bg-muted" />
              ) : (
                <span className="block text-sm font-medium tabular-nums text-foreground">{formatBtc(total)} BTC</span>
              )}
              <span className="block truncate font-mono text-xs text-muted-foreground">{middleEllipsis(address, 22)}</span>
            </button>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-48">
            <ContextMenuItem onSelect={() => void navigator.clipboard.writeText(address).then(() => toast('Address copied'))}>
              <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
              Copy Address
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    </nav>
  );
}

/** The dialogs the sidebar's menus open. */
function PendingDialogs({ pending, bridge, onClose, onForgotten }: { pending: Pending | null; bridge: TrezorBridge | undefined; onClose: () => void; onForgotten: () => void }) {
  if (!pending || !bridge) return null;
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
  const [{ selection, seed }, setView] = useState(initial);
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
  useEffect(() => saveState({ selection }), [selection]);
  useWalletWindowMessages(() => void refreshTrezor());

  useOnLaunch((launch) => {
    // `din wallet sign-message --compose` asks for a window of its own.
    const child = walletWindowOf(launch.params);
    if (child) return openWalletWindow(child);
    const next = fromLaunch(launch);
    if (next.selection) setView({ selection: next.selection, seed: next.seed });
  });

  const go = (next: Selection) => {
    setView({ selection: next });
    setSidebarOpen(false);
  };
  const actions = useTrezorActions(state, go, setPending);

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
      const view = (v: AccountView) => go({ ...selection, view: v });
      body =
        selection.view === 'send' ? (
          <TrezorSendView key={`${found.wallet.key}:${found.account.path}`} {...props} onDone={() => view('activity')} />
        ) : selection.view === 'receive' ? (
          <TrezorReceiveView key={`${found.wallet.key}:${found.account.path}`} {...props} />
        ) : (
          <TrezorActivityView {...props} onView={view} />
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
      />
    );
  } else if (selection.section === 'receive') {
    body = <ReceiveView address={address} pubkey={pubkey} />;
  } else {
    body = <ActivityView address={address} onSend={() => go({ kind: 'nostr', section: 'send' })} onReceive={() => go({ kind: 'nostr', section: 'receive' })} />;
  }

  return (
    <div className="@container/wallet relative flex h-full w-full text-foreground">
      {/* The strip above the inset content still drags the window. */}
      <WindowDragRegion className="absolute inset-x-0 top-0 h-2" />
      <Sidebar
        selection={selection}
        onSelect={go}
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
        onClose={() => setPending(null)}
        onForgotten={() => {
          if (selection.kind === 'trezor' && pending?.kind === 'forget' && selection.wallet === pending.wallet.key) go({ kind: 'devices' });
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
  if (kind?.window === 'sign') return <SignMessageWindow walletKey={kind.wallet} accountPath={kind.account} />;
  return <MainWindow />;
}

/**
 * Wallet's view of din.system.trezor and of Blockbook: the Trezors plugged
 * in and the wallets kept (replaced whenever main says they changed), and
 * each Trezor account's balance, history, coins and fee rates.
 */
import { useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TrezorAccount, TrezorBridge, TrezorState, TrezorWallet } from '@/lib/trezor';
import { useDin, useDocumentVisible } from '@/sdk/react';
import { getAccount, getFeeRates, getTransaction, getUtxos, type AccountTx } from '@/shared/blockbook';
import { accountDescriptor } from '@/shared/trezorWallet';

const KEY = ['trezor'] as const;

export function useTrezorBridge(): TrezorBridge | undefined {
  return useDin().system.trezor;
}

/**
 * What's plugged in and the wallets kept. Asked again now and then while
 * the window shows, which also keeps main watching for Trezors.
 */
export function useTrezorState() {
  const bridge = useTrezorBridge();
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  useEffect(() => bridge?.onChanged((state) => queryClient.setQueryData([...KEY, 'state'], state)), [bridge, queryClient]);
  return useQuery({
    queryKey: [...KEY, 'state'],
    queryFn: () => bridge!.state(),
    enabled: !!bridge,
    refetchInterval: visible ? 30_000 : false,
  });
}

/** A wallet and account from the state, by the wallet's key and the account's path. */
export function findAccount(state: TrezorState | undefined, key: string, path: string): { wallet: TrezorWallet; account: TrezorAccount } | null {
  const wallet = state?.wallets.find((w) => w.key === key);
  const account = wallet?.accounts.find((a) => a.path === path);
  return wallet && account ? { wallet, account } : null;
}

const REFRESH_MS = 30_000;
const PAGE = 25;

/** An account's balance, addresses and history, a page at a time. */
export function useTrezorAccount(server: string | null, wallet: TrezorWallet, account: TrezorAccount) {
  const visible = useDocumentVisible();
  const descriptor = accountDescriptor(account, wallet.fingerprint);
  const query = useInfiniteQuery({
    queryKey: [...KEY, 'account', server, descriptor],
    initialPageParam: 1,
    queryFn: ({ pageParam, signal }) => getAccount(server, descriptor, { page: pageParam, pageSize: PAGE, signal }),
    getNextPageParam: (last) => (last.page < last.totalPages ? last.page + 1 : undefined),
    refetchInterval: visible ? REFRESH_MS : false,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });
  const first = query.data?.pages[0];
  const transactions = useMemo(() => {
    const seen = new Set<string>();
    return (query.data?.pages ?? []).flatMap((p) => p.transactions).filter((t: AccountTx) => !seen.has(t.txid) && seen.add(t.txid));
  }, [query.data]);
  return { ...query, info: first, transactions };
}

/** A transaction in full, from the server the accounts are read from; `null` looks nothing up. */
export function useTrezorTransaction(server: string | null, txid: string | null) {
  const visible = useDocumentVisible();
  return useQuery({
    queryKey: [...KEY, 'transaction', server, txid],
    enabled: txid !== null,
    queryFn: ({ signal }) => getTransaction(server, txid!, signal),
    refetchInterval: visible ? REFRESH_MS : false,
    refetchOnWindowFocus: true,
    staleTime: 10_000,
  });
}

/** The key `useTrezorBalances` gives an account's balance by. */
export function balanceKey(wallet: TrezorWallet, account: TrezorAccount): string {
  return `${wallet.key}/${account.path}`;
}

/**
 * Every account's balance in sats (confirmed and on its way), by
 * `balanceKey`, for the device picker and the sidebar: read from its xpub,
 * so a wallet whose Trezor isn't connected has one too.
 */
export function useTrezorBalances(server: string | null, wallets: TrezorWallet[]): Map<string, number> {
  const visible = useDocumentVisible();
  const list = wallets.flatMap((wallet) => wallet.accounts.map((account) => ({ key: balanceKey(wallet, account), descriptor: accountDescriptor(account, wallet.fingerprint) })));
  return useQueries({
    queries: list.map(({ descriptor }) => ({
      queryKey: [...KEY, 'balance', server, descriptor],
      queryFn: ({ signal }: { signal: AbortSignal }) => getAccount(server, descriptor, { pageSize: 1, signal }).then((info) => info.balance + info.pending),
      refetchInterval: visible ? REFRESH_MS : (false as const),
      staleTime: 10_000,
    })),
    combine: (results) => {
      const byAccount = new Map<string, number>();
      results.forEach((r, i) => {
        if (r.data !== undefined) byAccount.set(list[i].key, r.data);
      });
      return byAccount;
    },
  });
}

/** A wallet's total, once every one of its accounts' balances is known. */
export function walletTotal(balances: Map<string, number>, wallet: TrezorWallet): number | null {
  let total = 0;
  for (const account of wallet.accounts) {
    const sats = balances.get(balanceKey(wallet, account));
    if (sats === undefined) return null;
    total += sats;
  }
  return total;
}

/** An account's unspent coins. */
export function useTrezorUtxos(server: string | null, wallet: TrezorWallet, account: TrezorAccount) {
  const descriptor = accountDescriptor(account, wallet.fingerprint);
  return useQuery({
    queryKey: [...KEY, 'utxos', server, descriptor],
    queryFn: ({ signal }) => getUtxos(server, descriptor, signal),
    refetchInterval: REFRESH_MS,
    staleTime: 10_000,
  });
}

export function useBlockbookFees(server: string | null) {
  return useQuery({
    queryKey: [...KEY, 'fees', server],
    queryFn: ({ signal }) => getFeeRates(server, signal),
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
}

/** Look at a Trezor account again now: after sending, or Refresh. */
export function useRefreshTrezor(): () => Promise<void> {
  const client = useQueryClient();
  return () =>
    Promise.all([
      client.invalidateQueries({ queryKey: [...KEY, 'account'] }),
      client.invalidateQueries({ queryKey: [...KEY, 'balance'] }),
      client.invalidateQueries({ queryKey: [...KEY, 'utxos'] }),
      client.invalidateQueries({ queryKey: [...KEY, 'transaction'] }),
      client.invalidateQueries({ queryKey: [...KEY, 'state'] }),
    ]).then(() => {});
}

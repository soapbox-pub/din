import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { ankh, getAnkhBridge, rememberAnkhProfile, rememberedAnkhProfile, type AnkhAccount, type AnkhProfile } from '@/lib/ankh';
import { bringToFront, getFront, onFrontChanged } from '@/lib/frontProtocol';
import { useLoggedInAccounts } from '@/hooks/useLoggedInAccounts';

const STATE_KEY = ['ankh', 'state'] as const;

/**
 * The Ankh accounts on this computer, and what the account menu does with
 * them. Kept up to date with whatever changes them: nostrd, or Din.
 */
export function useAnkhAccounts() {
  const queryClient = useQueryClient();
  const bridge = getAnkhBridge();
  const { data: state, isLoading } = useQuery({
    queryKey: STATE_KEY,
    queryFn: ankh.state,
    enabled: !!bridge,
    staleTime: Infinity,
    retry: 2,
  });

  const refresh = useCallback(() => queryClient.invalidateQueries({ queryKey: STATE_KEY }), [queryClient]);
  useEffect(
    () =>
      bridge?.onChanged(() => {
        void refresh();
        void queryClient.invalidateQueries({ queryKey: ['ankh', 'profile'] });
      }),
    [bridge, queryClient, refresh],
  );

  const current = state?.accounts.find((a) => a.active);

  const switchTo = useCallback(async (identity: string) => {
    await ankh.setActive(identity);
    bringToFront('ankh');
    await refresh();
  }, [refresh]);

  const signOut = useCallback(async () => {
    await ankh.setActive(null);
    await refresh();
  }, [refresh]);

  const remove = useCallback(async (identity: string, password?: string) => {
    await ankh.remove(identity, password);
    await refresh();
  }, [refresh]);

  /** Signs in with a secret or a key; for an account that's here already, switches to it. */
  const add = useCallback(async (credential: string, fresh = false): Promise<AnkhAccount> => {
    const account = await ankh.add(credential, fresh);
    bringToFront('ankh');
    await refresh();
    return account;
  }, [refresh]);

  return {
    /** Whether Din can have Ankh accounts at all: not in a plain browser. */
    available: !!bridge,
    isLoading,
    state,
    accounts: state?.accounts ?? [],
    /** The one signed in. */
    current,
    others: state?.accounts.filter((a) => !a.active) ?? [],
    add,
    switchTo,
    signOut,
    remove,
  };
}

/**
 * Whose picture and name the desktop shows, where it can show only one: of the
 * Nostr and Ankh accounts signed in, the one the user picked last.
 */
export function useFrontAccount() {
  const front = useSyncExternalStore(onFrontChanged, getFront);
  const { currentUser } = useLoggedInAccounts();
  const { current } = useAnkhAccounts();
  return {
    ankh: current && (front === 'ankh' || !currentUser) ? current : undefined,
    nostr: currentUser && !(current && front === 'ankh') ? currentUser : undefined,
  };
}

export function useAnkhProfile(identity: string | undefined) {
  const { data, isLoading } = useQuery({
    queryKey: ['ankh', 'profile', identity ?? ''],
    queryFn: async () => {
      const profile = (await ankh.profile(identity!)) ?? {};
      rememberAnkhProfile(identity!, profile);
      return profile;
    },
    enabled: !!identity && !!getAnkhBridge(),
    initialData: () => (identity ? rememberedAnkhProfile(identity) : undefined),
    initialDataUpdatedAt: 0,
    staleTime: 10 * 60_000,
    retry: 1,
  });
  const picture = useAnkhPicture(data?.picture);
  return { profile: data ?? {}, name: data?.name?.trim() || 'Anonymous', picture, isLoading };
}

/** The types of picture that a browser only ever draws: an SVG could hold more than that. */
const DRAWN = /^image\/(?:webp|png|jpeg|gif|avif|bmp)$/;
const MAX_PICTURE_BYTES = 524_288;

/** A profile's picture as a URL to show, once it's known to be the one that the profile names. */
function useAnkhPicture(picture: AnkhProfile['picture']): string | undefined {
  const { data } = useQuery({
    queryKey: ['ankh', 'picture', picture?.cid ?? ''],
    queryFn: async () => {
      const { url, type, cid, size } = picture!;
      const [{ rawCid }, response] = await Promise.all([
        import('@ankh-protocol/ankh/codec'),
        fetch(url, { signal: AbortSignal.timeout(10_000), credentials: 'omit', referrerPolicy: 'no-referrer' }),
      ]);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (!response.ok || bytes.length !== size || rawCid(bytes) !== cid) throw new Error('Not the picture that was named');
      return URL.createObjectURL(new Blob([bytes], { type }));
    },
    enabled: !!picture && DRAWN.test(picture.type) && picture.size <= MAX_PICTURE_BYTES && picture.url.startsWith('https://'),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: 1,
  });
  return data;
}

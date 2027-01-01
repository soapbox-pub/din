import { useSyncExternalStore, type ComponentProps, type ComponentType } from 'react';
import { nip19 } from 'nostr-tools';
import { AtSign, KeyRound, LogOut, UserMinus } from 'lucide-react';

import { AnkhAvatar, AnkhPersonRow } from '@/components/auth/AnkhPerson';
import { trayFooterButton, trayRowClass } from '@/components/desktop/trayPanel';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PopoverClose } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { useAnkhAccounts, useAnkhProfile } from '@/hooks/useAnkh';
import { useAuthor } from '@/hooks/useAuthor';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useNostrd } from '@/hooks/useNostrd';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import { useToast } from '@/hooks/useToast';
import { ankh, ankhProfileUrl, describeAnkhError, shortIdentity, type AnkhAccount } from '@/lib/ankh';
import { getNostrAccount, onNostrAccountChanged, setNostrAccount } from '@/lib/ankhSigner/nostrKey';
import { cn } from '@/lib/utils';

const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => {});

/**
 * Makes the Nostr key that comes with an Ankh account one of Nostr's accounts
 * too. Only where nostrd keeps both, and never unless it's asked for. Null if
 * there's nothing to offer.
 */
function useItsNostrKey(account: AnkhAccount): (() => void) | null {
  const { state } = useAnkhAccounts();
  const { status } = useNostrd();
  const { toast } = useToast();
  if (state?.where !== 'nostrd' || !account.nostr || !status || status.accounts.includes(account.nostr)) return null;
  return () =>
    void ankh.importNostrKey(account.identity).then(
      () => toast({ title: 'Its Nostr account is here too', description: 'It’s among your accounts in this menu.' }),
      (error: unknown) => toast({ title: 'Couldn’t add its Nostr account', description: describeAnkhError(error), variant: 'destructive' }),
    );
}

const OWN = 'own';

/**
 * Whom sites get when they ask an Ankh account for its Nostr key: its own, or
 * one of the user's Nostr accounts. Null if there's nothing to choose from.
 */
function useNostrChoice(account: AnkhAccount) {
  const { users } = useCurrentUser();
  const { status } = useNostrd();
  const { toast } = useToast();
  const chosen = useSyncExternalStore(onNostrAccountChanged, () => getNostrAccount(account.identity));
  const here = new Set([...users.map((u) => u.pubkey), ...(status?.accounts ?? [])]);
  // One that was chosen and has gone is still what's chosen.
  const pubkeys = [...new Set([...here, ...(chosen ? [chosen] : [])])].filter((pubkey) => pubkey !== account.nostr);
  if (pubkeys.length === 0) return null;
  return {
    chosen,
    here,
    pubkeys,
    choose: (value: string) => {
      const pubkey = value === OWN ? null : value;
      if (pubkey === chosen) return;
      setNostrAccount(account, pubkey);
      toast({ title: 'Nostr account changed', description: 'Sites that use this Ankh account have to ask again before they use Nostr.' });
    },
  };
}

function NostrName({ pubkey }: { pubkey: string }) {
  const metadata = useAuthor(pubkey).data?.metadata;
  return <bdi className="truncate">{metadata?.display_name?.trim() || metadata?.name?.trim() || `${nip19.npubEncode(pubkey).slice(0, 12)}…`}</bdi>;
}

/** The choice, in either kind of menu. */
function NostrChoices({
  account,
  choice: { chosen, here, pubkeys, choose },
  Group,
  Item,
}: {
  account: AnkhAccount;
  choice: NonNullable<ReturnType<typeof useNostrChoice>>;
  Group: ComponentType<ComponentProps<typeof DropdownMenuRadioGroup>>;
  Item: ComponentType<ComponentProps<typeof DropdownMenuRadioItem>>;
}) {
  return (
    <Group value={chosen ?? OWN} onValueChange={choose}>
      <Item value={OWN}>{account.nostr ? 'Its own' : 'None'}</Item>
      {pubkeys.map((pubkey) => (
        <Item key={pubkey} value={pubkey}>
          <NostrName pubkey={pubkey} />
          {!here.has(pubkey) && <span className="shrink-0 text-muted-foreground">(not signed in)</span>}
        </Item>
      ))}
    </Group>
  );
}

/** The Ankh account in front, at the top of the account panel. */
export function AnkhAccountHeader({ account }: { account: AnkhAccount }) {
  const { identity } = account;
  const { profile, name, isLoading } = useAnkhProfile(identity);
  const openUrl = useOpenUrl();
  return (
    <>
      <div className="h-16 w-full bg-gradient-to-br from-primary/25 to-primary/5" />
      <div className="px-3 pb-2">
        <AnkhAvatar identity={identity} className="-mt-8 size-16 border-4 border-popover shadow-sm" fallbackClassName="text-lg" />
        <div className="mt-2 min-w-0">
          {isLoading ? <Skeleton className="h-5 w-32" /> : <bdi className="block truncate text-base font-semibold text-foreground">{name}</bdi>}
          <p className="truncate text-xs text-muted-foreground" title={identity}>Ankh · {shortIdentity(identity)}</p>
          {profile.about && <p className="mt-1.5 line-clamp-2 text-xs text-muted-foreground">{profile.about}</p>}
          {account.ended && (
            <p role="alert" className="mt-1.5 text-xs text-destructive">
              This computer’s key was revoked. Add the account again to keep using it.
            </p>
          )}
        </div>
        <div className="mt-3 flex gap-2">
          <PopoverClose asChild>
            <Button variant="secondary" size="sm" className="flex-1" onClick={() => openUrl(ankhProfileUrl(identity))}>
              View profile
            </Button>
          </PopoverClose>
        </div>
      </div>
    </>
  );
}

/** An Ankh account that isn't in front: a click switches to it. */
export function AnkhAccountRow({ account, onRemove }: { account: AnkhAccount; onRemove: (account: AnkhAccount) => void }) {
  const { identity } = account;
  const { switchTo } = useAnkhAccounts();
  const openUrl = useOpenUrl();
  const itsNostrKey = useItsNostrKey(account);
  const nostrChoice = useNostrChoice(account);
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <button type="button" className={trayRowClass()} onClick={() => void switchTo(identity)}>
          <AnkhPersonRow identity={identity} />
        </button>
      </ContextMenuTrigger>
      {/* Items that leave the panel close it, as its own buttons do. */}
      <ContextMenuContent className="w-56">
        <ContextMenuItem onSelect={() => void switchTo(identity)}>Switch to this account</ContextMenuItem>
        <PopoverClose asChild>
          <ContextMenuItem onSelect={() => openUrl(ankhProfileUrl(identity))}>View profile</ContextMenuItem>
        </PopoverClose>
        <ContextMenuItem onSelect={() => copy(identity)}>Copy DID</ContextMenuItem>
        {nostrChoice && (
          <ContextMenuSub>
            <ContextMenuSubTrigger>Nostr account on sites</ContextMenuSubTrigger>
            <ContextMenuSubContent className="max-w-64">
              <NostrChoices account={account} choice={nostrChoice} Group={ContextMenuRadioGroup} Item={ContextMenuRadioItem} />
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        {itsNostrKey && <ContextMenuItem onSelect={itsNostrKey}>Add its own Nostr account to Din</ContextMenuItem>}
        <ContextMenuSeparator />
        <PopoverClose asChild>
          <ContextMenuItem variant="destructive" onSelect={() => onRemove(account)}>
            <UserMinus />
            Remove from this computer…
          </ContextMenuItem>
        </PopoverClose>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** What can be done with the Ankh account in front: its Nostr account, signing out (which leaves its key here), and removing it. */
export function AnkhAccountActions({ account, onRemove }: { account: AnkhAccount; onRemove: (account: AnkhAccount) => void }) {
  const { signOut } = useAnkhAccounts();
  const itsNostrKey = useItsNostrKey(account);
  const nostrChoice = useNostrChoice(account);
  return (
    <>
      {nostrChoice && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className={trayFooterButton}>
              <AtSign aria-hidden />
              <span className="shrink-0">Nostr on sites:</span>
              <span className="min-w-0 truncate text-foreground">
                {nostrChoice.chosen ? <NostrName pubkey={nostrChoice.chosen} /> : account.nostr ? 'its own' : 'none'}
              </span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-w-64">
            <NostrChoices account={account} choice={nostrChoice} Group={DropdownMenuRadioGroup} Item={DropdownMenuRadioItem} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {itsNostrKey && (
        <Button variant="ghost" size="sm" className={trayFooterButton} onClick={itsNostrKey}>
          <KeyRound aria-hidden />
          Add its own Nostr account to Din
        </Button>
      )}
      <Button variant="ghost" size="sm" className={trayFooterButton} onClick={() => void signOut()}>
        <LogOut aria-hidden />
        Sign out
      </Button>
      <PopoverClose asChild>
        <Button
          variant="ghost"
          size="sm"
          className={cn(trayFooterButton, 'hover:text-destructive')}
          onClick={() => onRemove(account)}
        >
          <UserMinus aria-hidden />
          Remove from this computer…
        </Button>
      </PopoverClose>
    </>
  );
}

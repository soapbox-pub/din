import { KeyRound, LogOut, UserMinus } from 'lucide-react';

import { AnkhAvatar, AnkhPersonRow } from '@/components/auth/AnkhPerson';
import { trayFooterButton, trayRowClass } from '@/components/desktop/trayPanel';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { PopoverClose } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { useAnkhAccounts, useAnkhProfile } from '@/hooks/useAnkh';
import { useNostrd } from '@/hooks/useNostrd';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import { useToast } from '@/hooks/useToast';
import { ankh, ankhProfileUrl, describeAnkhError, shortIdentity, type AnkhAccount } from '@/lib/ankh';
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
        {itsNostrKey && <ContextMenuItem onSelect={itsNostrKey}>Use its Nostr account too</ContextMenuItem>}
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

/** What can be done with the Ankh account in front: its Nostr key, signing out (which leaves its key here), and removing it. */
export function AnkhAccountActions({ account, onRemove }: { account: AnkhAccount; onRemove: (account: AnkhAccount) => void }) {
  const { signOut } = useAnkhAccounts();
  const itsNostrKey = useItsNostrKey(account);
  return (
    <>
      {itsNostrKey && (
        <Button variant="ghost" size="sm" className={trayFooterButton} onClick={itsNostrKey}>
          <KeyRound aria-hidden />
          Use its Nostr account too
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

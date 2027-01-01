import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Skeleton } from '@/components/ui/skeleton';
import { useAnkhProfile } from '@/hooks/useAnkh';
import { shortIdentity } from '@/lib/ankh';
import { cn } from '@/lib/utils';

export function AnkhAvatar({ identity, className, fallbackClassName = 'text-xs' }: { identity: string; className?: string; fallbackClassName?: string }) {
  const { name, picture, isLoading } = useAnkhProfile(identity);
  return (
    <Avatar className={className}>
      <AvatarImage src={picture} alt="" />
      <AvatarFallback className={fallbackClassName}>
        {isLoading ? <Skeleton className="size-full rounded-full" /> : name.charAt(0).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

/** An Ankh account, by its picture, its name and the ends of its DID, which tell it from a Nostr account. */
export function AnkhPersonRow({ identity, note, avatarClassName }: { identity: string; /** In place of the DID. */ note?: string; avatarClassName?: string }) {
  const { name, isLoading } = useAnkhProfile(identity);
  return (
    <>
      <AnkhAvatar identity={identity} className={cn('size-7', avatarClassName)} />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        {isLoading ? <Skeleton className="h-3.5 w-24" /> : <bdi className="truncate text-sm text-foreground">{name}</bdi>}
        <span className="truncate text-xs text-muted-foreground" title={identity}>
          {note ?? `Ankh · ${shortIdentity(identity)}`}
        </span>
      </span>
    </>
  );
}

import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, Eye, EyeOff, FileUp, Key, Loader2 } from 'lucide-react';

import { AnkhIcon } from '@/components/icons/AnkhIcon';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useAnkhAccounts } from '@/hooks/useAnkh';
import { ankh, AnkhCallError, describeAnkhError, isAnkhCredential } from '@/lib/ankh';

/** What a profile's name may be at most (Ankh's kinds/profile.md). */
const MAX_NAME = 64;
const MAX_BIO = 10_000;

/** Saves the secret as a file, named so that those of several accounts are told apart. */
function downloadSecret(secret: string, identity: string): void {
  const url = URL.createObjectURL(new Blob([secret], { type: 'text/plain; charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `ankh-${identity.slice(-6)}.secret.txt`;
  a.click();
  URL.revokeObjectURL(url);
}

function Step({ icon, text, children }: { icon: ReactNode; text: string; children: ReactNode }) {
  return (
    <div className="space-y-4">
      <div className="mx-auto flex size-14 items-center justify-center rounded-full bg-primary/10 text-primary">{icon}</div>
      <p className="text-center text-sm text-muted-foreground">{text}</p>
      {children}
    </div>
  );
}

const Problem = ({ children }: { children: string }) => (children ? <p role="alert" className="text-sm text-destructive">{children}</p> : null);

const quietLink = 'rounded text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50';

/**
 * Signing in to an Ankh account, or making one, in the steps that Nostr's
 * accounts are made in (AuthDialog): a key, keeping it, and who one is.
 */
export function AnkhAuth({
  signup = false,
  credential = '',
  onDone,
  onBack,
}: {
  /** Whether it opens on making an account. */
  signup?: boolean;
  /** A secret or key that was entered already. */
  credential?: string;
  onDone: () => void;
  onBack?: () => void;
}) {
  const [joining, setJoining] = useState(signup);
  /** The new account, once it's here: what's left is to say who it is. */
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (made) return <ProfileStep identity={made} onDone={onDone} />;
  return (
    <div className="space-y-4">
      {joining ? (
        <SecretStep busy={busy} setBusy={setBusy} onMade={setMade} />
      ) : (
        <SignInStep initial={credential} busy={busy} setBusy={setBusy} onDone={onDone} />
      )}
      <div className="flex flex-col items-center gap-2">
        <button type="button" disabled={busy} className={quietLink} onClick={() => setJoining(!joining)}>
          {joining ? 'I already have an Ankh account' : 'Create a new Ankh account'}
        </button>
        {onBack && (
          <button type="button" disabled={busy} className={quietLink} onClick={onBack}>
            Back
          </button>
        )}
      </div>
    </div>
  );
}

interface Working {
  busy: boolean;
  setBusy: (busy: boolean) => void;
}

function SignInStep({ initial, busy, setBusy, onDone }: Working & { initial: string; onDone: () => void }) {
  const { add, state } = useAnkhAccounts();
  const [credential, setCredential] = useState(initial);
  const [error, setError] = useState('');
  const file = useRef<HTMLInputElement>(null);

  const signIn = async (event: FormEvent) => {
    event.preventDefault();
    const typed = credential.replace(/\s+/g, '');
    if (/^nsec1|^bunker:/.test(typed)) return setError('That’s a Nostr key. Go back and log in with it there.');
    setBusy(true);
    setError('');
    try {
      await add(typed);
      onDone();
    } catch (e) {
      setError(describeAnkhError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Step icon={<AnkhIcon className="size-7" />} text="Enter your Ankh account’s secret, or a key made for this computer.">
      <form className="space-y-3" onSubmit={(e) => void signIn(e)}>
        <div className="relative">
          <Input
            type="password"
            autoComplete="off"
            aria-label="Secret key"
            aria-invalid={error ? true : undefined}
            placeholder="ankh-secret:… or ankh-key:…"
            className="pr-10"
            value={credential}
            disabled={busy}
            onChange={(e) => {
              setCredential(e.target.value);
              setError('');
            }}
          />
          <input
            ref={file}
            type="file"
            accept=".txt"
            hidden
            onChange={(e) => {
              const picked = e.target.files?.[0];
              e.target.value = '';
              void picked?.text().then((text) => {
                if (isAnkhCredential(text)) setCredential(text.trim());
                setError(isAnkhCredential(text) ? '' : 'That file has no Ankh key.');
              });
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="absolute top-0 right-0 h-full px-3 hover:bg-transparent"
            title="Select key file"
            aria-label="Select key file"
            disabled={busy}
            onClick={() => file.current?.click()}
          >
            <FileUp className="size-4 text-muted-foreground" />
          </Button>
        </div>
        <Problem>{error || (state?.problem ? describeAnkhError(new AnkhCallError(state.problem, '')) : '')}</Problem>
        <Button type="submit" className="w-full rounded-full" disabled={busy || !credential.trim() || !!state?.problem}>
          {busy && <Loader2 className="animate-spin" aria-hidden />}
          {busy ? 'Logging in…' : 'Log in'}
        </Button>
        {state?.where === 'local' && !state.problem && (
          <p className="text-center text-xs text-muted-foreground">
            A key made for this computer (<span className="font-mono">ankh-key:</span>) is safer here than your secret: you can revoke it.
          </p>
        )}
      </form>
    </Step>
  );
}

function SecretStep({ busy, setBusy, onMade }: Working & { onMade: (identity: string) => void }) {
  const { add, state } = useAnkhAccounts();
  const { data: secret, error: failed } = useQuery({
    queryKey: ['ankh', 'new-secret'],
    queryFn: ankh.newSecret,
    enabled: !!state && !state.problem,
    // Each time this opens makes another, and none is kept after it closes.
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const [shown, setShown] = useState(false);
  const [error, setError] = useState('');
  /** The account, once it's kept, though relays may not know of it yet. */
  const [kept, setKept] = useState<string | null>(null);

  const proceed = async () => {
    if (!secret) return;
    setBusy(true);
    setError('');
    try {
      let identity = kept;
      if (!identity) {
        ({ identity } = await add(secret, true));
        setKept(identity);
        // Nothing is published until the user has the only way back into it.
        downloadSecret(secret, identity);
      }
      await ankh.publish(identity);
      onMade(identity);
    } catch (e) {
      setError(describeAnkhError(e));
    } finally {
      setBusy(false);
    }
  };

  const problem = state?.problem ? describeAnkhError(new AnkhCallError(state.problem, '')) : failed ? describeAnkhError(failed) : error;
  return (
    <Step icon={<Key className="size-7" aria-hidden />} text="This is your Ankh account’s secret key. Store it somewhere safe: you’ll need it to log in again.">
      <div className="relative">
        <Input type={shown ? 'text' : 'password'} value={secret ?? ''} readOnly aria-label="Your secret key" className="pr-10 font-mono" />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="absolute top-0 right-0 h-full px-3 hover:bg-transparent"
          aria-label={shown ? 'Hide the key' : 'Show the key'}
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeOff className="size-4 text-muted-foreground" /> : <Eye className="size-4 text-muted-foreground" />}
        </Button>
      </div>
      <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/20 dark:text-amber-300">
        This key is your only way to access your account. If you lose it, you lose the account.
      </p>
      <Problem>{problem}</Problem>
      <Button className="h-12 w-full rounded-full" disabled={busy || !secret || !!state?.problem} onClick={() => void proceed()}>
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : !kept && <Download aria-hidden />}
        {busy ? 'Creating your account…' : kept ? 'Try again' : 'Download & continue'}
      </Button>
    </Step>
  );
}

function ProfileStep({ identity, onDone }: { identity: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [about, setAbout] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const finish = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() && !about.trim()) return onDone();
    setBusy(true);
    setError('');
    try {
      await ankh.setProfile(identity, { name, about });
      await queryClient.invalidateQueries({ queryKey: ['ankh', 'profile', identity] });
      onDone();
    } catch (e) {
      setError(describeAnkhError(e));
      setBusy(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(e) => void finish(e)}>
      <p className="text-center text-sm text-muted-foreground">Tell others a bit about yourself (optional).</p>
      <fieldset disabled={busy} className="space-y-4 disabled:opacity-50">
        <div className="space-y-1.5">
          <label htmlFor="ankh-name" className="text-sm font-medium">Display name</label>
          <Input id="ankh-name" value={name} maxLength={MAX_NAME} placeholder="Your name" onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="ankh-about" className="text-sm font-medium">Bio</label>
          <Textarea
            id="ankh-about"
            value={about}
            maxLength={MAX_BIO}
            rows={3}
            className="resize-none"
            placeholder="A little about you…"
            onChange={(e) => setAbout(e.target.value)}
          />
        </div>
      </fieldset>
      <Problem>{error}</Problem>
      <div className="space-y-2">
        <Button type="submit" className="h-12 w-full rounded-full" disabled={busy}>
          {busy ? 'Saving…' : 'Finish'}
        </Button>
        <Button type="button" variant="ghost" className="w-full rounded-full" disabled={busy} onClick={onDone}>
          Skip for now
        </Button>
      </div>
    </form>
  );
}

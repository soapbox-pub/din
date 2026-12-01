import { useEffect, useId, useRef, useState } from 'react';
import { KeyRound, Loader2 } from 'lucide-react';
import { getBrowserBridge, type HttpAuthPrompt } from '@/lib/browser';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Host, Interstitial } from '@/components/desktop/apps/BrowserInterstitial';

/** The sign-in a guest is asking for (electron/http-auth.mts), or null. */
function useHttpAuthPrompt(wcId: number | null): HttpAuthPrompt | null {
  const [state, setState] = useState<{ wcId: number | null; prompt: HttpAuthPrompt | null }>({ wcId, prompt: null });

  useEffect(() => {
    const bridge = getBrowserBridge();
    if (!bridge || wcId === null) return;
    let live = true;
    let heard = false;
    const unsubscribe = bridge.onHttpAuth((update) => {
      if (update.wcId !== wcId) return;
      heard = true;
      setState({ wcId, prompt: update.prompt });
    });
    bridge.httpAuthOf(wcId).then((prompt) => {
      if (live && !heard) setState({ wcId, prompt });
    }).catch(() => {});
    return () => {
      live = false;
      unsubscribe();
    };
  }, [wcId]);

  return state.wcId === wcId ? state.prompt : null;
}

/**
 * The username last tried on each guest, so a turned-down try asks again
 * with it filled in, as browsers do. In memory only; passwords never.
 */
const lastUsername = new Map<number, string>();

/**
 * What stands in for a page that asks for a username and password with HTTP
 * authentication (Basic or Digest), over the tab or web app window it's for.
 * It belongs to that tab alone, as the other interstitials do, never a dialog
 * over the window: the user can switch tabs, close this one, or go elsewhere,
 * which drops the request, so it has no Cancel. Renders nothing while nothing
 * is asking.
 */
export function SignInPage({ wcId, active = true }: {
  /** The guest it covers, or null before it attaches. */
  wcId: number | null;
  /** Whether the tab is showing; a background tab's page takes no focus. */
  active?: boolean;
}) {
  const prompt = useHttpAuthPrompt(wcId);
  if (!prompt) return null;
  // A new prompt (a turned-down try comes back as one) starts afresh.
  return <SignInForm key={prompt.id} prompt={prompt} active={active} />;
}

function SignInForm({ prompt, active }: { prompt: HttpAuthPrompt; active: boolean }) {
  const formId = useId();
  const [username, setUsername] = useState(() => lastUsername.get(prompt.wcId) ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  // Focus the first empty field when the tab shows, never from behind.
  useEffect(() => {
    if (!active) return;
    (username && prompt.retry ? passwordRef : usernameRef).current?.focus();
    // Only on showing, not as the user types.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const bridge = getBrowserBridge();
    if (!bridge || busy) return;
    setBusy(true);
    setFailed(false);
    lastUsername.set(prompt.wcId, username);
    // On success the page comes down (or, if turned down, comes back as a
    // new prompt), so only a failure to deliver needs handling here.
    bridge.answerHttpAuth(prompt.id, username, password).catch(() => {
      setBusy(false);
      setFailed(true);
    });
  };

  const details: [string, string][] = [['Address', prompt.url]];
  if (prompt.realm) details.push(['Realm', prompt.realm]);
  details.push(['Authentication', prompt.scheme.charAt(0).toUpperCase() + prompt.scheme.slice(1)]);

  return (
    <Interstitial
      icon={<KeyRound className="size-8" strokeWidth={1.5} />}
      title={prompt.isProxy ? 'Sign in to the proxy' : 'Sign in to continue'}
      details={details}
      actions={
        <Button size="lg" type="submit" form={formId} disabled={busy}>
          {busy && <Loader2 className="size-4.5 animate-spin" strokeWidth={1.75} />}
          Sign In
        </Button>
      }
    >
      <p>
        {prompt.isProxy ? (
          <>The proxy <Host>{prompt.host}</Host> needs a username and password before this page can load.</>
        ) : (
          <><Host>{prompt.host}</Host> needs a username and password before it shows this page.</>
        )}
      </p>
      {prompt.insecure && (
        <p className="rounded-xl bg-destructive/10 p-4 text-base text-foreground">
          This site's connection isn't private, so others on the network could read the password you send.
        </p>
      )}
      <form id={formId} onSubmit={submit} className="space-y-4 pt-2 text-base text-foreground" autoComplete="on">
        <div className="space-y-2">
          <Label htmlFor={`${formId}-username`}>Username</Label>
          <Input
            ref={usernameRef}
            id={`${formId}-username`}
            name="username"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            className="h-10"
            value={username}
            disabled={busy}
            onChange={(e) => setUsername(e.target.value)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor={`${formId}-password`}>Password</Label>
          <Input
            ref={passwordRef}
            id={`${formId}-password`}
            name="password"
            type="password"
            autoComplete="current-password"
            className="h-10"
            value={password}
            disabled={busy}
            aria-invalid={prompt.retry || failed || undefined}
            aria-describedby={prompt.retry || failed ? `${formId}-error` : undefined}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {(prompt.retry || failed) && (
          <p id={`${formId}-error`} role="alert" className="text-destructive">
            {failed ? "That didn't go through. Try again." : "That username or password didn't work. Try again."}
          </p>
        )}
      </form>
    </Interstitial>
  );
}

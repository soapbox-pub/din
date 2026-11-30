import { useState, type FormEvent } from 'react';
import { Loader2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { MailServer, MailSettings } from '@/lib/mail';
import { useWindowTitle } from '@/sdk/react';
import { useParentLine } from '@/shared/childWindows';
import { windowLaunch } from '@/shared/launch';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelNote, PanelPageHeader, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { useEscapeCloses } from '@/shared/useEscapeCloses';
import { announceSettings, useMail } from './api';
import type { AccountSetupMessage } from './accountSetupWindow';
import { EMAIL } from './format';

type Provider = NonNullable<MailSettings['provider']> | 'other';

const PROVIDERS: { id: Provider; label: string; className: string }[] = [
  { id: 'icloud', label: 'iCloud', className: 'font-semibold tracking-tight text-sky-600 dark:text-sky-400' },
  { id: 'gmail', label: 'Google', className: 'font-semibold tracking-tight' },
  { id: 'outlook', label: 'Outlook', className: 'font-semibold text-[#0a64c8] dark:text-[#4aa0f0]' },
  { id: 'yahoo', label: 'Yahoo!', className: 'font-extrabold italic text-[#6001d2] dark:text-[#a46bff]' },
  { id: 'aol', label: 'Aol.', className: 'font-bold text-foreground' },
  { id: 'fastmail', label: 'Fastmail', className: 'font-semibold text-[#0067b9] dark:text-[#5aa8f0]' },
  { id: 'proton', label: 'Proton Mail', className: 'font-semibold text-[#6d4aff] dark:text-[#9b85ff]' },
  { id: 'other', label: 'Other Mail Account…', className: 'text-sm font-medium text-foreground' },
];

const NAMES: Record<Provider, string> = {
  icloud: 'iCloud',
  gmail: 'Google',
  outlook: 'Outlook',
  yahoo: 'Yahoo!',
  aol: 'AOL',
  fastmail: 'Fastmail',
  proton: 'Proton Mail',
  other: '',
};

/** What the password field needs, for providers that don't take the account's own password. */
const HINTS: Partial<Record<Provider, string>> = {
  icloud: 'iCloud needs an app-specific password: make one at account.apple.com, under Sign-In and Security.',
  gmail: 'Google needs an app password: turn on 2-Step Verification, then make one at myaccount.google.com/apppasswords.',
  outlook: 'Microsoft lets mail apps sign in with a password only where IMAP and app passwords are turned on. Many Outlook.com accounts can’t connect this way yet.',
  yahoo: 'Yahoo needs an app password: make one under Account Security, Generate app password.',
  aol: 'AOL needs an app password: make one under Account Security, Generate app password.',
  fastmail: 'Fastmail needs an app password: make one in Settings, Privacy & Security, App passwords.',
  proton: 'Proton Mail works through Proton Mail Bridge on this computer. Start Bridge, then use the address and password it shows.',
};

const GOOGLE = [['G', '#4285f4'], ['o', '#ea4335'], ['o', '#fbbc05'], ['g', '#4285f4'], ['l', '#34a853'], ['e', '#ea4335']] as const;

function GoogleWordmark() {
  return (
    <span aria-label="Google">
      {GOOGLE.map(([letter, color], i) => (
        <span key={i} aria-hidden style={{ color }}>
          {letter}
        </span>
      ))}
    </span>
  );
}

function ServerFields({ title, value, onChange }: { title: string; value: MailServer; onChange: (s: MailServer) => void }) {
  const id = title.toLowerCase().replace(/[^a-z]+/g, '-');
  return (
    <PanelGroup heading={title}>
      <div className="grid grid-cols-[1fr_104px]">
        <PanelField id={`${id}-host`} label="Server" className="pr-2">
          <Input id={`${id}-host`} value={value.host} onChange={(e) => onChange({ ...value, host: e.target.value.trim() })} placeholder="mail.example.com" spellCheck={false} />
        </PanelField>
        <PanelField id={`${id}-port`} label="Port" className="pl-2">
          <Input id={`${id}-port`} inputMode="numeric" value={String(value.port || '')} onChange={(e) => onChange({ ...value, port: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
        </PanelField>
      </div>
      <PanelField id={`${id}-user`} label="User Name">
        <Input id={`${id}-user`} value={value.user} onChange={(e) => onChange({ ...value, user: e.target.value.trim() })} spellCheck={false} autoComplete="off" />
      </PanelField>
      <PanelRow label="Use TLS from the start" detail="Otherwise STARTTLS" htmlFor={`${id}-tls`}>
        <Switch id={`${id}-tls`} checked={value.secure} onCheckedChange={(secure) => onChange({ ...value, secure })} />
      </PanelRow>
    </PanelGroup>
  );
}

/**
 * Add a Mail Account, in a window of its own (`{ window: 'add-account',
 * first? }`): which provider, then the address and password, and the
 * servers by hand when they can't be found. The account it adds is
 * announced to Mail's windows, and the one that opened it chooses it.
 */
export function AccountSetupWindow() {
  const params = windowLaunch().params;
  const first = params.first === true;
  const line = useParentLine<AccountSetupMessage, never>(params);
  const mail = useMail();
  const [provider, setProvider] = useState<Provider | null>(null);
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [servers, setServers] = useState<{ imap: MailServer; smtp: MailServer } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useWindowTitle('Add a Mail Account');
  useEscapeCloses(!busy);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!mail || busy) return;
    const address = email.trim();
    if (!EMAIL.test(address)) {
      setError('Enter your email address.');
      return;
    }
    setError(null);
    try {
      let settings = servers;
      if (!settings) {
        setBusy('Finding the account’s servers…');
        const found = await mail.discover(address);
        settings = { imap: found.imap, smtp: found.smtp };
      }
      setBusy('Signing in…');
      const account = await mail.addAccount({ name: address, fullName: fullName.trim(), email: address, password, imap: settings.imap, smtp: settings.smtp });
      announceSettings({ kind: 'account', accountId: account.id });
      line.post({ type: 'added', accountId: account.id });
      window.close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      // Show what was tried, to fix by hand.
      if (!servers) {
        const guess = await mail.discover(address).catch(() => null);
        if (guess) setServers({ imap: guess.imap, smtp: guess.smtp });
      }
    } finally {
      setBusy(null);
    }
  };

  const back = () => {
    setProvider(null);
    setServers(null);
    setError(null);
  };

  if (!provider) {
    return (
      <PanelWindow
        title="Add a Mail Account"
        icon="/icons/apps/mail.png"
        description={first ? 'Mail reads and sends email from any account that has IMAP. Choose your account’s provider.' : 'Choose your account’s provider.'}
        footer={<PanelButton onClick={() => window.close()}>{first ? 'Not Now' : 'Cancel'}</PanelButton>}
      >
        <ul className="flex flex-col gap-2" aria-label="Providers">
          {PROVIDERS.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                autoFocus={p.id === 'icloud'}
                onClick={() => {
                  setProvider(p.id);
                  if (p.id === 'proton') setServers({ imap: { host: '127.0.0.1', port: 1143, secure: false, user: '' }, smtp: { host: '127.0.0.1', port: 1025, secure: false, user: '' } });
                }}
                className="flex h-12 w-full items-center justify-center rounded-xl bg-card text-lg clay outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <span className={p.className}>{p.id === 'gmail' ? <GoogleWordmark /> : p.label}</span>
              </button>
            </li>
          ))}
        </ul>
      </PanelWindow>
    );
  }

  const hint = HINTS[provider];
  return (
    <PanelWindow
      title="Add a Mail Account"
      icon="/icons/apps/mail.png"
      pageKey={provider}
      onKeyDown={(e) => {
        if (e.key === 'Backspace' && e.target === e.currentTarget && !busy) back();
      }}
      footer={
        <>
          {busy ? (
            <span className="mr-auto flex items-center gap-2 text-sm text-muted-foreground" role="status">
              <Loader2 className="size-4.5 animate-spin motion-reduce:animate-none" aria-hidden /> {busy}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => setServers((s) => s ?? { imap: { host: '', port: 993, secure: true, user: email.trim() }, smtp: { host: '', port: 465, secure: true, user: email.trim() } })}
              className={cn('mr-auto rounded-full px-1 text-sm text-ink-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/60', servers && 'invisible')}
            >
              Server Settings…
            </button>
          )}
          <PanelButton onClick={() => window.close()} disabled={!!busy}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form="mail-account-form" variant="primary" disabled={!!busy || !email || !password}>
            Sign In
          </PanelButton>
        </>
      }
    >
      <PanelPageHeader title={provider === 'other' ? 'Other Mail Account' : `Sign in to ${NAMES[provider]}`} onBack={back} />
      {hint && <PanelNote className="text-sm">{hint}</PanelNote>}
      {error && <PanelError onDismiss={() => setError(null)}>{error}</PanelError>}
      <form id="mail-account-form" onSubmit={(e) => void submit(e)} className="contents">
        <PanelGroup label="Account">
          <PanelField id="mail-name" label="Name">
            <Input id="mail-name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="Your name, as people see it" autoComplete="name" />
          </PanelField>
          <PanelField id="mail-email" label="Email Address">
            <Input
              id="mail-email"
              type="email"
              autoFocus
              value={email}
              onChange={(e) => {
                const v = e.target.value;
                setEmail(v);
                if (servers && provider !== 'proton') setServers(null);
                if (provider === 'proton') setServers((s) => s && { imap: { ...s.imap, user: v.trim() }, smtp: { ...s.smtp, user: v.trim() } });
              }}
              placeholder="name@example.com"
              autoComplete="email"
              spellCheck={false}
            />
          </PanelField>
          <PanelField id="mail-password" label="Password">
            <Input id="mail-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
          </PanelField>
        </PanelGroup>
        {servers && (
          <>
            <ServerFields title="Incoming Mail (IMAP)" value={servers.imap} onChange={(imap) => setServers({ ...servers, imap })} />
            <ServerFields title="Outgoing Mail (SMTP)" value={servers.smtp} onChange={(smtp) => setServers({ ...servers, smtp })} />
          </>
        )}
      </form>
    </PanelWindow>
  );
}

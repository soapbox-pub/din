import { useId, useState, type ReactNode } from 'react';
import type { NostrSigner } from '@nostrify/nostrify';
import { AppWindow, Check, ChevronRight, Globe, Loader2, Smartphone, TriangleAlert } from 'lucide-react';
import { nip19 } from 'nostr-tools';
import { AppIcon } from '@/shared/AppIcon';
import { EmbeddedEvent, UnreadableEvent } from '@/components/EmbeddedEvent';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useAuthor } from '@/hooks/useAuthor';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useSiteIdentity, type SiteIdentity } from '@/hooks/useSiteIdentity';
import { getKindLabel } from '@/lib/kindLabels';
import { formatEventJson, parseDraftEvent } from '@/lib/draftEvent';
import type { NostrBridgeRequest } from '@/lib/nostrBridge';
import { permissionLabel, type SignerQuestion } from '@/lib/signerLabels';
import { BLOSSOM_AUTH_KIND, HTTP_AUTH_KIND, RELAY_AUTH_KIND, type ScopeReading } from '@/lib/signerScopes';
import type { ReplacementJudgement } from '@/lib/replaceableGuard';
import { alwaysAsks, permissionKey, type Decision, type RequestedPermission } from '@/lib/signerPermissions';
import { Switch } from '@/components/ui/switch';
import { cn, middleEllipsis } from '@/lib/utils';
import { chosenClass, focusRing } from '@/shared/appChromeStyles';
import type { PsbtSummary } from '@/shared/bitcoin';
import { formatBtc, formatSats } from '@/shared/bitcoinAmounts';

/** One question for the user, queued by NostrBridgeHost. */
export interface SignerPromptItem {
  id: number;
  request: NostrBridgeRequest;
  question: SignerQuestion;
  /** The event kind, for signEvent. */
  kind?: number;
  /** What the transaction does, for signPsbt. */
  psbt?: PsbtSummary;
  /** signEvent for a kind whose tags decide its reach: what this one reaches (signerScopes.ts). */
  scope?: Extract<ScopeReading, { type: 'scoped' }>;
  /**
   * signEvent for a guarded replaceable event: how much of the latest version
   * it would wipe out (replaceableGuard.ts). A nuke is asked about whatever
   * was remembered, and can't be remembered.
   */
  replacement?: ReplacementJudgement;
  /** What to call the asker in a notice; the prompt names a page or app itself (useSiteIdentity). */
  name: string;
  /** The account that would sign (for a connect question, the one chosen at first). */
  account: string;
  signer: NostrSigner;
  /**
   * Connect questions: the signed-in accounts the user may give the site,
   * one of which they pick. `held`: the site has it already.
   */
  choices?: { pubkey: string; held: boolean }[];
  /** Connect questions: the site already has an account and asks for another (window.nostr.connect). */
  another?: boolean;
  /**
   * Connect questions: what the site asks to be allowed without asking
   * (window.nostr.connect({ permissions })), shown after the account is
   * chosen, each with a switch.
   */
  permissions?: RequestedPermission[];
  /** What the chosen account already remembers about one of `permissions` for this site. */
  rememberedFor?: (account: string, permission: RequestedPermission) => Decision | undefined;
  /** What the grants say now; anything but 'ask' settles the question unshown. */
  recheck: () => Decision | 'ask';
  resolve: (answer: PromptAnswer) => void;
  /**
   * Whether the user is looking at it: asked right after they pressed
   * something in the asker, or brought up from its notification. Only an
   * attended question is a dialog.
   */
  attended: boolean;
}

export interface PromptAnswer {
  /** `dismiss`: closed without answering. `block`: refuse the site everything. */
  choice: 'allow' | 'deny' | 'block' | 'dismiss';
  remember: boolean;
  /** A decrypted message the user already looked at, handed on as the result. */
  preview?: string;
  /** Connect questions: the account the user gave the site. */
  account?: string;
  /** Connect questions: each permission the site asked for, and whether its switch was left on. */
  permissions?: (RequestedPermission & { allow: boolean })[];
  /** A scoped signing question's "always": for what it reaches (the default), or the whole kind. */
  rememberAs?: 'scope' | 'kind';
}

function shortNpub(pubkey: string): string {
  try {
    return middleEllipsis(nip19.npubEncode(pubkey), 20);
  } catch {
    return middleEllipsis(pubkey, 20);
  }
}

/**
 * The asker's tile. A web page or installed app is drawn as the launcher draws
 * it, an nsite with the icon its own files ship, and any other site as a globe.
 */
export function Artwork({ request, identity }: { request: Pick<NostrBridgeRequest, 'source' | 'client'>; identity: SiteIdentity }) {
  const tile = (icon: ReactNode) => (
    <span className="grid size-14 place-items-center rounded-2xl bg-secondary text-muted-foreground">{icon}</span>
  );
  switch (request.source) {
    case 'tab':
    case 'app':
    case 'worker':
      if (identity.icon) return <AppIcon icon={identity.icon} className="size-14 rounded-2xl object-contain" />;
      return tile(
        request.source === 'app' ? <AppWindow className="size-7" aria-hidden /> : <Globe className="size-7" aria-hidden />,
      );
    case 'bunker': {
      const image = request.client?.image;
      if (!image) return tile(<Smartphone className="size-7" aria-hidden />);
      return (
        <Avatar className="size-14 rounded-2xl">
          <AvatarImage src={image} alt="" />
          <AvatarFallback className="rounded-2xl">
            <Smartphone className="size-7" aria-hidden />
          </AvatarFallback>
        </Avatar>
      );
    }
  }
}

/** "follow", "follows". */
function plural(count: number, unit: string): string {
  return count === 1 ? unit : `${unit}s`;
}

/**
 * What an event that would wipe out most of what it replaces does to it, in
 * numbers, and a lighter note for one that drops a good part of it.
 */
export function ReplacementWarning({ judgement }: { judgement: ReplacementJudgement }) {
  const { kind, before, after, approximate, severity } = judgement;
  const about = approximate ? '≈' : '';
  return (
    <div
      role="note"
      className={cn(
        'flex gap-2 rounded-xl px-3 py-2.5 text-sm',
        severity === 'nuke' ? 'bg-destructive/10 text-foreground' : 'bg-muted/50 text-muted-foreground',
      )}
    >
      <TriangleAlert
        className={cn('mt-0.5 size-4.5 shrink-0', severity === 'nuke' ? 'text-destructive' : 'text-muted-foreground')}
        strokeWidth={1.75}
        aria-hidden
      />
      <p>
        {severity === 'nuke'
          ? `Your ${kind.label} has ${about}${before.toLocaleString()} ${plural(before, kind.unit)}; this version has ${about}${after.toLocaleString()}. Apps that load your ${kind.label} only partly sometimes do this by mistake.`
          : `This version of your ${kind.label} has ${about}${after.toLocaleString()} ${plural(after, kind.unit)}, down from ${about}${before.toLocaleString()}.`}
      </p>
    </div>
  );
}

/** The question as one sentence, plus a quiet line under it only when there is something to add. */
function headline(item: SignerPromptItem, name: string, isConnect: boolean): { title: string; detail?: string } {
  const who = `“${name}”`;
  if (isConnect) {
    if (item.another) {
      return { title: `Sign in to ${who} with another account?`, detail: 'It will see that account’s public key, and asks before signing as it.' };
    }
    return item.question === 'connect'
      ? { title: `Connect ${who}?`, detail: 'It can ask to sign as you from wherever it runs, until you disconnect it.' }
      : { title: `Connect ${who}?`, detail: 'It will see your public key. It still has to ask before signing anything.' };
  }
  switch (item.question) {
    case 'signEvent':
      if (item.replacement?.severity === 'nuke') {
        const { kind, before, after, approximate } = item.replacement;
        const about = approximate ? 'about ' : '';
        return {
          title: `${who} wants to replace your ${kind.label}`,
          detail: `This would remove ${about}${(before - after).toLocaleString()} of your ${about}${before.toLocaleString()} ${plural(before, kind.unit)}.`,
        };
      }
      if (item.scope) {
        const until = item.scope.longLivedUntil;
        return {
          title: `Allow ${who} to ${item.scope.describe.action}?`,
          detail:
            until !== undefined
              ? `Good until ${new Date(until * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
              : item.scope.describe.detail,
        };
      }
      return { title: `${who} wants to sign as you`, detail: item.kind !== undefined ? getKindLabel(item.kind) : undefined };
    case 'nip04.encrypt':
    case 'nip44.encrypt':
      return { title: `${who} wants to encrypt a message as you` };
    case 'signPsbt': {
      const spent = item.psbt?.spent;
      return {
        title: spent !== undefined && spent > 0 ? `${who} wants to send ${formatBtc(spent)} BTC` : `${who} wants to sign a Bitcoin transaction`,
        detail: 'Once it’s sent, it can’t be taken back.',
      };
    }
    default:
      return { title: `${who} wants to read a message sent to you` };
  }
}

export function Person({ label, pubkey }: { label: string; pubkey: unknown }) {
  const author = useAuthor(typeof pubkey === 'string' ? pubkey : undefined);
  if (typeof pubkey !== 'string') return null;
  const metadata = author.data?.metadata;
  const name = metadata?.display_name?.trim() || metadata?.name?.trim() || shortNpub(pubkey);
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <span>{label}</span>
      <Avatar className="size-5">
        <AvatarImage src={metadata?.picture} alt="" />
        <AvatarFallback className="text-[10px]">{name.slice(0, 1).toUpperCase()}</AvatarFallback>
      </Avatar>
      <span className="min-w-0 truncate font-medium text-foreground">{name}</span>
    </div>
  );
}

/** One account the user could give a site, in the connect question's list. */
export function AccountChoice({ pubkey, held, chosen, onChoose }: { pubkey: string; held: boolean; chosen: boolean; onChoose: () => void }) {
  const author = useAuthor(pubkey);
  const metadata = author.data?.metadata;
  const name = metadata?.display_name?.trim() || metadata?.name?.trim() || shortNpub(pubkey);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={chosen}
      onClick={onChoose}
      className={cn(
        'flex h-12 w-full shrink-0 items-center gap-3 rounded-xl px-3 text-left text-sm transition-colors',
        focusRing,
        chosen ? chosenClass : 'hover:bg-foreground/5',
      )}
    >
      <Avatar className="size-7">
        <AvatarImage src={metadata?.picture} alt="" />
        <AvatarFallback className="text-xs">{name.slice(0, 1).toUpperCase()}</AvatarFallback>
      </Avatar>
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{name}</span>
        {held && <span className="block text-xs text-muted-foreground">Already signed in here</span>}
      </span>
      {chosen && <Check className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} aria-hidden />}
    </button>
  );
}

/** Kinds that sign the user in somewhere (an API, a file server, a relay), listed apart. */
const SERVICE_KINDS: readonly number[] = [HTTP_AUTH_KIND, BLOSSOM_AUTH_KIND, RELAY_AUTH_KIND];

/**
 * What a connecting site asks to be allowed without asking, as Android's and
 * iOS's permission screens list them: grouped, each with a switch.
 */
export function PermissionList({
  permissions,
  allowed,
  onChange,
}: {
  permissions: RequestedPermission[];
  allowed: Record<string, boolean>;
  onChange: (key: string, allow: boolean) => void;
}) {
  const id = useId();
  const services = (p: RequestedPermission) => p.kind !== undefined && SERVICE_KINDS.includes(p.kind);
  const usual = permissions.filter((p) => !p.broad);
  const broad = permissions.filter((p) => p.broad);
  const groups = [
    { heading: 'Sign', items: usual.filter((p) => p.method === 'signEvent' && !services(p)) },
    { heading: 'Sign in to services', items: usual.filter(services) },
    { heading: 'Encrypted messages', items: usual.filter((p) => p.method !== 'signEvent') },
  ].filter((group) => group.items.length > 0);
  const rows = (items: RequestedPermission[], g: number | string) =>
    items.map((permission, i) => {
      const key = permissionKey(permission);
      const switchId = `${id}-${g}-${i}`;
      const label = permissionLabel(permission);
      return (
        <div key={key} className="px-3">
          <div className={cn('flex min-h-12 items-center gap-3 py-2', i > 0 && 'border-t border-border/60')}>
            <label htmlFor={switchId} className="min-w-0 flex-1 cursor-pointer text-sm">
              <span className="block truncate">{label}</span>
              {permission.kind !== undefined && !permission.scope && !services(permission) && label !== `Kind ${permission.kind}` && (
                <span className="block text-xs text-muted-foreground">Kind {permission.kind}</span>
              )}
            </label>
            <Switch
              id={switchId}
              checked={allowed[key] ?? !permission.broad}
              onCheckedChange={(checked) => onChange(key, checked)}
            />
          </div>
        </div>
      );
    });
  return (
    <div className="space-y-4">
      {groups.map((group, g) => (
        <section key={group.heading} aria-labelledby={`${id}-${g}`}>
          <h3 id={`${id}-${g}`} className="px-1 pb-1.5 text-xs font-semibold text-muted-foreground">
            {group.heading}
          </h3>
          <div className="rounded-xl bg-muted/50">{rows(group.items, g)}</div>
        </section>
      ))}
      {broad.length > 0 && (
        // What reaches far beyond what an app usually needs (any website's
        // API, any app's data): off, and out of the way unless looked for,
        // or unless it's all there is.
        <Collapsible defaultOpen={groups.length === 0}>
          <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded px-1 text-xs font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
            <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" aria-hidden />
            More
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className="px-1 pt-1.5 pb-1.5 text-xs text-muted-foreground">Rarely needed: these reach well beyond this site.</p>
            <div className="rounded-xl bg-muted/50">{rows(broad, 'more')}</div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

export function Message({ children }: { children: ReactNode }) {
  return (
    <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl bg-muted/50 px-3 py-2.5 text-sm">
      {children}
    </p>
  );
}

function Amount({ sats }: { sats: number }) {
  return (
    <span className="shrink-0 text-right tabular-nums">
      <span className="font-medium text-foreground">{formatBtc(sats)} BTC</span>
      <span className="block text-xs text-muted-foreground">{formatSats(sats)}</span>
    </span>
  );
}

/** Where a transaction's money goes, as its PSBT says: each payment, what comes back, the fee. */
export function Transaction({ summary }: { summary: PsbtSummary }) {
  const payments = summary.outputs.filter((o) => !o.change);
  const back = summary.outputs.filter((o) => o.change).reduce((n, o) => n + o.value, 0);
  const row = 'flex items-start justify-between gap-3 px-3 py-2.5 text-sm';
  return (
    <div className="divide-y divide-border/60 overflow-hidden rounded-xl bg-muted/50">
      {payments.map((output, i) => (
        <div key={i} className={row}>
          <span className="min-w-0">
            <span className="block text-muted-foreground">To</span>
            <span className="block font-mono text-xs break-all text-foreground">{output.address ?? 'A script with no address'}</span>
          </span>
          <Amount sats={output.value} />
        </div>
      ))}
      {back > 0 && (
        <div className={row}>
          <span className="text-muted-foreground">Back to you</span>
          <Amount sats={back} />
        </div>
      )}
      <div className={row}>
        <span className="text-muted-foreground">
          Network fee
          {summary.feeRate !== undefined && <span className="block text-xs">{summary.feeRate} sat/vB</span>}
        </span>
        {summary.fee !== undefined ? <Amount sats={summary.fee} /> : <span className="text-muted-foreground">Unknown</span>}
      </div>
      {summary.otherInputs > 0 && (
        <p className="px-3 py-2.5 text-xs text-muted-foreground">
          {summary.otherInputs === 1 ? 'One input is' : `${summary.otherInputs} inputs are`} someone else’s, for them to sign.
        </p>
      )}
    </div>
  );
}

/** What a decrypt would reveal, shown only when the user asks to see it. */
function DecryptPreview({
  item,
  params,
  onDecrypted,
}: {
  item: SignerPromptItem;
  params: Record<string, unknown>;
  onDecrypted: (plaintext: string) => void;
}) {
  const [state, setState] = useState<{ status: 'idle' | 'busy' } | { status: 'done'; text: string } | { status: 'error'; message: string }>({ status: 'idle' });
  const nip = item.question.startsWith('nip04') ? 'nip04' : 'nip44';

  const reveal = async () => {
    setState({ status: 'busy' });
    try {
      const impl = item.signer[nip];
      if (!impl) throw new Error(`This account can't use ${nip.toUpperCase()}`);
      const text = await impl.decrypt(String(params.pubkey), String(params.ciphertext));
      setState({ status: 'done', text });
      onDecrypted(text);
    } catch (error) {
      setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  };

  if (state.status === 'done') return <Message>{state.text}</Message>;
  return (
    <div className="space-y-2">
      <button
        type="button"
        onClick={reveal}
        disabled={state.status === 'busy'}
        className="inline-flex items-center gap-1.5 rounded text-sm font-medium text-ink-accent outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
      >
        {state.status === 'busy' && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
        Show message first
      </button>
      {state.status === 'error' && <p className="text-sm text-destructive">{state.message}</p>}
    </div>
  );
}

/** The question the host is asking right now, as a Din-level dialog. */
export function SignerPrompt({ item, onAnswer }: { item: SignerPromptItem; onAnswer: (answer: PromptAnswer) => void }) {
  const { users } = useCurrentUser();
  const [preview, setPreview] = useState<string | undefined>();
  const [chosenAccount, setChosenAccount] = useState(item.account);
  // A connect question with permissions has a second step: the account is
  // chosen, then what it may do without asking.
  const [step, setStep] = useState<'account' | 'permissions'>('account');
  const [allowed, setAllowed] = useState<Record<string, boolean>>({});

  const params = (item.request.params ?? {}) as Record<string, unknown>;
  const isConnect = item.question === 'connect' || item.question === 'getPublicKey' || item.question === 'getRelays';
  const permissions = isConnect && item.permissions?.length ? item.permissions : null;
  const onPermissions = permissions !== null && step === 'permissions';
  const draft = item.question === 'signEvent' ? parseDraftEvent(params.event) : null;
  const eventJson = item.question === 'signEvent' ? formatEventJson(params.event) : null;
  // A bunker client's name is all there is of it; a page or app is named by
  // where it runs, not by what it claims.
  const identity = useSiteIdentity(item.request.origin);
  const askerName = item.request.source === 'bunker' ? item.name : identity.name;
  const { title, detail } = onPermissions
    ? {
        title: `Let “${askerName}” do these without asking?`,
        detail: 'Turn off anything you’d rather be asked about each time. You can change this later in Settings, under Connected apps.',
      }
    : headline(item, askerName, isConnect);

  const answer = (choice: PromptAnswer['choice'], remember = false, rememberAs?: PromptAnswer['rememberAs']) =>
    onAnswer({
      choice,
      remember,
      rememberAs,
      preview: choice === 'allow' ? preview : undefined,
      account: isConnect && choice === 'allow' ? chosenAccount : undefined,
      permissions:
        permissions && choice === 'allow'
          ? permissions.map((p) => ({ ...p, allow: allowed[permissionKey(p)] ?? !p.broad }))
          : undefined,
    });
  /** On to the permissions, their switches set from what the chosen account remembers: on, unless it said no before. */
  const showPermissions = () => {
    if (!permissions) return;
    const next: Record<string, boolean> = {};
    for (const p of permissions) {
      const remembered = item.rememberedFor?.(chosenAccount, p);
      next[permissionKey(p)] = p.broad ? remembered === 'allow' : remembered !== 'deny';
    }
    setAllowed(next);
    setStep('permissions');
  };
  // A connect question offers a choice only when there is one to make.
  const choices =
    isConnect && !onPermissions && item.choices && (item.choices.length > 1 || item.another) ? item.choices : null;

  const isEncrypt = item.question === 'nip04.encrypt' || item.question === 'nip44.encrypt';
  const isDecrypt = item.question === 'nip04.decrypt' || item.question === 'nip44.decrypt';
  // A signed event names its author in its own card; otherwise the account is
  // worth a line only when there is more than one it could be.
  const showAccount = item.question !== 'signEvent' && users.length > 1 && !choices;
  const hasBody =
    item.question === 'signEvent' || isEncrypt || isDecrypt || Boolean(item.psbt) || showAccount || Boolean(choices) || onPermissions;

  return (
    <Dialog open onOpenChange={(open) => !open && answer('dismiss')}>
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[85vh] flex-col gap-0 p-0 sm:max-w-sm"
        // Nothing focused to answer with: a page that asks while the user is
        // typing mustn't have their Enter press Connect (or Allow).
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <DialogHeader className="items-center gap-0 px-6 pt-6 text-center sm:text-center">
          <span aria-hidden>
            <Artwork request={item.request} identity={identity} />
          </span>
          <DialogTitle className="mt-4 text-base leading-snug text-balance">{title}</DialogTitle>
          <DialogDescription className={detail ? 'mt-1 text-balance' : 'sr-only'}>
            {detail ?? (item.request.source === 'bunker' ? 'Connected with Nostr Connect' : item.request.origin)}
          </DialogDescription>
        </DialogHeader>

        {hasBody && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-6 pt-4">
            {item.question === 'signEvent' &&
              (draft ? <EmbeddedEvent event={draft} pubkey={item.account} /> : <UnreadableEvent kind={item.kind ?? null} />)}

            {item.replacement && <ReplacementWarning judgement={item.replacement} />}

            {eventJson && (
              <Collapsible>
                <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                  <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" aria-hidden />
                  Details
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-muted/50 p-3 font-mono text-xs">
                    {eventJson}
                  </pre>
                </CollapsibleContent>
              </Collapsible>
            )}

            {isEncrypt && (
              <>
                <Person label="To" pubkey={params.pubkey} />
                <Message>{String(params.plaintext ?? '')}</Message>
              </>
            )}

            {isDecrypt && (
              <>
                <Person label="From" pubkey={params.pubkey} />
                <DecryptPreview item={item} params={params} onDecrypted={setPreview} />
              </>
            )}

            {item.psbt && <Transaction summary={item.psbt} />}

            {showAccount && <Person label="As" pubkey={isConnect ? chosenAccount : item.account} />}

            {onPermissions && (
              <PermissionList
                permissions={permissions}
                allowed={allowed}
                onChange={(key, allow) => setAllowed((prev) => ({ ...prev, [key]: allow }))}
              />
            )}

            {choices && (
              <div role="radiogroup" aria-label="Account" className="-mx-2 space-y-0.5">
                {choices.map((choice) => (
                  <AccountChoice
                    key={choice.pubkey}
                    pubkey={choice.pubkey}
                    held={choice.held}
                    chosen={choice.pubkey === chosenAccount}
                    onChoose={() => setChosenAccount(choice.pubkey)}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="flex-col gap-2 p-6 pt-6 sm:flex-col">
          {onPermissions ? (
            <>
              <Button onClick={() => answer('allow')}>{item.another ? 'Sign in' : 'Connect'}</Button>
              <Button variant="secondary" onClick={() => setStep('account')}>
                Back
              </Button>
              <Button variant="ghost" onClick={() => answer('deny')}>
                Not now
              </Button>
            </>
          ) : isConnect ? (
            <>
              <Button onClick={() => (permissions ? showPermissions() : answer('allow'))}>
                {permissions ? 'Continue' : item.another ? 'Sign in' : 'Connect'}
              </Button>
              <Button variant="secondary" onClick={() => answer('deny')}>
                Not now
              </Button>
              {(item.request.source === 'tab' || item.request.source === 'worker') && !item.another && (
                <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => answer('block')}>
                  Block this site
                </Button>
              )}
            </>
          ) : item.replacement?.severity === 'nuke' ? (
            // Keeping what's there is the easy answer, and nothing about this
            // is remembered: the next one is asked about too.
            <>
              <Button onClick={() => answer('deny')}>Don’t replace</Button>
              <Button variant="ghost" className="text-destructive hover:text-destructive" onClick={() => answer('allow')}>
                Replace anyway
              </Button>
            </>
          ) : item.scope ? (
            <>
              <Button onClick={() => answer('allow')}>Allow</Button>
              {item.scope.longLivedUntil === undefined && (
                <Button variant="secondary" onClick={() => answer('allow', true, 'scope')}>
                  {`Always allow for ${item.scope.describe.target}`}
                </Button>
              )}
              <Button variant="ghost" onClick={() => answer('deny')}>
                Don’t allow
              </Button>
              {item.scope.longLivedUntil === undefined && (
                // Allowing the whole kind is for the rare app that really
                // needs it, so it's there only for whoever looks.
                <Collapsible className="text-center">
                  <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
                    <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" aria-hidden />
                    More options
                  </CollapsibleTrigger>
                  <CollapsibleContent className="pt-2">
                    <Button variant="outline" className="w-full" onClick={() => answer('allow', true, 'kind')}>
                      {`Always allow for ${item.scope.describe.everywhere}`}
                    </Button>
                  </CollapsibleContent>
                </Collapsible>
              )}
            </>
          ) : (
            <>
              <Button onClick={() => answer('allow')}>{item.question === 'signPsbt' ? 'Sign' : 'Allow'}</Button>
              {!alwaysAsks(item.question) && (
                <Button variant="secondary" onClick={() => answer('allow', true)}>
                  Always allow
                </Button>
              )}
              <Button variant="ghost" onClick={() => answer('deny')}>
                Don’t allow
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

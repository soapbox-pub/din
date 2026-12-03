import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useNostrLogin } from '@nostrify/react/login';
import { Bot, ChevronRight, KeyRound, SquareTerminal, TriangleAlert } from 'lucide-react';
import { EmbeddedEvent, UnreadableEvent } from '@/components/EmbeddedEvent';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import type { AppComponentProps } from '@/lib/apps';
import { formatEventJson, parseDraftEvent } from '@/lib/draftEvent';
import { getKindLabel } from '@/lib/kindLabels';
import { NOSTRD_LOGIN } from '@/lib/nostrd';
import {
  getProgramSignerBridge,
  PROGRAM_LOGIN,
  signerMethodOf,
  type ProgramLoginAnswer,
  type ProgramPermission,
  type ProgramSignerDecision,
  type ProgramSignerRequest,
} from '@/lib/programSigner';
import { permissionKey, type PermissionMethod, type RequestedPermission } from '@/lib/signerPermissions';
import { connectScopes } from '@/lib/signerScopes';
import { getProgramSignerRequest } from '@/lib/programSignerWindows';
import { PanelWindow } from '@/shared/panelWindow';
import type { PsbtSummary } from '@/shared/bitcoin';
import { headline } from '../programSignerText';
import { AccountChoice, Message, PermissionList, Person, Transaction } from '../SignerPrompt';

/** The program's tile: the picture its hello gave, for a login, else what it is. */
function Artwork({ request }: { request: ProgramSignerRequest }) {
  const Icon = request.via === 'Assistant' ? Bot : request.method.endsWith('_account') || request.method === 'set_password' ? KeyRound : SquareTerminal;
  const tile = (
    <span aria-hidden className="grid size-14 place-items-center rounded-2xl bg-secondary text-muted-foreground">
      <Icon className="size-7" />
    </span>
  );
  if (request.method !== PROGRAM_LOGIN || !request.image) return tile;
  return (
    <Avatar className="size-14 rounded-2xl">
      <AvatarImage src={request.image} alt="" />
      <AvatarFallback className="rounded-2xl bg-transparent">{tile}</AvatarFallback>
    </Avatar>
  );
}

/** A quiet warning above the buttons. */
function Note({ children }: { children: ReactNode }) {
  return (
    <div role="note" className="flex gap-2 rounded-xl bg-destructive/10 px-3 py-2.5 text-sm">
      <TriangleAlert className="mt-0.5 size-4.5 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden />
      <p>{children}</p>
    </div>
  );
}

/** Another program is using a login given to the one named. */
function LoginOfNote({ request }: { request: ProgramSignerRequest }) {
  if (!request.loginOf) return null;
  return (
    <Note>
      It’s using the sign-in you gave “{request.loginOf}”, so what you allowed that program doesn’t count for this one.
    </Note>
  );
}

/** What the program's command line, and where it runs from, say: for the Details. */
function Details({ request, where, extra }: { request: ProgramSignerRequest; where: string; extra?: ReactNode }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60">
        <ChevronRight className="size-3 transition-transform group-data-[state=open]:rotate-90" aria-hidden />
        Details
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 pt-2">
        {where && <p className="text-xs break-all text-muted-foreground">{where}</p>}
        <pre className="max-h-32 overflow-auto rounded-xl bg-muted/50 p-3 font-mono text-xs break-all whitespace-pre-wrap">
          {request.command}
        </pre>
        {extra}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A login's permission as the site signer's connect prompt lists them (SignerPrompt's PermissionList). */
function asRequested(permission: ProgramPermission): RequestedPermission | null {
  const method = signerMethodOf(permission.type);
  if (!method || method === 'signPsbt') return null;
  if (method !== 'signEvent') return { method: method as PermissionMethod };
  if (permission.kind === undefined) return null;
  // A program can't narrow a kind whose tags decide its reach (an API, a
  // file server, an app's data) to one place, so the whole kind starts off.
  const broad = connectScopes(permission.kind, {})?.wholeKind?.broad ?? true;
  return { method, kind: permission.kind, ...(broad && { broad }) };
}

/**
 * A program logging in (get_public_key): which of the user's accounts to
 * give it, Din's own first, and which of the permissions it asked for to
 * grant, each with a switch, as a site's connect prompt has them. Its name,
 * web page and picture are what it says of itself, so they're shown as that,
 * beside what Din knows: its path and command line.
 */
function LoginPrompt({ request, onAnswer }: { request: ProgramSignerRequest; onAnswer: (decision: ProgramSignerDecision, login?: ProgramLoginAnswer) => void }) {
  const { logins } = useNostrLogin();
  // Accounts kept in nostrd, the only ones it can give a program; Din's own first.
  const accounts = useMemo(() => [...new Set(logins.filter((l) => l.type === NOSTRD_LOGIN).map((l) => l.pubkey))], [logins]);
  const [chosen, setChosen] = useState<string | null>(null);
  const account = chosen && accounts.includes(chosen) ? chosen : (accounts[0] ?? null);
  const listed = useMemo(
    () =>
      request.permissions.flatMap((permission) => {
        const shown = asRequested(permission);
        return shown ? [{ permission, shown }] : [];
      }),
    [request.permissions],
  );
  const [allowed, setAllowed] = useState<Record<string, boolean>>({});
  const { title, detail } = headline(request, null);
  const where = [request.via && `From ${request.via}`, request.path].filter(Boolean).join(' · ');
  const says = [request.client && request.client !== request.program && `Calls itself “${request.client}”`, request.url]
    .filter(Boolean)
    .join(' · ');

  const signIn = () => {
    if (!account) return;
    const permissions = listed
      .filter(({ shown }) => allowed[permissionKey(shown)] ?? !shown.broad)
      .map(({ permission }) => permission);
    onAnswer('once', { account, permissions });
  };

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-6 [&>*]:shrink-0">
        <header className="flex flex-col items-center text-center">
          <Artwork request={request} />
          <h2 className="mt-4 text-base leading-snug font-semibold text-balance">{title}</h2>
          <p className="mt-1 text-sm text-balance text-muted-foreground">{where}</p>
          {says && (
            <p className="mt-1 text-xs break-all text-balance text-muted-foreground" title="What the program says about itself; Din can’t check it">
              {says} (unverified)
            </p>
          )}
        </header>

        <div className="space-y-4 pt-4">
          <LoginOfNote request={request} />
          {accounts.length > 0 ? (
            <section aria-label="Account">
              <h3 className="px-1 pb-1.5 text-xs font-semibold text-muted-foreground">Sign in as</h3>
              <div role="radiogroup" aria-label="Account" className="-mx-2 space-y-0.5">
                {accounts.map((pubkey) => (
                  <AccountChoice key={pubkey} pubkey={pubkey} held={false} chosen={pubkey === account} onChoose={() => setChosen(pubkey)} />
                ))}
              </div>
            </section>
          ) : (
            <p className="text-sm text-muted-foreground">You have no account on this computer’s signer to give it. Sign in to Din first.</p>
          )}
          {listed.length > 0 && (
            <>
              <p className="px-1 text-sm text-muted-foreground">{detail}</p>
              <PermissionList
                permissions={listed.map(({ shown }) => shown)}
                allowed={allowed}
                onChange={(key, allow) => setAllowed((prev) => ({ ...prev, [key]: allow }))}
              />
            </>
          )}
          <Details request={request} where="" />
        </div>
      </div>

      <footer className="flex shrink-0 flex-col gap-2 p-6">
        <Button className="rounded-full" disabled={!account} onClick={signIn}>
          Sign in
        </Button>
        <Button variant="ghost" className="rounded-full" onClick={() => onAnswer('deny')}>
          Don’t allow
        </Button>
      </footer>
    </>
  );
}

/** What a sign_psbt request would do with the account's bitcoin. */
function usePsbt(request: ProgramSignerRequest): PsbtSummary | null {
  const [summary, setSummary] = useState<PsbtSummary | null>(null);
  useEffect(() => {
    const psbt = request.params[0];
    if (request.method !== 'sign_psbt' || typeof psbt !== 'string' || psbt.length > 400_000 || !request.account) return;
    let live = true;
    void import('@/shared/bitcoin')
      .then(({ summarizePsbt }) => summarizePsbt(psbt, request.account!))
      .then((s) => live && setSummary(s))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [request]);
  return summary;
}

/** How many windows show each request (one, but for a remount). */
const mounted = new Map<number, number>();

function answer(requestId: number, decision: ProgramSignerDecision, login?: ProgramLoginAnswer): void {
  void getProgramSignerBridge()?.answer(requestId, decision, login).catch(() => {});
}

/**
 * A program asking to sign as the user (PROGRAM_SIGNER_APP_ID), one window
 * per request, opened from its notification by ProgramSignerHost: a window,
 * not a dialog, so it can be moved aside while the user looks at what asked,
 * and clicking elsewhere doesn't answer it. Answering closes it; closing it
 * or Escape is Don't allow, as closing sudo's prompt is. The host closes it
 * when the request is settled some other way (the notification's buttons, the
 * program quitting, nostrd giving up).
 */
export function ProgramSignerWindow({ windowId, params }: AppComponentProps) {
  const { close } = useWindowActions();
  const requestId = typeof params?.request === 'number' ? params.request : null;
  // Read once: answering forgets it, while the window plays its close.
  const [request] = useState(() => (requestId !== null ? getProgramSignerRequest(requestId) : undefined));
  useOwnWindowHeader();
  const kind = request?.method === PROGRAM_LOGIN ? 'Sign-in request' : 'Signing request';
  useWindowTitle(request ? `“${request.program}”` : kind);

  // However the window goes (its close button, the Dock's Quit), the program
  // hears no. Deferred, so a remount doesn't count as closing; main ignores a
  // request that's already settled.
  useEffect(() => {
    if (requestId === null) return;
    mounted.set(requestId, (mounted.get(requestId) ?? 0) + 1);
    return () => {
      mounted.set(requestId, (mounted.get(requestId) ?? 1) - 1);
      window.setTimeout(() => {
        if ((mounted.get(requestId) ?? 0) > 0) return;
        mounted.delete(requestId);
        answer(requestId, 'deny');
      }, 0);
    };
  }, [requestId]);

  return (
    <PanelWindow
      title={request ? `${kind} from “${request.program}”` : kind}
      region={WindowDragRegion}
      controls={<WindowControls />}
      bare
    >
        {request ? (
          <Prompt
            request={request}
            onAnswer={(decision, login) => {
              answer(request.requestId, decision, login);
              close(windowId);
            }}
          />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Nothing to answer: whatever asked has stopped waiting.</p>
        )}
    </PanelWindow>
  );
}

function Prompt({ request, onAnswer }: { request: ProgramSignerRequest; onAnswer: (decision: ProgramSignerDecision, login?: ProgramLoginAnswer) => void }) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    onAnswer('deny');
  };
  return (
    // Nothing is focused to answer with: Enter mustn't press Allow.
    <div className="flex min-h-0 flex-1 flex-col outline-none" tabIndex={-1} onKeyDown={onKeyDown}>
      {request.method === PROGRAM_LOGIN ? <LoginPrompt request={request} onAnswer={onAnswer} /> : <RequestPrompt request={request} onAnswer={onAnswer} />}
    </div>
  );
}

function RequestPrompt({ request, onAnswer }: { request: ProgramSignerRequest; onAnswer: (decision: ProgramSignerDecision) => void }) {
  const psbt = usePsbt(request);
  const { title, detail } = headline(request, psbt);
  const event = request.method === 'sign_event' ? request.params[0] : undefined;
  const draft = event !== undefined ? parseDraftEvent(event) : null;
  const eventJson = event !== undefined ? formatEventJson(event) : null;
  const isEncrypt = request.method === 'nip04_encrypt' || request.method === 'nip44_encrypt';
  const isDecrypt = request.method === 'nip04_decrypt' || request.method === 'nip44_decrypt';
  const where = [request.via && `From ${request.via}`, request.path].filter(Boolean).join(' · ');
  const kindLabel = request.method === 'sign_event' && request.kind !== null ? getKindLabel(request.kind).toLowerCase() : null;

  return (
    <>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-6 pt-6 [&>*]:shrink-0">
        <header className="flex flex-col items-center text-center">
          <Artwork request={request} />
          <h2 className="mt-4 text-base leading-snug font-semibold text-balance">{title}</h2>
          <p className="mt-1 text-sm text-balance text-muted-foreground">{detail ?? where}</p>
        </header>

        <div className="space-y-3 pt-4">
          <LoginOfNote request={request} />
          {request.method === 'sign_event' &&
            (draft && request.account ? <EmbeddedEvent event={draft} pubkey={request.account} /> : <UnreadableEvent kind={request.kind} />)}

          {isEncrypt && (
            <>
              <Person label="To" pubkey={request.params[0]} />
              <Message>{String(request.params[1] ?? '')}</Message>
            </>
          )}

          {isDecrypt && <Person label="From" pubkey={request.params[0]} />}

          {psbt && <Transaction summary={psbt} />}

          {request.method === 'set_active' && <Person label="To" pubkey={request.params[0]} />}

          {request.method !== 'set_active' && request.account && !request.method.endsWith('_account') && (
            <Person label="As" pubkey={request.account} />
          )}

          <Details
            request={request}
            where={detail ? where : ''}
            extra={
              eventJson && (
                <pre className="max-h-48 overflow-auto rounded-xl bg-muted/50 p-3 font-mono text-xs break-all whitespace-pre-wrap">
                  {eventJson}
                </pre>
              )
            }
          />
        </div>
      </div>

      <footer className="flex shrink-0 flex-col gap-2 p-6">
        <Button className="rounded-full" onClick={() => onAnswer('once')}>
          {request.method === 'sign_psbt' ? 'Sign' : 'Allow'}
        </Button>
        {request.canConversation ? (
          <Button variant="secondary" className="rounded-full" onClick={() => onAnswer('conversation')}>
            Allow for this conversation
          </Button>
        ) : (
          request.canProcess && (
            <Button variant="secondary" className="rounded-full" onClick={() => onAnswer('process')}>
              Allow until it quits
            </Button>
          )
        )}
        {request.canAlwaysProgram && (
          <Button
            variant="secondary"
            className="rounded-full"
            title={`“${request.program}” won’t ask again to sign, encrypt or decrypt anything as you`}
            onClick={() => onAnswer('program')}
          >
            Always allow “{request.program}”
          </Button>
        )}
        {request.canAlways && (
          <Button variant="secondary" className="rounded-full" onClick={() => onAnswer('always')}>
            {kindLabel ? `Always allow ${kindLabel} only` : 'Always allow'}
          </Button>
        )}
        <Button variant="ghost" className="rounded-full" onClick={() => onAnswer('deny')}>
          Don’t allow
        </Button>
      </footer>
    </>
  );
}

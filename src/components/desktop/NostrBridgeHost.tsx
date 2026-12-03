import { useCallback, useEffect, useRef, useState } from 'react';
import type { NostrEvent, NostrSigner } from '@nostrify/nostrify';
import type { NUser } from '@nostrify/react/login';
import { KeyRound } from 'lucide-react';
import { verifyEvent } from 'nostr-tools';
import { useNostr } from '@nostrify/react';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useAppContext } from '@/hooks/useAppContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { getBunkerBridge } from '@/lib/bunkerBridge';
import { useSignerGrants } from '@/hooks/useSignerGrants';
import { closeNotification, notify } from '@/lib/notificationCenter';
import {
  getNostrHostBridge,
  type NostrBridgeRequest,
  type NostrBridgeResponse,
  type RememberedDecision,
  type SignerErrorName,
} from '@/lib/nostrBridge';
import {
  decide,
  isSignerMethod,
  permissionKey,
  rememberedDecision,
  requestedPermissions,
  withDecision,
  withPermissionDecision,
  withScopeDecision,
  type Decision,
  type GrantRules,
  type GuardedMethod,
  type RequestedPermission,
  type SignerMethod,
  type SignerGrants,
  type SiteGrant,
} from '@/lib/signerPermissions';
import { originLabel, questionTitle } from '@/lib/signerLabels';
import { APP_DATA_KIND, MAX_CLOCK_SKEW_SECONDS, isAppDataDTag } from '@/lib/appData';
import { serveAppSignerRequests } from '@/lib/appSigner';
import { canSignBitcoin } from '@/lib/bitcoinSigners';
import type { PsbtSummary } from '@/shared/bitcoin';
import { SignerPrompt, type PromptAnswer, type SignerPromptItem } from '@/components/desktop/SignerPrompt';
import { CONNECT_APP_APP_ID, connectAppParams } from '@/lib/settingsWindows';
import { readEventScope, type ScopeReading } from '@/lib/signerScopes';
import type { ReplacementJudgement } from '@/lib/replaceableGuard';
import { checkReplacement, rememberReplaceable } from '@/lib/replaceableHistory';

/** What a signing request's tags reach, once read (and not refused). */
type ScopedReading = Extract<ScopeReading, { type: 'scoped' }>;

/** At most this many questions per site in RATE_WINDOW_MS; more are refused unasked. */
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 30_000;

/** lastUsed is written at most this often per site, to keep sync quiet. */
const TOUCH_INTERVAL_MS = 60 * 60_000;

const REJECTED = 'User rejected the request';

/** A failure window.nostr rejects with as a DOMException of this name (or a TypeError). */
class SignerError extends Error {
  constructor(readonly errorName: SignerErrorName, message: string) {
    super(message);
  }
}

const rejected = () => new SignerError('NotAllowedError', REJECTED);
const notHeld = () => new SignerError('NotFoundError', 'This site isn’t signed in with that account');
const invalid = (message: string) => new SignerError('TypeError', message);

/** window.nostr's own methods beyond NIP-07's (nostr-preload.cjs). */
const IDENTITY_METHODS = new Set(['connect', 'getSigner', 'disconnect']);

/** One signed-in account and its site grants. */
interface AccountGrants {
  user: NUser;
  grants: SignerGrants;
  setGrants: (update: (prev: SignerGrants) => SignerGrants) => void;
}

/** Feeds one account's grants to the host (one per signed-in account). */
function AccountGrantsFeed({ user, onChange }: { user: NUser; onChange: (pubkey: string, entry: AccountGrants | null) => void }) {
  const { grants, setGrants } = useSignerGrants(user);
  useEffect(() => {
    onChange(user.pubkey, { user, grants, setGrants });
  }, [user, grants, setGrants, onChange]);
  useEffect(() => () => onChange(user.pubkey, null), [user.pubkey, onChange]);
  return null;
}

/** A NIP-07 event template, checked: what a page sent may be anything. */
interface EventTemplate {
  kind: number;
  content: string;
  tags: string[][];
  created_at: number;
}

function parseTemplate(input: unknown): EventTemplate {
  const e = (input ?? {}) as Record<string, unknown>;
  if (typeof e.kind !== 'number' || !Number.isInteger(e.kind) || e.kind < 0 || e.kind > 65535) {
    throw invalid('Invalid event: kind');
  }
  const content = e.content ?? '';
  if (typeof content !== 'string') throw invalid('Invalid event: content');
  const tags = e.tags ?? [];
  if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((v) => typeof v === 'string'))) {
    throw invalid('Invalid event: tags');
  }
  const now = Math.floor(Date.now() / 1000);
  const createdAt = e.created_at ?? now;
  if (typeof createdAt !== 'number' || !Number.isInteger(createdAt) || createdAt < 0) {
    throw invalid('Invalid event: created_at');
  }
  // An event from the future would outrank every later one of its kind.
  if (createdAt > now + MAX_CLOCK_SKEW_SECONDS) throw invalid('Invalid event: created_at is in the future');
  // Din's own app data (which sites may use the signer, installed apps) is
  // Din's to write: a site that may keep its settings in kind 30078 mustn't
  // keep them under Din's names.
  if (e.kind === APP_DATA_KIND && (tags as string[][]).some(([name, value]) => name === 'd' && isAppDataDTag(value))) {
    throw new Error("Din's own settings can only be written by Din");
  }
  return { kind: e.kind, content, tags: tags as string[][], created_at: createdAt };
}

function stringParam(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== 'string') throw invalid(`Invalid ${name}`);
  return value;
}

/** Loaded when something first asks to sign a Bitcoin transaction. */
const loadBitcoin = () => import('@/shared/bitcoin');

/**
 * What a signPsbt request would do with `account`'s bitcoin, for its prompt.
 * Throws, before anything is asked, for a PSBT that isn't one or has nothing
 * of the account's to sign.
 */
async function readPsbt(params: Record<string, unknown>, account: string): Promise<PsbtSummary> {
  const psbt = stringParam(params, 'psbt');
  if (psbt.length > 400_000) throw new Error('That transaction is too big');
  return (await loadBitcoin()).summarizePsbt(psbt, account);
}

/**
 * Desktop-lifetime host for Din's signer as other software sees it: NIP-07
 * window.nostr in browser tabs and installed web apps (electron/nostr-preload.cjs),
 * and self.nostr in their service workers and Din apps',
 * Din's own app windows with the nostr permission (din.account.nostr, by way
 * of src/lib/appSigner.ts), and apps connected over NIP-46 (electron/bunker.mts).
 * Main, or the app's window, establishes who is asking; this decides, asks
 * the user when it has to, and signs with the account's signer.
 *
 * - window.nostr's own methods act as the account signed in to Din, as they
 *   always have. A client that holds its accounts itself asks for one with
 *   connect() (the user picks which), acts as it through the signer that
 *   gives it or getSigner(pubkey), which switching Din's account doesn't
 *   change, and lets it go with disconnect(pubkey). A site holds an account
 *   when that account's grant for it is connected.
 * - A website, in a tab or by its worker, has to be **connected** before it
 *   learns who the user is. Installed apps are connected by being installed,
 *   and Din's apps by holding the nostr permission.
 * - A question asked right after the user pressed something in the asker is
 *   a dialog; any other (on load, from a background tab, a worker or a
 *   bunker client) is a notification first, which brings up the dialog when
 *   clicked and is a no when dismissed, so sites can ask whenever they like
 *   without taking the screen.
 * - Signing (per kind) and encrypting or decrypting (per method) are asked
 *   about, unless the user remembered an answer for that site and that
 *   account. Kinds whose reach their tags decide (NIP-98 HTTP auth, Blossom
 *   tokens, relay AUTH, app data: src/lib/signerScopes.ts) are asked about
 *   and remembered per server, relay or `d`, and refused unasked when the
 *   server or the browser would refuse them anyway; a connected site's
 *   NIP-98 for its own origin is signed unasked.
 * - An event that would wipe out most of the replaceable event it replaces
 *   (a follow list, a profile: src/lib/replaceableGuard.ts) is always asked
 *   about, whatever was remembered, when the relays (or what this computer
 *   last saw) say what it replaces in time.
 * - Signing a Bitcoin transaction (signPsbt) is asked about every time, with
 *   where the money goes and the fee, as the PSBT itself says.
 * - Closing the prompt (or dismissing its notification) is a no, never
 *   remembered, and that tab, or the site's workers, can't ask again until
 *   it navigates or the user clicks in one of the site's pages.
 * - One question at a time; queued ones that a remembered answer has since
 *   settled are answered without being shown.
 * - A page's promise rejects with a DOMException it can tell apart
 *   (SignerError): NotFoundError when the site doesn't hold the account,
 *   NotAllowedError when the answer was no, TypeError for a malformed call.
 *
 * Renders the prompt. Outside the Electron shell only Din's apps ask.
 */
export function NostrBridgeHost() {
  const { user, users } = useCurrentUser();
  const { config } = useAppContext();

  const { open } = useWindowActions();
  const { nostr } = useNostr();
  // The relays the replaceable-event guard asks; read when a request comes.
  const nostrRef = useRef(nostr);
  useEffect(() => {
    nostrRef.current = nostr;
  }, [nostr]);
  const [queue, setQueue] = useState<SignerPromptItem[]>([]);

  // A nostrconnect:// link opened in a page goes to Settings' Connect an App
  // window, which shows the app it's for and connects it only if the user
  // says so.
  useEffect(() => {
    return getBunkerBridge()?.onLink((uri) => {
      open(CONNECT_APP_APP_ID, connectAppParams(uri));
    });
  }, [open]);

  // The request handler is subscribed once; it reads the latest of these.
  const latest = useRef({ user, users, relays: config.relayMetadata.relays });
  useEffect(() => {
    latest.current = { user, users, relays: config.relayMetadata.relays };
  }, [user, users, config.relayMetadata.relays]);

  /** Every signed-in account's site grants, as each one's feed reports them. */
  const accounts = useRef(new Map<string, AccountGrants>());
  /** Counts grant changes, so queued questions are looked at again. */
  const [grantsVersion, setGrantsVersion] = useState(0);
  const onAccountGrants = useCallback((pubkey: string, entry: AccountGrants | null) => {
    if (entry) accounts.current.set(pubkey, entry);
    else accounts.current.delete(pubkey);
    setGrantsVersion((v) => v + 1);
  }, []);

  const queueRef = useRef<SignerPromptItem[]>([]);
  const nextItemId = useRef(1);
  /** `${wcId}|${origin}` (`worker|${origin}` for a site's workers): askers whose prompt was dismissed. */
  const suppressed = useRef(new Set<string>());
  const asked = useRef(new Map<string, number[]>());
  /**
   * Bunker answers remembered while their questions were queued. Main keeps
   * the real grants; this only lets the questions behind one be settled by it.
   */
  const bunkerAnswers = useRef(new Map<string, GrantRules>());

  const updateQueue = useCallback((update: (q: SignerPromptItem[]) => SignerPromptItem[]) => {
    queueRef.current = update(queueRef.current);
    setQueue(queueRef.current);
  }, []);

  const settle = useCallback(
    (item: SignerPromptItem, answer: PromptAnswer) => {
      const current = queueRef.current.find((i) => i.id === item.id);
      if (!current) return;
      updateQueue((q) => q.filter((i) => i.id !== item.id));
      if (queueRef.current.length === 0) bunkerAnswers.current.clear();
      if (!current.attended) closeNotification(`signer:${item.id}`, 'closed');
      current.resolve(answer);
    },
    [updateQueue],
  );

  /** Bring an unattended question on screen: the user clicked its notification. */
  const attend = useCallback(
    (id: number) => updateQueue((q) => q.map((i) => (i.id === id ? { ...i, attended: true } : i))),
    [updateQueue],
  );

  /**
   * Put a question to the user; resolves with their answer. One asked right
   * after the user pressed something in the asker (or by a Din app's window)
   * is a dialog; any other (a page asking on load, a background tab, a
   * worker, a bunker client) is a notification first, so nothing takes the
   * screen while the user is elsewhere: clicking it brings up the dialog, and
   * dismissing it is a no. Like Tenna's lock-screen notice, it says what kind
   * of thing is asked, never what's in it.
   */
  const ask = useCallback(
    (item: Omit<SignerPromptItem, 'id' | 'resolve' | 'attended'>): Promise<PromptAnswer> =>
      new Promise((resolve) => {
        const { request } = item;
        const attended = request.userActivated || request.appWindow === true;
        const full: SignerPromptItem = { ...item, id: nextItemId.current++, resolve, attended };
        updateQueue((q) => [...q, full]);
        if (attended) return;
        notify({
          id: `signer:${full.id}`,
          source: { name: 'Din', icon: KeyRound },
          title: `${item.name} is asking`,
          body: questionTitle(item.question, item.kind),
          badge: KeyRound,
          actions: [{ id: 'deny', label: 'Don’t allow' }],
          onActivate: (action) => {
            if (action === 'deny') settle(full, { choice: 'deny', remember: false });
            else attend(full.id);
          },
          onClose: (reason) => {
            // Dismissed unanswered; clicking it (attend) closes it too.
            const queued = queueRef.current.find((i) => i.id === full.id);
            if (reason === 'dismissed' && queued && !queued.attended) settle(queued, { choice: 'dismiss', remember: false });
          },
        });
      }),
    [updateQueue, settle, attend],
  );

  // A queued question may have been settled by an answer the user just
  // remembered for another (the grants changed): answer it without showing it. The dialog is the
  // first question the user is looking at; the rest wait, unattended ones in
  // the notification center.
  useEffect(() => {
    for (const item of queue) {
      const decision = item.recheck();
      if (decision !== 'ask') settle(item, { choice: decision, remember: false });
    }
  }, [queue, grantsVersion, settle]);
  const head = queue.find((i) => i.attended);

  // Questions asked as the previous account are dropped on a switch, except
  // those from a signer pinned to its own (connect or getSigner) or a site
  // asking for an account (connect).
  const pubkey = user?.pubkey;
  const previousPubkey = useRef(pubkey);
  useEffect(() => {
    if (previousPubkey.current === pubkey) return;
    previousPubkey.current = pubkey;
    for (const item of queueRef.current) {
      if (item.request.source === 'bunker' || item.choices) continue;
      if ((item.request.params as { account?: unknown } | undefined)?.account !== undefined) continue;
      settle(item, { choice: 'dismiss', remember: false });
    }
  }, [pubkey, settle]);

  useEffect(() => {
    const bridge = getNostrHostBridge();

    const userOf = (account: string) => latest.current.users.find((u) => u.pubkey === account);
    const grantOf = (account: string, origin: string) => accounts.current.get(account)?.grants[origin];
    /** Whether a site holds a signed-in account. */
    const holds = (origin: string, account: string | undefined) =>
      account !== undefined && Boolean(userOf(account)) && grantOf(account, origin)?.status === 'connected';
    /** Change one account's grant for a site; what's read next sees it at once. */
    const updateGrant = (
      account: string,
      origin: string,
      update: (grant: SiteGrant | undefined) => SiteGrant | undefined,
    ) => {
      const entry = accounts.current.get(account);
      if (!entry) return;
      const apply = (prev: SignerGrants): SignerGrants => {
        const next = { ...prev };
        const grant = update(prev[origin]);
        if (grant) next[origin] = grant;
        else delete next[origin];
        return next;
      };
      entry.grants = apply(entry.grants);
      entry.setGrants(apply);
    };

    const rateLimited = (origin: string): boolean => {
      const now = Date.now();
      const recent = (asked.current.get(origin) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
      if (recent.length >= RATE_LIMIT) return true;
      asked.current.set(origin, [...recent, now]);
      return false;
    };

    async function fulfill(
      signer: NostrSigner,
      account: string,
      method: SignerMethod,
      params: Record<string, unknown>,
      preview: string | undefined,
    ): Promise<unknown> {
      switch (method) {
        case 'getPublicKey':
          return account;
        case 'getRelays': {
          const map: Record<string, { read: boolean; write: boolean }> = {};
          for (const relay of latest.current.relays) map[relay.url] = { read: relay.read, write: relay.write };
          return map;
        }
        case 'signEvent': {
          const template = parseTemplate(params.event);
          const signed: NostrEvent = await signer.signEvent(template);
          // Check what the signer gave back rather than trusting it.
          if (
            signed.pubkey !== account ||
            signed.kind !== template.kind ||
            signed.content !== template.content ||
            signed.created_at !== template.created_at ||
            JSON.stringify(signed.tags) !== JSON.stringify(template.tags) ||
            !verifyEvent(signed)
          ) {
            throw new Error('The signer returned a different event');
          }
          // What the replaceable-event guard compares the next version with.
          void rememberReplaceable(signed);
          return signed;
        }
        case 'nip04.encrypt':
        case 'nip04.decrypt':
        case 'nip44.encrypt':
        case 'nip44.decrypt': {
          const [nip, op] = method.split('.') as ['nip04' | 'nip44', 'encrypt' | 'decrypt'];
          if (op === 'decrypt' && preview !== undefined) return preview;
          const impl = signer[nip];
          if (!impl) throw new Error(`This account can't use ${nip.toUpperCase()}`);
          const peer = stringParam(params, 'pubkey');
          return op === 'encrypt'
            ? impl.encrypt(peer, stringParam(params, 'plaintext'))
            : impl.decrypt(peer, stringParam(params, 'ciphertext'));
        }
        case 'signPsbt': {
          const psbt = stringParam(params, 'psbt');
          if (!canSignBitcoin(signer)) throw new Error('This account can’t sign Bitcoin transactions');
          const signed: unknown = await signer.signPsbt(psbt);
          // Check what the signer gave back rather than trusting it.
          const { psbtTxid } = await loadBitcoin();
          if (typeof signed !== 'string' || psbtTxid(signed) !== psbtTxid(psbt)) {
            throw new Error('The signer returned a different transaction');
          }
          return signed;
        }
      }
    }

    /**
     * Give a site an account (connect): the user always picks which
     * of the signed-in accounts, and it resolves with the one they gave.
     * The permissions it asks for (connect({ permissions })) are shown next,
     * each with a switch, and those the user leaves on are allowed without
     * asking from then on.
     */
    async function connectAnother(request: NostrBridgeRequest, name: string, tabKey: string): Promise<string> {
      const { origin } = request;
      const { users } = latest.current;
      let permissions: RequestedPermission[];
      try {
        permissions = requestedPermissions((request.params as { permissions?: unknown } | undefined)?.permissions);
      } catch (error) {
        throw invalid(error instanceof Error ? error.message : 'Invalid permissions');
      }
      if (suppressed.current.has(tabKey)) throw rejected();
      const choices = users
        .filter((u) => grantOf(u.pubkey, origin)?.status !== 'blocked')
        .map((u) => ({ pubkey: u.pubkey, held: holds(origin, u.pubkey) }));
      // Din's account first, unless the site has it already.
      const first = choices.find((c) => !c.held) ?? choices[0];
      if (!first) throw rejected();
      const answer = await ask({
        request,
        question: request.source === 'tab' ? 'connect' : 'getPublicKey',
        name,
        account: first.pubkey,
        signer: userOf(first.pubkey)?.signer ?? users[0].signer,
        choices,
        another: choices.some((c) => c.held),
        permissions: permissions.length > 0 ? permissions : undefined,
        rememberedFor: (account, permission) => {
          const g = grantOf(account, origin);
          return g?.status === 'connected' ? rememberedDecision(g, permission) : undefined;
        },
        recheck: () => 'ask',
      });
      if (answer.choice !== 'allow' || !answer.account) {
        if (answer.choice === 'dismiss') suppressed.current.add(tabKey);
        throw rejected();
      }
      const chosen = answer.account;
      if (!userOf(chosen) || grantOf(chosen, origin)?.status === 'blocked') throw rejected();
      const now = Date.now();
      // Only what the site asked for is written: a switch left on allows it,
      // and one turned off takes back an earlier "allow" (it's asked about
      // again), while an earlier "don't allow" stays.
      const requested = new Set(permissions.map(permissionKey));
      const switches = (answer.permissions ?? []).filter((p) => requested.has(permissionKey(p)));
      updateGrant(chosen, origin, (g) => {
        let grant: SiteGrant =
          g?.status === 'connected' ? g : { status: 'connected', name, methods: {}, kinds: {}, createdAt: now, lastUsed: now };
        for (const { allow, ...permission } of switches) {
          const remembered = rememberedDecision(grant, permission);
          if (allow) grant = withPermissionDecision(grant, permission, 'allow');
          else if (remembered === 'allow') grant = withPermissionDecision(grant, permission, null);
        }
        return grant;
      });
      return chosen;
    }

    /**
     * Connect a site to Din's account, as window.nostr always has: a website
     * (a tab or its worker) is asked about, and an installed app or Din's own
     * app is connected by being installed or holding the nostr permission.
     */
    async function connectDesktop(request: NostrBridgeRequest, account: string, name: string, tabKey: string): Promise<void> {
      const { origin } = request;
      const grant = grantOf(account, origin);
      if (grant?.status === 'blocked') throw rejected();
      if (grant) return;
      // A website, in a tab or by its worker, is asked about; an installed
      // app is connected by being installed, and a Din app by holding the
      // nostr permission.
      if (request.source === 'tab' || request.source === 'worker') {
        if (suppressed.current.has(tabKey)) throw rejected();
        const answer = await ask({
          request,
          question: 'connect',
          name,
          account,
          signer: userOf(account)!.signer,
          recheck: () => {
            const g = grantOf(account, origin);
            return g ? (g.status === 'blocked' ? 'deny' : 'allow') : 'ask';
          },
        });
        if (latest.current.user?.pubkey !== account) throw rejected();
        if (answer.choice === 'block') {
          updateGrant(account, origin, () => ({ status: 'blocked', name, methods: {}, kinds: {}, createdAt: Date.now(), lastUsed: Date.now() }));
          throw rejected();
        }
        if (answer.choice !== 'allow') {
          if (answer.choice === 'dismiss') suppressed.current.add(tabKey);
          throw rejected();
        }
      }
      // Connecting a site (or installing an app) lets it see who you are.
      const now = Date.now();
      updateGrant(account, origin, (g) => g ?? { status: 'connected', name, methods: {}, kinds: {}, createdAt: now, lastUsed: now });
    }

    /**
     * What signing an event involves beyond its kind: what its tags reach
     * (signerScopes.ts), or why it's refused without asking; and, for a
     * guarded replaceable event, whether it would wipe out most of the latest
     * version (replaceableHistory.ts), which never takes more than a moment
     * and says nothing when the relays don't answer.
     */
    async function readSigning(
      request: NostrBridgeRequest,
      template: EventTemplate,
      account: string,
    ): Promise<{ scoped?: ScopedReading; replacement?: ReplacementJudgement }> {
      const reading = readEventScope(template, {
        origin: request.origin,
        browser: request.source !== 'bunker',
        now: Math.floor(Date.now() / 1000),
      });
      if (reading?.type === 'reject') throw new SignerError(reading.errorName, reading.message);
      const replacement = await checkReplacement(nostrRef.current, account, template);
      return { scoped: reading ?? undefined, replacement: replacement ?? undefined };
    }

    /**
     * What the grant's answer comes to once the event itself is weighed: a
     * connected site's NIP-98 for its own origin is allowed unasked, while a
     * long-lived Blossom token and an event that would wipe out most of what
     * it replaces are asked about, whatever was remembered. A no stays a no.
     */
    function weigh(
      decision: Decision | 'ask',
      connected: boolean,
      scoped: ScopedReading | undefined,
      replacement: ReplacementJudgement | undefined,
    ): Decision | 'ask' {
      if (decision === 'deny') return decision;
      if (decision === 'ask' && scoped?.sameOrigin && connected) decision = 'allow';
      if (scoped?.longLivedUntil !== undefined || replacement?.severity === 'nuke') return 'ask';
      return decision;
    }

    /** A copy of `rules` with the answer to a signing question remembered: per scope, or for the whole kind. */
    function rememberAnswer<G extends GrantRules>(
      rules: G,
      method: SignerMethod,
      kind: number | undefined,
      scoped: ScopedReading | undefined,
      answer: PromptAnswer,
      decision: Decision,
    ): G {
      if (method === 'signEvent' && scoped && answer.rememberAs !== 'kind') {
        return scoped.scopes.reduce((g, scope) => withScopeDecision(g, scope.key, decision), rules);
      }
      return withDecision(rules, method as GuardedMethod, kind, decision);
    }

    /** Decide on a request as `account`, which the asker holds, asking if need be, and fulfil it. */
    async function decideAndFulfill(
      request: NostrBridgeRequest,
      method: SignerMethod,
      account: string,
      name: string,
      tabKey: string,
    ): Promise<unknown> {
      const { origin } = request;
      const params = (request.params ?? {}) as Record<string, unknown>;
      const signerUser = userOf(account);
      const grant = grantOf(account, origin);
      if (!signerUser || !grant) throw notHeld();
      if (Date.now() - grant.lastUsed > TOUCH_INTERVAL_MS) {
        updateGrant(account, origin, (g) => (g ? { ...g, lastUsed: Date.now() } : g));
      }

      if (method === 'signEvent') {
        const claimed = (params.event as { pubkey?: unknown } | undefined)?.pubkey;
        if (claimed !== undefined && claimed !== account) throw invalid('That event is for a different account');
      }
      const template = method === 'signEvent' ? parseTemplate(params.event) : undefined;
      const kind = template?.kind;
      const psbt = method === 'signPsbt' ? await readPsbt(params, account) : undefined;
      const { scoped, replacement } = template ? await readSigning(request, template, account) : {};
      const current = () => {
        const g = grantOf(account, origin);
        return weigh(decide(g, method, kind, scoped?.scopes), g?.status === 'connected', scoped, replacement);
      };
      let preview: string | undefined;
      const decision = current();
      if (decision === 'deny') throw rejected();
      if (decision === 'ask') {
        if (suppressed.current.has(tabKey)) throw rejected();
        if (rateLimited(origin)) throw new SignerError('NotAllowedError', 'Too many requests; try again in a moment');
        const answer = await ask({
          request,
          question: method,
          kind,
          psbt,
          scope: scoped,
          replacement,
          name,
          account,
          signer: signerUser.signer,
          recheck: current,
        });
        // Disconnected, or signed out of Din, while the question waited.
        if (!userOf(account) || grantOf(account, origin)?.status !== 'connected') throw notHeld();
        if (answer.remember && (answer.choice === 'allow' || answer.choice === 'deny')) {
          const remembered: Decision = answer.choice;
          updateGrant(account, origin, (g) => (g ? rememberAnswer(g, method, kind, scoped, answer, remembered) : g));
        }
        if (answer.choice !== 'allow') {
          if (answer.choice === 'dismiss' && (request.source === 'tab' || request.source === 'worker')) suppressed.current.add(tabKey);
          throw rejected();
        }
        preview = answer.preview;
      }

      return fulfill(signerUser.signer, account, method, params, preview);
    }

    /** A web page's, installed app's or Din app's request. */
    async function handlePage(request: NostrBridgeRequest): Promise<unknown> {
      const { origin, method } = request;
      if (!isSignerMethod(method) && !IDENTITY_METHODS.has(method)) throw invalid(`Unsupported method: ${method}`);
      const params = (request.params ?? {}) as Record<string, unknown>;
      const account = params.account;
      if (account !== undefined && (typeof account !== 'string' || !/^[0-9a-f]{64}$/.test(account))) {
        throw invalid('Invalid public key');
      }

      // The site lets an account go: never asked, and done whether it held it
      // or not (signed out of Din, or disconnected already). A block stays.
      if (method === 'disconnect') {
        if (account === undefined) throw invalid('Invalid public key');
        updateGrant(account, origin, (g) => (g?.status === 'connected' ? undefined : g));
        return null;
      }

      if (latest.current.users.length === 0) throw new SignerError('NotAllowedError', 'Not signed in to Din');
      const tabKey = request.source === 'worker' ? `worker|${origin}` : `${request.wcId}|${origin}`;
      // A click in one of the site's pages lets it, and its workers, ask again.
      if (request.userActivated) {
        suppressed.current.delete(tabKey);
        suppressed.current.delete(`worker|${origin}`);
      }
      const name = originLabel(origin);

      if (method === 'connect') return connectAnother(request, name, tabKey);

      // Pinned to an account the site was given (a signer from connect or
      // getSigner), which switching Din's account doesn't change.
      if (account !== undefined) {
        if (!holds(origin, account)) throw notHeld();
        if (method === 'getSigner') return account;
        if (!isSignerMethod(method)) throw invalid(`Unsupported method: ${method}`);
        return decideAndFulfill(request, method, account, name, tabKey);
      }
      if (method === 'getSigner') throw invalid('Invalid public key');
      if (!isSignerMethod(method)) throw invalid(`Unsupported method: ${method}`);

      // window.nostr's own methods act as Din's account, as they always have.
      const { user } = latest.current;
      if (!user) throw new SignerError('NotAllowedError', 'Not signed in to Din');
      await connectDesktop(request, user.pubkey, name, tabKey);
      return decideAndFulfill(request, method, user.pubkey, name, tabKey);
    }

    /** An app connected over NIP-46. Its grants live with the connection, in main. */
    async function handleBunker(
      request: NostrBridgeRequest,
      method: SignerMethod,
    ): Promise<{ result: unknown; remember?: RememberedDecision[] }> {
      const client = request.client;
      const account = request.account;
      if (!client || !account) throw new Error('Invalid request');
      const params = (request.params ?? {}) as Record<string, unknown>;
      const signerUser = latest.current.users.find((u) => u.pubkey === account);
      if (!signerUser) throw new Error("Din isn't signed in to the account this app is connected to");

      const template = method === 'signEvent' ? parseTemplate(params.event) : undefined;
      const kind = template?.kind;
      const psbt = method === 'signPsbt' ? await readPsbt(params, account) : undefined;
      if (method === 'signEvent') {
        const claimed = (params.event as { pubkey?: unknown } | undefined)?.pubkey;
        if (claimed !== undefined && claimed !== account) throw new Error('That event is for a different account');
      }
      const { scoped, replacement } = template ? await readSigning(request, template, account) : {};

      const rules = () => {
        const answered = bunkerAnswers.current.get(request.origin);
        return {
          status: 'connected' as const,
          methods: { ...client.grants.methods, ...answered?.methods },
          kinds: { ...client.grants.kinds, ...answered?.kinds },
          scopes: { ...client.grants.scopes, ...answered?.scopes },
        };
      };
      const current = () => weigh(decide(rules(), method, kind, scoped?.scopes), true, scoped, replacement);
      const decision = current();
      if (decision === 'deny') throw new Error(REJECTED);
      let remember: RememberedDecision[] | undefined;
      let preview: string | undefined;
      if (decision === 'ask') {
        if (rateLimited(request.origin)) throw new Error('Too many requests; try again in a moment');
        const answer = await ask({
          request,
          question: method,
          kind,
          psbt,
          scope: scoped,
          replacement,
          name: client.name || 'An app',
          account,
          signer: signerUser.signer,
          recheck: current,
        });
        if (answer.remember && (answer.choice === 'allow' || answer.choice === 'deny')) {
          const choice = answer.choice;
          remember =
            method === 'signEvent' && scoped && answer.rememberAs !== 'kind'
              ? scoped.scopes.map((scope) => ({ method, kind, scope: scope.key, decision: choice }))
              : [{ method, kind, decision: choice }];
          bunkerAnswers.current.set(
            request.origin,
            rememberAnswer(bunkerAnswers.current.get(request.origin) ?? { methods: {}, kinds: {} }, method, kind, scoped, answer, choice),
          );
        }
        if (answer.choice !== 'allow') {
          const error = new Error(REJECTED) as Error & { remember?: RememberedDecision[] };
          error.remember = remember;
          throw error;
        }
        preview = answer.preview;
      }
      return { result: await fulfill(signerUser.signer, account, method, params, preview), remember };
    }

    // Din's own app windows, with the nostr permission (DinAppFrame).
    const offApps = serveAppSignerRequests(handlePage);
    if (!bridge) return offApps;

    const offRequest = bridge.onRequest(async (request) => {
      const response: NostrBridgeResponse = { requestId: request.requestId, ok: false };
      try {
        if (request.source === 'bunker') {
          if (!isSignerMethod(request.method)) throw new Error(`Unsupported method: ${request.method}`);
          const { result, remember } = await handleBunker(request, request.method);
          Object.assign(response, { ok: true, result, remember });
        } else {
          Object.assign(response, { ok: true, result: await handlePage(request) });
        }
      } catch (error) {
        response.error = error instanceof Error ? error.message : String(error);
        if (error instanceof SignerError) response.errorName = error.errorName;
        const remember = (error as { remember?: RememberedDecision[] }).remember;
        if (remember) response.remember = remember;
      }
      bridge.respond(response);
    });

    const offCancel = bridge.onCancel((requestId) => {
      for (const item of queueRef.current) {
        if (item.request.requestId === requestId) settle(item, { choice: 'deny', remember: false });
      }
    });

    const offPage = bridge.onPageChanged((wcId) => {
      for (const key of suppressed.current) {
        if (key.startsWith(`${wcId}|`)) suppressed.current.delete(key);
      }
    });

    return () => {
      offApps();
      offRequest();
      offCancel();
      offPage();
    };
  }, [ask, settle]);

  return (
    <>
      {users.map((u) => (
        <AccountGrantsFeed key={u.pubkey} user={u} onChange={onAccountGrants} />
      ))}
      {head && <SignerPrompt key={head.id} item={head} onAnswer={(answer) => settle(head, answer)} />}
    </>
  );
}

import { lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNostr } from '@nostrify/react';
import { KeyRound } from 'lucide-react';

import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useNostrd } from '@/hooks/useNostrd';
import { getAnkhBridge, ankh, type AnkhSiteRequest } from '@/lib/ankh';
import { identitiesWithNostrAccount, setNostrAccount } from '@/lib/ankhSigner/nostrKey';
import type { AnkhDecision, AnkhQuestion, ConnectAnswer, ConnectQuestion } from '@/lib/ankhSigner/protocol';
import { blockSite, forgetIdentity, getAnkhSites, onAnkhSitesChanged } from '@/lib/ankhSigner/sites';
import { closeNotification, notify } from '@/lib/notificationCenter';
import { NostrdSigner } from '@/lib/nostrd';
import { checkReplacement, rememberReplaceable } from '@/lib/replaceableHistory';
import { originLabel } from '@/lib/signerLabels';

const AnkhPrompt = lazy(() => import('./AnkhPrompt'));

/** One question for the user. */
export type AnkhPromptItem = {
  id: number;
  request: AnkhSiteRequest;
  /**
   * Whether the user is looking at it: asked right after they pressed
   * something in the site, or brought up from its notification. Only then is
   * it a dialog.
   */
  attended: boolean;
} & (
  | { type: 'connect'; question: ConnectQuestion; resolve: (answer: ConnectAnswer) => void }
  | {
      type: 'ask';
      identity: string;
      question: AnkhQuestion;
      /** Whether the rules have the answer by now, and which. */
      settled: () => boolean | undefined;
      resolve: (decision: AnkhDecision) => void;
    }
);

/** At most this many questions per site in RATE_WINDOW_MS; more are refused unasked. */
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 30_000;

/** What a notification says is asked, never what's in it. */
function noticeOf(question: AnkhQuestion): string {
  switch (question.ask) {
    case 'sign':
      return question.deletes > 0 ? 'Delete something you published on Ankh' : 'Sign as you on Ankh';
    case 'decrypt':
      return 'Read something encrypted to you on Ankh';
    case 'derive':
      return 'Get a secret of its own from your Ankh account';
    case 'nostr-key':
      return 'See your Ankh account’s Nostr key';
    case 'nostr-sign':
      return 'Sign as you on Nostr';
    case 'nostr-encrypt':
      return 'Encrypt a message on Nostr';
    case 'nostr-decrypt':
      return 'Read an encrypted message on Nostr';
  }
}

/** Who's asking, for what a dismissed question stops: a page, or any of a site's workers. */
const askerOf = ({ origin, source, wcId }: AnkhSiteRequest): string => `${source === 'worker' ? 'worker' : wcId}|${origin}`;

/**
 * Desktop-lifetime host for `window.ankh`, the signer of the user's Ankh
 * accounts, in browser tabs, installed web apps and their service workers:
 * NostrBridgeHost, for Ankh. Main establishes who is asking, what a site may
 * do is decided in src/lib/ankhSigner/service.ts, and this asks the user.
 *
 * It asks as NostrBridgeHost does: with a dialog right after the user pressed
 * something in the page, and otherwise with a notification first; one question
 * at a time; and not again after one was dismissed, until the page goes or is
 * clicked in. A site has to have been pressed in to ask for an account at all,
 * so a worker never can.
 */
export function AnkhBridgeHost() {
  const { nostr } = useNostr();
  const { users } = useCurrentUser();
  const { status } = useNostrd();
  const latest = useRef({ nostr, users, status });
  useEffect(() => {
    latest.current = { nostr, users, status };
  }, [nostr, users, status]);

  const [queue, setQueue] = useState<AnkhPromptItem[]>([]);
  const queueRef = useRef<AnkhPromptItem[]>([]);
  const nextId = useRef(1);
  const suppressed = useRef(new Set<string>());

  const update = useCallback((next: AnkhPromptItem[]) => {
    queueRef.current = next;
    setQueue(next);
  }, []);

  /** Takes a question off the queue. False if it was answered already. */
  const take = useCallback(
    (item: AnkhPromptItem): boolean => {
      const queued = queueRef.current.find((i) => i.id === item.id);
      if (!queued) return false;
      update(queueRef.current.filter((i) => i !== queued));
      if (!queued.attended) closeNotification(`ankh:${item.id}`, 'closed');
      return true;
    },
    [update],
  );

  const refuse = useCallback(
    (item: AnkhPromptItem, dismissed = false) => {
      if (!take(item)) return;
      if (dismissed) suppressed.current.add(askerOf(item.request));
      item.resolve('refuse');
    },
    [take],
  );

  const decide = useCallback(
    (item: AnkhPromptItem & { type: 'ask' }, decision: AnkhDecision) => {
      if (!take(item)) return;
      item.resolve(decision);
    },
    [take],
  );

  useEffect(() => {
    const bridge = getAnkhBridge();
    if (!bridge) return;
    const asked = new Map<string, number[]>();

    const mayAsk = (request: AnkhSiteRequest): boolean => {
      if (suppressed.current.has(askerOf(request))) return false;
      const now = Date.now();
      const recent = (asked.get(request.origin) ?? []).filter((at) => now - at < RATE_WINDOW_MS);
      if (recent.length >= RATE_LIMIT) return false;
      asked.set(request.origin, [...recent, now]);
      return true;
    };

    const connect = (request: AnkhSiteRequest, question: ConnectQuestion): Promise<ConnectAnswer> => {
      if (!request.userActivated || !mayAsk(request)) return Promise.resolve('refuse');
      return new Promise((resolve) => {
        const answer = (given: ConnectAnswer) => {
          if (given === 'block') blockSite(request.origin);
          resolve(given);
        };
        update([...queueRef.current, { id: nextId.current++, request, attended: true, type: 'connect', question, resolve: answer }]);
      });
    };

    const ask = (request: AnkhSiteRequest, identity: string, question: AnkhQuestion, settled: () => boolean | undefined): Promise<AnkhDecision> => {
      if (!mayAsk(request)) return Promise.resolve('refuse');
      return new Promise((resolve) => {
        const attended = request.userActivated;
        const item: AnkhPromptItem = { id: nextId.current++, request, attended, type: 'ask', identity, question, settled, resolve };
        update([...queueRef.current, item]);
        if (attended) return;
        notify({
          id: `ankh:${item.id}`,
          source: { name: 'Din', icon: KeyRound },
          title: `${originLabel(request.origin)} is asking`,
          body: noticeOf(question),
          badge: KeyRound,
          actions: [{ id: 'deny', label: 'Don’t allow' }],
          onActivate: (action) => {
            if (action === 'deny') refuse(item);
            else update(queueRef.current.map((i) => (i.id === item.id ? { ...i, attended: true } : i)));
          },
          onClose: (reason) => {
            // Dismissed unanswered; bringing it up closes it too.
            const queued = queueRef.current.find((i) => i.id === item.id);
            if (reason === 'dismissed' && queued && !queued.attended) refuse(queued, true);
          },
        });
      });
    };

    const offRequest = bridge.onRequest(async (request) => {
      if (request.userActivated) {
        suppressed.current.delete(askerOf(request));
        suppressed.current.delete(`worker|${request.origin}`);
      }
      try {
        const { answerSite } = await import('@/lib/ankhSigner/service');
        const answer = await answerSite(request.origin, { method: request.method, params: JSON.parse(request.params) as unknown }, {
          accounts: ankh,
          asker: {
            connect: (question) => connect(request, question),
            ask: (identity, question, settled) => ask(request, identity, question, settled),
          },
          // One that nostrd keeps works signed out of Nostr too: the user chose it for this.
          nostrSigner: (pubkey) =>
            latest.current.users.find((u) => u.pubkey === pubkey)?.signer ??
            (latest.current.status?.accounts.includes(pubkey) ? new NostrdSigner(pubkey) : undefined),
          checkReplacement: (pubkey, event) => checkReplacement(latest.current.nostr, pubkey, event),
          remember: (event) => void rememberReplaceable(event),
        });
        bridge.respond(request.requestId, answer);
      } catch {
        bridge.respond(request.requestId, { error: { code: 'unavailable', message: 'the signer failed' } });
      }
    });
    const offCancel = bridge.onCancel((requestId) => {
      for (const item of queueRef.current) if (item.request.requestId === requestId) refuse(item);
    });
    const offPage = bridge.onPageChanged((wcId) => {
      for (const asker of suppressed.current) if (asker.startsWith(`${wcId}|`)) suppressed.current.delete(asker);
    });

    // An account that was removed, here or by nostrd's own hand, is no site's
    // any more: adding it again doesn't bring back what they were allowed, nor
    // the Nostr account it had.
    const offChanged = bridge.onChanged(() => {
      const held = new Set([...Object.values(getAnkhSites()).flatMap((site) => Object.keys(site.identities)), ...identitiesWithNostrAccount()]);
      if (held.size === 0) return;
      void ankh.state().then(
        ({ accounts, locked, problem }) => {
          if (locked || problem) return;
          for (const identity of held) {
            if (accounts.some((a) => a.identity === identity)) continue;
            forgetIdentity(identity);
            setNostrAccount({ identity, nostr: null }, null);
          }
        },
        () => {},
      );
    });

    return () => {
      offRequest();
      offCancel();
      offPage();
      offChanged();
    };
  }, [refuse, update]);

  // A question that waited may have been answered for good by the one before.
  const sites = useSyncExternalStore(onAnkhSitesChanged, getAnkhSites);
  useEffect(() => {
    for (const item of queue) {
      if (item.type !== 'ask') continue;
      const answer = item.settled();
      if (answer !== undefined) decide(item, answer ? 'once' : 'refuse');
    }
  }, [queue, sites, decide]);

  const head = queue.find((i) => i.attended);
  if (!head) return null;
  return (
    <Suspense fallback={null}>
      <AnkhPrompt
        key={head.id}
        item={head}
        onDismiss={() => refuse(head, true)}
        onConnect={(answer) => {
          if (head.type === 'connect' && take(head)) head.resolve(answer);
        }}
        onDecide={(decision) => {
          if (head.type === 'ask') decide(head, decision);
        }}
      />
    </Suspense>
  );
}

import { Phone, PhoneMissed } from 'lucide-react';
import { holdMedia } from '@/lib/mediaPause';
import { closeNotificationByKey, notify } from '@/lib/notificationCenter';
import { getPhoneDesktopBridge, type PhoneBridge, type PhoneCall } from '@/lib/phone';
import { callName, getCalls, isAssistants, isOngoing, subscribeCalls } from '@/lib/phoneCalls';
import { PHONE_WINDOW_APP_ID, type PhoneWindowParams } from '@/lib/phoneWindow';
import type { SessionContext } from '@/lib/session/context';
import { cleanPhoneError, formatAddress } from '@/shared/phone';

/**
 * Calls on the user's phones (electron/phone-calls.mts): one coming in shows
 * a notification to answer or decline it here, one missed says so, and a
 * call made or answered here opens the Phone window, with other sound paused
 * while the user talks, or listens to the Assistant's. The Assistant's question during a call it's making
 * is a notification to answer in, and how the call went is another, unless
 * the Phone window is open to show them.
 */
export default function calls(ctx: SessionContext): () => void {
  const phone = getPhoneDesktopBridge();
  if (!phone) return () => {};
  const off = follow(ctx, phone);
  return off;
}

function follow(ctx: SessionContext, phone: PhoneBridge): () => void {
  const source = { appId: 'messages', name: 'Phone', icon: Phone };
  const ringKey = (id: string) => `call:${id}`;
  const askKey = (id: string) => `call-question:${id}`;
  /** What each call was at the last look. */
  let before = new Map<string, { state: PhoneCall['state']; here: boolean; question: string | null; outcome: string | null }>();
  const declined = new Set<string>();
  let release: (() => void) | null = null;

  const open = (params: PhoneWindowParams = {}) => ctx.actions.open(PHONE_WINDOW_APP_ID, { ...params, at: Date.now() });
  const isOpen = () => ctx.windows.get().windows.some((w) => w.appId === PHONE_WINDOW_APP_ID && !w.closing && !w.minimized);
  const failed = (title: string) => (error: unknown) => {
    notify({ source, title, body: cleanPhoneError(error) });
  };

  const ringing = (call: PhoneCall) =>
    notify({
      source,
      title: callName(call),
      body: `Incoming call on ${call.phoneName}${call.name !== call.number && call.number ? ` · ${formatAddress(call.number)}` : ''}`,
      replaceKey: ringKey(call.id),
      actions: [{ id: 'answer', label: 'Answer' }, { id: 'decline', label: 'Decline' }],
      timeout: 0,
      history: false,
      onActivate: (action) => {
        if (action === 'decline') {
          declined.add(call.id);
          void phone.hangUp(call.id).catch(failed('Couldn’t decline the call'));
        } else if (action === 'answer') void phone.answer(call.id).catch(failed('Couldn’t answer the call'));
        else open();
      },
    });

  const changed = () => {
    const list = getCalls();
    const next: typeof before = new Map();
    for (const call of list) {
      const was = before.get(call.id);
      const question = call.agent?.question ?? null;
      const outcome = call.agent?.outcome ?? null;
      next.set(call.id, { state: call.state, here: call.here, question, outcome });

      if (call.state === 'incoming' && was?.state !== 'incoming') ringing(call);
      if (call.state !== 'incoming' && was?.state === 'incoming') {
        closeNotificationByKey(ringKey(call.id));
        if (call.state === 'ended' && !call.answeredAt && !declined.has(call.id)) {
          notify({
            source: { ...source, icon: PhoneMissed },
            title: `Missed call from ${callName(call)}`,
            body: `On ${call.phoneName}`,
            actions: call.number ? [{ id: 'call', label: 'Call Back' }] : [],
            onActivate: () => call.number && open({ to: call.number, phoneId: call.phoneId }),
          });
        }
      }
      if (call.here && isOngoing(call) && call.state !== 'incoming' && !(was?.here && was.state !== 'incoming')) open();

      if (question && question !== was?.question) {
        notify({
          source,
          title: `The Assistant is asking, on its call to ${callName(call)}`,
          body: question,
          replaceKey: askKey(call.id),
          timeout: 0,
          reply: {
            placeholder: 'Answer the Assistant',
            send: (text) => phone.guide(call.id, text).catch((error: unknown) => {
              throw new Error(cleanPhoneError(error));
            }),
          },
          onActivate: () => open(),
        });
      } else if (!question && was?.question) closeNotificationByKey(askKey(call.id));

      if (was && outcome && !was.outcome && !isOpen()) {
        notify({ source, title: `The Assistant’s call to ${callName(call)}`, body: outcome, onActivate: () => open() });
      }
    }
    before = next;

    // The user is talking here, or listening in: whatever is playing waits.
    const hearing = list.some((c) => c.here && isOngoing(c) && c.state !== 'incoming' && c.audio !== 'phone' && (c.listening || !isAssistants(c)));
    if (hearing) release ??= holdMedia();
    else {
      release?.();
      release = null;
    }
  };

  const off = subscribeCalls(changed);
  changed();
  return () => {
    off();
    release?.();
  };
}

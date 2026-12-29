import { useEffect, useSyncExternalStore } from 'react';
import { getPhoneDesktopBridge, type PhoneCall, type PhoneCallLine, type PhoneConversation, type PhoneContact } from '@/lib/phone';
import { assistantApi, type IntegrationInfo } from '@/lib/assistant';
import { formatAddress, phoneDigits } from '@/shared/phone';

/**
 * Phone calls on the desktop (electron/phone-calls.mts): the Phone window,
 * their notifications (src/lib/session/services/calls.ts) and `din phone
 * call` see the same list, which main pushes as it changes.
 */

let calls: PhoneCall[] = [];
let started = false;
const listeners = new Set<() => void>();

function set(next: PhoneCall[]): void {
  calls = next;
  for (const listener of [...listeners]) listener();
}

/** Follow the calls; each listener is called with every change. */
export function subscribeCalls(listener: () => void): () => void {
  listeners.add(listener);
  const phone = getPhoneDesktopBridge();
  if (!started && phone) {
    started = true;
    let pushed = false;
    phone.onCalls((next) => {
      pushed = true;
      set(next);
    });
    void phone.calls().then((next) => {
      if (!pushed) set(next);
    }, () => {});
  }
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Why the Assistant's calls can't go through GPT-Live, or null when they can:
 * OpenAI is connected with an API key (electron/phone-live.mts finds it the
 * same way).
 */
export async function whyNotRealtime(): Promise<string | null> {
  return realtimeProblem(await assistantApi.integrations().catch(() => undefined));
}

/** The same, from OpenCode's providers; undefined when they couldn't be read. */
export function realtimeProblem(integrations: readonly IntegrationInfo[] | undefined): string | null {
  if (!integrations) return 'Din couldn’t check whether OpenAI is connected';
  return hasOpenAIKey(integrations) ? null : 'OpenAI isn’t connected with an API key';
}

/** Said before a call that was to be in real time and won't be. */
export const notRealtime = (problem: string): string => `Made on this computer, not in real time: ${problem}.`;

/** Among OpenCode's providers, OpenAI connected with an API key, as real-time calls need. */
export function hasOpenAIKey(integrations: readonly IntegrationInfo[]): boolean {
  return integrations.some((i) => i.id === 'openai' && i.connections.some((c) => c.type === 'credential' && c.method === 'key'));
}

/** What the Phone window's Voice menu says for a call in real time. */
export const REALTIME_VOICE = 'realtime';

export function getCalls(): PhoneCall[] {
  return calls;
}

export function usePhoneCalls(): PhoneCall[] {
  return useSyncExternalStore(subscribeCalls, getCalls);
}

export const isOngoing = (call: PhoneCall): boolean => call.state !== 'ended';

/** Whether the Assistant is the one talking on it. */
export const isAssistants = (call: PhoneCall): boolean => !!call.agent && !call.agent.takenOver;

/** Who a call is with, as people write it. */
export const callName = (call: PhoneCall): string => formatAddress(call.name);

export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Where a call stands, in a few words. */
export function describeCall(call: PhoneCall, now = Date.now()): string {
  switch (call.state) {
    case 'dialing': return 'Calling…';
    case 'ringing': return 'Ringing…';
    case 'incoming': return 'Incoming call';
    case 'held': return 'On hold';
    case 'active': return duration(now - (call.answeredAt ?? now));
    case 'ended':
      if (call.answeredAt && call.endedAt) return `Call ended · ${duration(call.endedAt - call.answeredAt)}`;
      return call.outgoing ? 'No answer' : 'Missed call';
  }
}

/** Who says a line of an Assistant's call, for showing it. */
export function speaker(line: PhoneCallLine, call: PhoneCall): string {
  if (line.who === 'them') return callName(call);
  if (line.who === 'assistant') return 'Assistant';
  return line.who === 'user' ? 'You, privately' : '';
}

/** An Assistant's call as text. */
export function callTranscript(call: PhoneCall): string {
  return (call.agent?.lines ?? []).map((l) => (l.who === 'note' ? `(${l.text})` : `${speaker(l, call)}: ${l.text}`)).join('\n');
}

/** Whether something typed can be dialed as it is. */
export function isNumber(text: string): boolean {
  return /^[+*#\d][\d\s().\-/*#]*$|^\(\d/.test(text.trim()) && /\d/.test(text);
}

/** Someone to call, at one of their numbers. */
export interface CallablePerson {
  name: string;
  number: string;
}

/** Who was called or called lately, then who texted, newest first, each number once. */
export function recentPeople(calls: readonly PhoneCall[], conversations: readonly PhoneConversation[] = []): CallablePerson[] {
  const seen = new Set<string>();
  return [
    ...calls.filter((c) => c.number).map((c) => ({ name: c.name, number: c.number })),
    ...conversations.flatMap((c) => (c.addresses.length === 1 ? [{ name: c.name, number: c.addresses[0] }] : [])),
  ].filter((p) => {
    // An email address, or a business's short code, isn't anyone to call.
    const key = phoneDigits(p.number);
    if (!isNumber(p.number) || key.length < 7 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The people a phone knows with a name or number like this, best first: contacts, then conversations. */
export function matchPeople(query: string, contacts: readonly PhoneContact[], conversations: readonly PhoneConversation[] = []): CallablePerson[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const digits = q.replace(/\D/g, '');
  const people = [
    ...contacts.flatMap((c) => c.numbers.map((number) => ({ name: c.name, number }))),
    ...conversations.flatMap((c) => (c.addresses.length === 1 ? [{ name: c.name, number: c.addresses[0] }] : [])),
  ];
  const seen = new Set<string>();
  const rank = (name: string) => {
    const n = name.toLowerCase();
    return n === q ? 0 : n.startsWith(q) ? 1 : n.split(/\s+/).some((w) => w.startsWith(q)) ? 2 : n.includes(q) ? 3 : 4;
  };
  return people
    .filter((p) => {
      if (rank(p.name) === 4 && !(digits.length >= 3 && isNumber(q) && p.number.replace(/\D/g, '').includes(digits))) return false;
      const key = phoneDigits(p.number);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => rank(a.name) - rank(b.name));
}

/** Re-render each second while `on`, for a call's clock. */
export function useSeconds(on: boolean, tick: () => void): void {
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [on, tick]);
}

import type { PhoneConversation } from '@/lib/phone';
import { namedFirst, personKey, shortName, type Person } from '@/shared/people';
import { formatAddress } from '@/shared/phone';
import { describeReaction } from '@/shared/phoneReactions';

/** "3:41 PM" today, "Yesterday", a weekday this week, then a date. */
export function listTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(now) - day(d)) / 86_400_000);
  if (days <= 0) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 1) return 'Yesterday';
  if (days < 7) return d.toLocaleDateString([], { weekday: 'long' });
  return d.toLocaleDateString([], { month: 'numeric', day: 'numeric', year: '2-digit' });
}

/** The heading over a run of messages: "Today 3:41 PM", "Tuesday 9:02 AM", "Mar 4, 2026 at 9:02 AM". */
export function separatorTime(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ms).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (days < 7) return `${d.toLocaleDateString([], { weekday: 'long' })} ${time}`;
  return `${d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })} at ${time}`;
}

/** A name as written, or a number formatted. */
export function displayName(name: string): string {
  return name.split(', ').map(formatAddress).join(', ');
}

/** A group's title: first names, contacts before numbers, and how many more past three. */
export function groupTitle(people: Person[]): string {
  const names = namedFirst(people).map((p) => shortName(p.name));
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} & ${names.length - 3} more`;
}

/**
 * The people in a conversation, with names: the list's name is theirs
 * joined in the same order as its addresses (electron/phone.mts), when it
 * splits into as many.
 */
export function peopleOf(c: PhoneConversation): Person[] {
  const names = c.name.split(', ');
  return c.addresses.map((address, i) => ({ address, name: names.length === c.addresses.length ? names[i] : address }));
}

export function conversationKey(c: { phoneId: string; threadId: string }): string {
  return `${c.phoneId}\u0000${c.threadId}`;
}

export function preview(c: PhoneConversation): string {
  const m = c.last;
  const text =
    describeReaction(m.body) ??
    (m.body.replace(/\s+/g, ' ').trim() ||
      (m.images.length ? (m.images.length === 1 ? 'Picture' : `${m.images.length} pictures`) : m.unfetched ? 'Picture message' : ''));
  if (m.outgoing) return `You: ${text}`;
  // In a group, whose it is.
  if (c.addresses.length > 1 && m.sender) {
    const person = peopleOf(c).find((p) => personKey(p.address) === personKey(m.sender ?? ''));
    return `${shortName(person?.name ?? m.sender)}: ${text}`;
  }
  return text;
}

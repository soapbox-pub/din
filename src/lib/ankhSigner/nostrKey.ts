/**
 * Which Nostr key an Ankh account has for sites (Ankh's spec 14 §6.3): what
 * window.ankh's `nostr-` methods answer as. It's the one that comes with the
 * account's secret, unless the user chose one of their Nostr accounts here.
 *
 * Only which one is kept, on this computer. Nothing is published, and no key
 * moves: the Nostr account's own signer does the work.
 */
import type { AnkhAccount } from '@/lib/ankh';

import { forgetNostrRules } from './sites';

const KEY = 'din:ankh-nostr';
const listeners = new Set<() => void>();

function read(): Record<string, string> {
  try {
    const all: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (typeof all !== 'object' || all === null || Array.isArray(all)) return {};
    return Object.fromEntries(Object.entries(all).filter(([, pubkey]) => typeof pubkey === 'string' && /^[0-9a-f]{64}$/.test(pubkey)));
  } catch {
    return {};
  }
}

export function onNostrAccountChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The Nostr account chosen for an Ankh account, or null if it's the Ankh account's own key. */
export function getNostrAccount(identity: string): string | null {
  const all = read();
  return Object.hasOwn(all, identity) ? all[identity] : null;
}

/** The Ankh accounts that a Nostr account was chosen for. */
export const identitiesWithNostrAccount = (): string[] => Object.keys(read());

/** The pubkey that an Ankh account has for sites, or null if it has none. */
export const nostrPubkeyOf = ({ identity, nostr }: Pick<AnkhAccount, 'identity' | 'nostr'>): string | null => getNostrAccount(identity) ?? nostr;

/**
 * Chooses one of the user's Nostr accounts for an Ankh account, or with null
 * its own key. What sites were allowed was for the key before, so they have
 * to ask again.
 */
export function setNostrAccount({ identity, nostr }: Pick<AnkhAccount, 'identity' | 'nostr'>, pubkey: string | null): void {
  const chosen = pubkey === nostr ? null : pubkey;
  if (chosen === getNostrAccount(identity)) return;
  const all = read();
  if (chosen === null) delete all[identity];
  else all[identity] = chosen;
  // First, so that no site is ever allowed anything with a key it wasn't allowed it for.
  forgetNostrRules(identity);
  localStorage.setItem(KEY, JSON.stringify(all));
  for (const listener of listeners) listener();
}

/**
 * What no remembered answer covers when a site uses an Ankh account's Nostr
 * key: events that write or delete a wallet, and messages that hold the secret
 * of one. They're asked about every time. Ditto Extension has the same guards
 * (its `sensitiveEvents.ts` and `decryptGuard.ts`).
 */
import type { NostrTemplate } from './protocol';

/** `ecash`: a Cashu wallet. `wallet`: a Monero wallet's backup. `unknown`: a deletion that may be of either. */
export type SignGuard = 'ecash' | 'wallet' | 'unknown';

/** Asks relays to delete everything by the key (NIP-62). */
export const VANISH_KIND = 62;
const DELETION_KIND = 5;
const APP_DATA_KIND = 30078;
/** NIP-60's wallet, unspent tokens and spending history. */
const CASHU_KINDS: ReadonlySet<number> = new Set([17375, 7375, 7376]);

function walletOf(kind: number, d: string): SignGuard | undefined {
  if (CASHU_KINDS.has(kind)) return 'ecash';
  return kind === APP_DATA_KIND && d.endsWith('/monero-wallet') ? 'wallet' : undefined;
}

export function signGuard({ kind, tags }: NostrTemplate): SignGuard | undefined {
  const values = (name: string) => tags.flatMap(([n, value]) => (n === name && value ? [value] : []));
  if (kind !== DELETION_KIND) return ['', ...values('d')].map((d) => walletOf(kind, d)).find(Boolean);

  const kinds = values('k');
  const named = [
    ...values('a').map((address) => {
      const [k, , ...d] = address.split(':');
      return walletOf(Number(k), d.join(':'));
    }),
    ...kinds.map((k) => walletOf(Number(k), '')),
  ].find(Boolean);
  if (named) return named;
  // What an id is of isn't looked up, so it may be a wallet, unless the deletion says what it is.
  const ordinary = kinds.length > 0 && kinds.every((k) => /^\d{1,5}$/.test(k) && Number(k) !== APP_DATA_KIND);
  return values('e').length > 0 && !ordinary ? 'unknown' : undefined;
}

export type DecryptGuard = 'secret';

/** A wallet's backup or keys, a wallet connection (NIP-47), or an nsec, wherever it is in the text. */
const SECRETS = [
  /"seed"\s*:\s*"/,
  /"cachePassword"\s*:/,
  /\[\s*"privkey"\s*,/,
  /"proofs"\s*:/,
  /nostr\+walletconnect:/i,
  /nsec1[02-9ac-hj-np-z]{58}/i,
  /ankh-(?:secret|key):/,
];

/** Whether it's nothing but a seed phrase: as many words as one of BIP-39's or Monero's has, and as long. */
function isSeedPhrase(text: string): boolean {
  const words = text.trim().toLowerCase().split(/\s+/);
  const [count, pattern] = [words.length, words.length === 25 ? /^[a-z]{3,12}$/ : /^[a-z]{3,8}$/];
  return [12, 15, 18, 21, 24, 25].includes(count) && words.every((w) => pattern.test(w));
}

/** Looks at the text rather than what it parses as: a garbled start may not parse, and the rest still tells. */
export function decryptGuard(plaintext: string): DecryptGuard | undefined {
  if (SECRETS.some((secret) => secret.test(plaintext)) || isSeedPhrase(plaintext)) return 'secret';
  const strings = [...plaintext.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, inner]) => inner);
  return strings.some(isSeedPhrase) ? 'secret' : undefined;
}

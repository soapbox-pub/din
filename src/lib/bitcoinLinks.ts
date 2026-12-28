/**
 * `bitcoin:` links, which the Web Browser shows as a page of its own
 * (src/components/desktop/apps/BitcoinPage.tsx): an address, as a payment
 * link has it (BIP-21, `bitcoin:bc1…?amount=0.001&label=…`) or as Nostr names
 * one (NIP-73, `bitcoin:address:bc1…`), or a transaction (NIP-73,
 * `bitcoin:tx:<txid>`).
 *
 * Small, since the address bar reads these too: nothing here loads the
 * library Wallet builds transactions with (src/shared/bitcoin.ts), and an app
 * that's handed a link checks it for itself.
 */

import { sha256 } from '@noble/hashes/sha2.js';
import { bech32, bech32m, createBase58check } from '@scure/base';
import { parseBtc } from '@/shared/bitcoinAmounts';
import { isTxid } from '@/shared/bitcoinTx';

const MAX_URI = 8192;
const MAX_TEXT = 500;

const base58check = createBase58check(sha256);

/** What a `bitcoin:` link is about. */
export type BitcoinLink =
  | { type: 'tx'; txid: string }
  | {
      type: 'address';
      address: string;
      /** What it asks for, in sats. */
      amount: number | null;
      /** Who it says it pays, and what for: the link's own words. */
      label: string | null;
      message: string | null;
      /** Whether it says it can't be paid without something Din doesn't know (BIP-21's `req-…`). */
      unsupported: boolean;
      /** The link as a wallet takes it. */
      payUri: string;
    };

/** Whether text is a `bitcoin:` link, whatever it goes on to say; not `bitcoin: price`, or a host and port. */
export function isBitcoinUri(text: string): boolean {
  const link = text.trim();
  return link.length <= MAX_URI && /^bitcoin:(?!\d{1,5}(?:\/|$))\S+$/i.test(link);
}

/** A mainnet address as it's written (a bc1 one in small letters), its checksum checked, or null. */
export function normalizeBitcoinAddress(text: string): string | null {
  try {
    if (/^bc1[a-z0-9]{8,87}$/i.test(text)) {
      const lower = text.toLowerCase();
      // Mixed case isn't allowed, only all of one.
      if (text !== lower && text !== text.toUpperCase()) return null;
      const segwit = lower.startsWith('bc1q');
      const { words } = (segwit ? bech32 : bech32m).decode(lower as `${string}1${string}`);
      const { length } = bech32.fromWords(words.slice(1));
      return (segwit ? length === 20 || length === 32 : words[0] === 1 && length === 32) ? lower : null;
    }
    if (/^[13][1-9A-HJ-NP-Za-km-z]{25,34}$/.test(text)) {
      const bytes = base58check.decode(text);
      return bytes.length === 21 && (bytes[0] === 0 || bytes[0] === 5) ? text : null;
    }
  } catch {
    // A letter wrong or missing.
  }
  return null;
}

/** What a `bitcoin:` link names, or null when it names nothing Din can read. */
export function parseBitcoinUri(uri: string): BitcoinLink | null {
  if (!isBitcoinUri(uri)) return null;
  const body = uri.trim().slice('bitcoin:'.length);
  if (/^tx:/i.test(body)) {
    const txid = body.slice(3).toLowerCase();
    return isTxid(txid) ? { type: 'tx', txid } : null;
  }
  const rest = body.replace(/^address:/i, '');
  const q = rest.indexOf('?');
  const address = normalizeBitcoinAddress(q === -1 ? rest : rest.slice(0, q));
  if (!address) return null;
  const query = q === -1 ? '' : rest.slice(q + 1);
  const params = new URLSearchParams(query);
  const amount = parseBtc(params.get('amount') ?? '');
  const text = (name: string) => params.get(name)?.trim().slice(0, MAX_TEXT) || null;
  return {
    type: 'address',
    address,
    amount: amount && Number.isSafeInteger(amount) ? amount : null,
    label: text('label'),
    message: text('message'),
    unsupported: [...params.keys()].some((key) => /^req-/i.test(key)),
    payUri: `bitcoin:${address}${query ? `?${query}` : ''}`,
  };
}

/** What a tab showing a `bitcoin:` link is called. */
export function bitcoinPageTitle(uri: string): string {
  const link = parseBitcoinUri(uri);
  if (!link) return 'Bitcoin link';
  if (link.type === 'tx') return 'Bitcoin transaction';
  return link.amount ? 'Bitcoin payment' : 'Bitcoin address';
}

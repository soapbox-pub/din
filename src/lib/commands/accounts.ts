import type { NostrSigner } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';

import { parseBlossomServerList } from '@/lib/appBlossom';
import { readProfileCache } from '@/lib/profileCache';
import { normalizeRelayUrl } from '@/lib/relayLists';
import { CommandError, type CommandContext, type Param } from './types';
import { pick } from './util';

/**
 * The accounts signed in to Din, for commands that act as one of them
 * (`--as`): the signed-in one unless another is named.
 */

export interface SignedInAccount {
  pubkey: string;
  signer: NostrSigner;
}

/** An account as a command shows it. */
export interface AccountSummary {
  pubkey: string;
  npub: string;
  name: string | null;
  nip05: string | null;
  current: boolean;
}

/** The account a command acts as, with the relays and Blossom servers to use for it. */
export interface ActingAccount extends SignedInAccount {
  current: boolean;
  /** Its NIP-65 relays (the signed-in account's from settings, another's from its kind 10002). */
  relays: { url: string; read: boolean; write: boolean }[];
  /** Its BUD-03 Blossom servers; empty for another account without a kind 10002 list. */
  servers: string[];
}

export const AS_PARAM: Param = {
  name: 'as',
  type: 'string',
  optional: true,
  help: 'Which of the accounts signed in to Din to act as: its npub, name or NIP-05 (din nostr accounts lists them; default: the signed-in one)',
};

/** Every account signed in to Din, the signed-in one first. */
export function signedInAccounts(ctx: CommandContext): SignedInAccount[] {
  if (ctx.accounts?.length) return [...ctx.accounts];
  return ctx.pubkey && ctx.signer ? [{ pubkey: ctx.pubkey, signer: ctx.signer }] : [];
}

export function accountSummary(ctx: CommandContext, pubkey: string): AccountSummary {
  const metadata = readProfileCache(pubkey)?.metadata;
  return {
    pubkey,
    npub: nip19.npubEncode(pubkey),
    name: metadata?.display_name || metadata?.name || null,
    nip05: metadata?.nip05 || null,
    current: pubkey === ctx.pubkey,
  };
}

/** The pubkey an npub, nprofile or hex key names, or undefined if it's none of those. */
function pubkeyOf(raw: string): string | undefined {
  const value = raw.trim().replace(/^nostr:/, '');
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith('npub1') || value.startsWith('nprofile1')) {
    try {
      const decoded = nip19.decode(value);
      if (decoded.type === 'npub') return decoded.data;
      if (decoded.type === 'nprofile') return decoded.data.pubkey;
    } catch {
      // Read as a name below.
    }
  }
  return undefined;
}

/** The signed-in account `raw` names (its npub, hex key, name or NIP-05), or the signed-in one. */
export function chooseAccount(ctx: CommandContext, raw: string | undefined): SignedInAccount {
  const accounts = signedInAccounts(ctx);
  if (!accounts.length) throw new CommandError('No one is signed in');
  if (!raw) return accounts[0];
  const pubkey = pubkeyOf(raw);
  if (pubkey) {
    const account = accounts.find((a) => a.pubkey === pubkey);
    if (!account) throw new CommandError(`${raw} isn’t signed in to Din: din nostr accounts lists the accounts that are`);
    return account;
  }
  const query = raw.trim().replace(/^@/, '');
  try {
    return pick(accounts, query, (a) => {
      const summary = accountSummary(ctx, a.pubkey);
      return [summary.npub, summary.name, summary.nip05, summary.nip05?.replace(/^_@/, '')];
    }, 'signed-in account');
  } catch (error) {
    if (error instanceof CommandError) throw new CommandError(`${error.message}: din nostr accounts lists the accounts signed in to Din`);
    throw error;
  }
}

/**
 * The account a command acts as, and where it publishes: the signed-in one
 * with its settings' relays and servers, or another signed-in account with
 * the lists it publishes (kinds 10002 and 10063), looked for on the
 * signed-in account's relays.
 */
export async function actingAccount(ctx: CommandContext, raw: string | undefined): Promise<ActingAccount> {
  const account = chooseAccount(ctx, raw);
  if (account.pubkey === ctx.pubkey) {
    return {
      ...account,
      current: true,
      relays: ctx.config.relayMetadata.relays.map((r) => ({ ...r })),
      servers: [...ctx.config.blossomServerMetadata.servers],
    };
  }
  const lookIn = [...new Set(ctx.config.relayMetadata.relays.map((r) => normalizeRelayUrl(r.url)))];
  const filters = [
    { kinds: [10002], authors: [account.pubkey], limit: 1 },
    { kinds: [10063], authors: [account.pubkey], limit: 1 },
  ];
  ctx.progress?.({ text: 'Reading the account’s relays and Blossom servers' });
  const events = await (ctx.queryRelays ? ctx.queryRelays(lookIn, filters) : ctx.query(filters)).catch(() => []);
  const newest = (kind: number) => events
    .filter((e) => e.kind === kind && e.pubkey === account.pubkey)
    .sort((a, b) => b.created_at - a.created_at)[0];
  const relayList = newest(10002);
  const relays = relayList?.tags
    .filter(([name, url]) => name === 'r' && url)
    .map(([, url, marker]) => ({ url, read: !marker || marker === 'read', write: !marker || marker === 'write' })) ?? [];
  const blossomList = newest(10063);
  return {
    ...account,
    current: false,
    // An account with no relay list of its own publishes where the signed-in one does.
    relays: relays.length ? relays : ctx.config.relayMetadata.relays.map((r) => ({ ...r })),
    servers: blossomList ? parseBlossomServerList(blossomList) : [],
  };
}

/**
 * What passes between a page (electron/ankh-preload.cjs), what decides on its
 * request (service.ts) and the prompt (AnkhPrompt), for `window.ankh` (Ankh's
 * spec 14 §5.2).
 */
import type { AnkhRecord } from '@ankh-protocol/ankh/record';
import type { SignerFailure } from '@ankh-protocol/ankh/signer';

import type { ReplacementJudgement } from '@/lib/replaceableGuard';
import type { ScopeReading } from '@/lib/signerScopes';

import type { DecryptGuard, SignGuard } from './guards';
import type { Rule } from './sites';

/** The optional methods that Din has (spec 14 §3.8 to §3.10), for accounts whose secret is here. */
export const NOSTR_METHODS = [
  'nostr-key',
  'nostr-sign',
  'nostr-nip44-encrypt',
  'nostr-nip44-decrypt',
  'nostr-nip04-encrypt',
  'nostr-nip04-decrypt',
] as const;

export type AnkhAnswer = { result: unknown } | { error: SignerFailure };

export interface NostrTemplate {
  kind: number;
  created_at: number;
  tags: string[][];
  content: string;
}

/** What the prompt has to know of a kind, from the definition that came with the request. */
export interface KindFacts {
  kind: string;
  /** What its maker calls it. */
  name: string;
  /** Its records can delete others. */
  deletes: boolean;
  /** Its records have fields that the site can't read, but can replace. */
  encrypts: boolean;
}

/** One thing that a site asks the user for. `always` is what an answer for good would cover; without it, there's none. */
export type AnkhQuestion =
  | { ask: 'sign'; kind: KindFacts; record: AnkhRecord; deletes: number; always: Rule[] }
  | { ask: 'decrypt'; kinds: KindFacts[]; always: Rule[] }
  | { ask: 'derive'; info: string; always: Rule[] }
  | { ask: 'nostr-key'; pubkey: string; always: Rule[] }
  | {
      ask: 'nostr-sign';
      pubkey: string;
      event: NostrTemplate;
      guard?: SignGuard;
      /** What its tags reach, for a kind where they decide it. */
      scope?: Extract<ScopeReading, { type: 'scoped' }>;
      /** How much it would wipe out of what it replaces. */
      replacement?: ReplacementJudgement;
      always?: Rule[];
    }
  | { ask: 'nostr-encrypt' | 'nostr-decrypt'; nip: 44 | 4; pubkey: string; peer: string; text: string; guard?: DecryptGuard; always?: Rule[] };

/** A permission that a site asks for in `connect`, as the user sees it. */
export interface AskedPermission {
  rule: Rule;
  kind?: KindFacts;
}

export interface ConnectQuestion {
  permissions: AskedPermission[];
  /** What the site says it's called, which may be anything. */
  claimed?: string;
  /** The identities that the site has already. */
  held: string[];
}

export type ConnectAnswer = { identity: string; allowed: Rule[] } | 'refuse' | 'block';

/** What the user says: this once, from now on, or no. */
export type AnkhDecision = 'once' | 'always' | 'refuse' | 'refuse-always';

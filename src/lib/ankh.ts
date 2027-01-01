/**
 * Typed access to the Ankh accounts (`window.dinos.ankh`, see
 * electron/preload.cjs + electron/ankh.mts): accounts of the Ankh protocol
 * (https://github.com/ankh-protocol/ankh), beside Nostr's. Neither knows of
 * the other, and either may be there alone.
 *
 * nostrd keeps them where it runs, and Din's main process elsewhere. Their
 * keys never come here: what's signed or decrypted is asked for, and only a
 * new account's secret passes through, for the user to save.
 *
 * In a plain browser the bridge is absent, and there are no Ankh accounts.
 */

import type { AnkhRecord } from '@ankh-protocol/ankh/record';
import type { Definition } from '@ankh-protocol/ankh/kinds';
import type { NostrEvent } from '@nostrify/nostrify';

/** An account, as what keeps it tells of it. Nothing in it is secret. */
export interface AnkhAccount {
  /** Its DID. */
  identity: string;
  /** Whether its whole secret is here, or only a signing key. */
  whole: boolean;
  /** The record of this computer's signing key. */
  key_record: AnkhRecord;
  /** The key was revoked or ended from elsewhere: signing in again makes another. */
  ended: boolean;
  /** The pubkey of its Nostr key, if its secret is here. */
  nostr: string | null;
  active: boolean;
}

export interface AnkhState {
  /** nostrd, or Din's main process. */
  where: 'nostrd' | 'local';
  locked: boolean;
  /** The account signed in. */
  active: string | null;
  accounts: AnkhAccount[];
  /** Why none can be added here, if so. */
  problem: 'no-keyring' | 'signer-down' | null;
  /** Whether removing one takes the computer's password. */
  password: boolean;
}

export interface AnkhProfile {
  name?: string;
  about?: string;
  picture?: { url: string; type: string; cid: string; size: number };
}

/** What a profile's name and bio may be at most (Ankh's kinds/profile.md). */
export const MAX_ANKH_NAME = 64;
export const MAX_ANKH_BIO = 10_000;

type Reply = { result: unknown } | { error: { code: string; message: string } };

/** What a site asks of `window.ankh`, as main established it. */
export interface AnkhSiteRequest {
  requestId: number;
  /** The calling frame's origin, or that of the worker's scope. */
  origin: string;
  source: 'tab' | 'app' | 'worker';
  wcId: number | null;
  /** Whether the user pressed something in the page a moment ago. */
  userActivated: boolean;
  method: string;
  /** JSON, as the page gave it. */
  params: string;
}

export interface AnkhBridge {
  call(op: string, args: unknown[]): Promise<Reply>;
  onChanged(callback: () => void): () => void;
  onRequest(callback: (request: AnkhSiteRequest) => void): () => void;
  onCancel(callback: (requestId: number) => void): () => void;
  onPageChanged(callback: (wcId: number) => void): () => void;
  respond(requestId: number, answer: { result: unknown } | { error: { code: string; message?: string; key?: string } }): void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    ankh?: AnkhBridge;
  }
}

/** A failure, with a code of Ankh's (spec 07 §1.6, 14 §2.2) or of electron/ankh.mts's. */
export class AnkhCallError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'AnkhCallError';
  }
}

export function getAnkhBridge(): AnkhBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.ankh;
}

async function call<T>(op: string, ...args: unknown[]): Promise<T> {
  const bridge = getAnkhBridge();
  if (!bridge) throw new AnkhCallError('unsupported', 'Ankh accounts need the Din desktop shell.');
  const reply = await bridge.call(op, args);
  if ('error' in reply) throw new AnkhCallError(reply.error.code, reply.error.message);
  return reply.result as T;
}

type EventTemplate = Pick<NostrEvent, 'kind' | 'content' | 'tags' | 'created_at'>;

export const ankh = {
  state: () => call<AnkhState>('state'),
  /** A new account's secret. Nothing keeps it until `add`. */
  newSecret: () => call<string>('new-secret'),
  /**
   * Signs in to an account by its `ankh-secret:` or an `ankh-key:`, or to the
   * one that's here already. Relays are
   * told of its new key after that, without waiting; a `fresh` one, made just
   * now, waits for `publish`.
   */
  add: (credential: string, fresh = false) => call<AnkhAccount>('add', credential, fresh),
  /** Tells relays of a new account. May be tried again. */
  publish: (identity: string) => call<AnkhAccount>('publish', identity),
  /** Switches to an account, or with null signs out. Every account stays here. */
  setActive: (identity: string | null) => call<true>('set-active', identity),
  /** Deletes an account's key from this computer. nostrd asks for its password, if it has one. */
  remove: (identity: string, password = '') => call<true>('remove', identity, password),
  /** Makes an account's Nostr key a Nostr account of nostrd's too. Gives its pubkey. */
  importNostrKey: (identity: string) => call<string>('use-nostr', identity),
  profile: (identity: string) => call<AnkhProfile | null>('profile', identity),
  /** Changes what's given of an account's profile, and leaves the rest. Gives what it is then. */
  setProfile: (identity: string, profile: { name?: string; about?: string }) => call<AnkhProfile>('set-profile', identity, profile),
  /** The account, its key renewed if it had ended for want of use. */
  ready: (identity: string) => call<AnkhAccount>('ready', identity),

  // These ask nobody: whoever calls them has asked the user.
  sign: (identity: string, template: object, definition: Definition) => call<AnkhRecord>('sign', identity, template, definition),
  decrypt: (identity: string, record: unknown, definitions: unknown) =>
    call<{ fields: Record<string, unknown>; kinds: string[] }>('decrypt', identity, record, definitions),
  derive: (identity: string, namespace: string, info: string) => call<string>('derive', identity, namespace, info),
  signEvent: (identity: string, { kind, content, tags, created_at }: EventTemplate) =>
    call<NostrEvent>('sign-event', { kind, content, tags, created_at }, identity),
  encrypt: (identity: string, nip: 44 | 4, peer: string, plaintext: string) =>
    call<string>(nip === 44 ? 'nip44-encrypt' : 'nip04-encrypt', peer, plaintext, identity),
  decryptText: (identity: string, nip: 44 | 4, peer: string, ciphertext: string) =>
    call<string>(nip === 44 ? 'nip44-decrypt' : 'nip04-decrypt', peer, ciphertext, identity),
};

const profileKey = (identity: string) => `din:ankh-profile:${identity}`;

/** What was last known of an account, so that it has its name from the start, and without a network. */
export function rememberedAnkhProfile(identity: string): AnkhProfile | undefined {
  try {
    return (JSON.parse(localStorage.getItem(profileKey(identity)) ?? 'null') as AnkhProfile | null) ?? undefined;
  } catch {
    return undefined;
  }
}

export function rememberAnkhProfile(identity: string, profile: AnkhProfile): void {
  try {
    localStorage.setItem(profileKey(identity), JSON.stringify(profile));
  } catch {
    // Only remembered to save a moment.
  }
}

/** Whether something typed or pasted is an Ankh account's secret, or a signing key of one, by how it starts. */
export const isAnkhCredential = (text: string): boolean => /^ankh-(secret|key):/.test(text.replace(/\s+/g, ''));

/** A DID, short enough to show: its ends are what tell it apart. */
export const shortIdentity = (identity: string): string => `${identity.slice(8, 15)}…${identity.slice(-4)}`;

/** An account's page, where people see it. */
export const ankhProfileUrl = (identity: string): string => `https://ditto.pub/${identity}`;

/** Why something on Ankh didn't work, in words for whoever tried. */
export function describeAnkhError(error: unknown): string {
  const { code, message } = error instanceof AnkhCallError ? error : { code: '', message: error instanceof Error ? error.message : String(error) };
  switch (code) {
    case 'no-keyring':
      return 'This computer has no keyring to keep the key safe in, so Din won’t store it. Install one (GNOME Keyring or KWallet), or nostrd, and try again.';
    case 'signer-down':
      return 'The signer that keeps your keys isn’t running. Try again in a moment.';
    case 'locked':
      return 'The signer that keeps your keys is locked. Unlock it and try again.';
    case 'wrong-password':
      return 'That password is not right.';
    case 'bad-secret':
      return 'That isn’t an Ankh secret key. Check it for missing characters.';
    case 'bad-key':
      return 'That isn’t a whole ankh-key:. Copy it again, from start to end.';
    case 'key-unknown':
      return 'No relay knows this key. Check that the app that made it has published it.';
    case 'key-over':
    case 'key-revoked':
    case 'key-expired':
      return 'This key was revoked or has run out. Sign in again with the account’s secret or a new key.';
    case 'failed':
    case 'unavailable':
      return 'The relay isn’t answering. Check your connection and try again.';
    case 'rate-limited':
      return 'The relay asks you to slow down. Try again in a while.';
    case 'challenge-required':
      return 'The relay asks for more work than this computer should do.';
    case 'blocked':
    case 'restricted':
    case 'refused':
      return 'The relay refused that.';
    case 'future':
      return 'This computer’s clock is wrong. Set it and try again.';
    default:
      return message;
  }
}

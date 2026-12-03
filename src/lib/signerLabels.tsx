import { getKindLabel } from '@/lib/kindLabels';
import type { RequestedPermission, SignerMethod } from '@/lib/signerPermissions';
import { scopeLabel, wholeKindLabel } from '@/lib/signerScopes';
import { middleEllipsis } from '@/lib/utils';

/** What the user is being asked about: a method, or connecting at all. */
export type SignerQuestion = SignerMethod | 'connect';

export function questionTitle(question: SignerQuestion, kind?: number): string {
  switch (question) {
    case 'signEvent':
      return kind !== undefined ? `Sign: ${getKindLabel(kind)}` : 'Sign an event';
    case 'nip04.encrypt':
      return 'Encrypt a message (NIP-04)';
    case 'nip04.decrypt':
      return 'Decrypt a message (NIP-04)';
    case 'nip44.encrypt':
      return 'Encrypt a message (NIP-44)';
    case 'nip44.decrypt':
      return 'Decrypt a message (NIP-44)';
    case 'signPsbt':
      return 'Send bitcoin';
    case 'getPublicKey':
    case 'getRelays':
      return 'See who you are';
    case 'connect':
      return 'Use your account';
  }
}

/**
 * A short label for a remembered rule ("Short text note", "Decrypt
 * (NIP-44)", "API requests to api.example.com"). A kind whose reach its tags
 * decide says what allowing all of it means ("API requests to any website").
 */
export function ruleLabel(method: SignerMethod, kind?: number, scope?: string): string {
  if (scope) return scopeLabel(scope) ?? scope;
  if (method === 'signEvent') return kind !== undefined ? (wholeKindLabel(kind) ?? getKindLabel(kind)) : 'Any event';
  return questionTitle(method).replace(' a message', '');
}

/** A permission a site asks for when it connects, as a switch's label in the connect prompt. */
export function permissionLabel(permission: RequestedPermission): string {
  switch (permission.method) {
    case 'signEvent':
      return ruleLabel('signEvent', permission.kind, permission.scope);
    case 'nip44.encrypt':
      return 'Send encrypted messages';
    case 'nip44.decrypt':
      return 'Read encrypted messages';
    case 'nip04.encrypt':
      return 'Send encrypted messages (old format)';
    case 'nip04.decrypt':
      return 'Read encrypted messages (old format)';
  }
}

/**
 * How to name an origin to the user: the host for a web site, and for an
 * nsite its key, shortened.
 */
export function originLabel(origin: string): string {
  if (origin.startsWith('nsite://')) {
    return middleEllipsis(origin.replace(/^nsite:\/\//, ''), 40);
  }
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

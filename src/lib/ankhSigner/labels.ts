/** What sites may do with an Ankh account, in words. Loads Ankh's library. */
import { operationKind } from '@ankh-protocol/ankh/auth';
import { AUTH_KIND, standardKinds } from '@ankh-protocol/ankh/kinds';

import { getKindLabel } from '@/lib/kindLabels';
import { scopeLabel, wholeKindLabel } from '@/lib/signerScopes';

import type { AnkhQuestion, KindFacts } from './protocol';
import type { Rule } from './sites';

/** What signing a record of each of Ankh's own kinds does. */
const ACTIONS: Record<string, string> = {
  deletion: 'Delete your records',
  homes: 'Change which relays have your records',
  profile: 'Change your profile',
  follow: 'Follow people',
  post: 'Post',
  comment: 'Comment',
  reaction: 'React',
  repost: 'Repost',
  mute: 'Mute people',
  report: 'Report',
  room: 'Change your rooms',
  message: 'Send messages',
};

/** What a service does for an auth record that names the operation (spec 09 §8). */
const OPERATIONS = new Map(
  Object.entries({
    'relay-publish': 'publish',
    'relay-query': 'read',
    'relay-count': 'count',
    'relay-schedule': 'schedule records',
    'relay-push': 'set up notifications',
    'file-upload': 'upload files',
    'file-list': 'list your files',
    'file-delete': 'delete files',
  }).map(([name, does]) => [operationKind(name), does]),
);

/** A kind's name, and for one that isn't Ankh's own also the end of its id, as anyone can call theirs the same. */
export function kindName(kind: string, name: string | undefined): string {
  const standard = standardKinds(kind);
  if (standard) return standard.name.replaceAll('-', ' ');
  return `${name ? `“${name}” ` : ''}(${kind.slice(-6)})`;
}

const hostOf = (url: unknown): string => (typeof url === 'string' && URL.canParse(url) ? new URL(url).host : 'an unknown service');

/** What an auth record lets its holder do: where, and which operations. */
function describeAuth(body: Record<string, unknown>): { host: string; does: string; everything: boolean; unknown: boolean } {
  const host = hostOf(body.url);
  if (!Array.isArray(body.kinds)) return { host, does: 'for everything there', everything: true, unknown: false };
  const known = body.kinds.flatMap((k) => OPERATIONS.get(k as string) ?? []);
  const unknown = known.length < body.kinds.length;
  const all = [...known, ...(unknown ? ['something that Din doesn’t know'] : [])];
  return { host, does: `to ${all.join(', ')}`, everything: false, unknown };
}

/** What a rule is for, without who or whether. */
export function describeRule(rule: Rule): string {
  const { method, kind, scope, slot, body, info, name } = rule;
  if (method === 'sign' && typeof kind === 'string') {
    if (kind === AUTH_KIND) {
      const { host, does } = describeAuth(body ?? {});
      // Without operations in the rule, it covers records that name any, or none.
      return `Sign you in to ${host}, ${does}`;
    }
    const standard = standardKinds(kind);
    const act = (standard && ACTIONS[standard.name]) ?? `Sign ${kindName(kind, name)} records`;
    const only = [
      ...(slot === undefined ? [] : [`“${slot}”`]),
      ...Object.entries(body ?? {}).map(([field, value]) => `${field} ${typeof value === 'string' ? `“${value}”` : JSON.stringify(value)}`),
    ];
    return only.length > 0 ? `${act}, only ${only.join(', ')}` : act;
  }
  if (method === 'decrypt' && typeof kind === 'string') return `Read your encrypted ${kindName(kind, name)} records`;
  switch (method) {
    case 'derive':
      return info === undefined ? 'Get secrets of its own, made from your account' : `Get a secret of its own for “${info}”`;
    case 'nostr-key':
      return 'See your Nostr public key';
    case 'nostr-sign':
      return `Sign on Nostr: ${(scope && scopeLabel(scope)) ?? wholeKindLabel(Number(kind)) ?? getKindLabel(Number(kind))}`;
    case 'nostr-nip44-encrypt':
      return 'Encrypt messages on Nostr (NIP-44)';
    case 'nostr-nip04-encrypt':
      return 'Encrypt messages on Nostr (NIP-04)';
    case 'nostr-nip44-decrypt':
      return 'Read all your private messages and lists on Nostr (NIP-44)';
    case 'nostr-nip04-decrypt':
      return 'Read all your private messages and lists on Nostr (NIP-04)';
    default:
      return method;
  }
}

/** Whether a permission reaches far beyond the site, so that its switch starts off. */
export const isBroad = ({ method, kind }: Rule): boolean => method === 'nostr-sign' && wholeKindLabel(Number(kind)) !== null;

/** What to mind before a rule is allowed, if there's anything. */
export function warningOf(rule: Rule, facts?: KindFacts): string | undefined {
  if (rule.method === 'sign' && facts?.deletes) return 'This lets the site delete what you’ve published.';
  if (rule.method === 'sign' && facts?.encrypts) return 'The site can replace encrypted ones that it can’t read, such as another app’s.';
  if (rule.method === 'nostr-sign' && rule.kind === 5) return 'This lets the site delete what you’ve published on Nostr.';
  if (rule.method === 'nostr-nip44-decrypt' || rule.method === 'nostr-nip04-decrypt') return 'It opens everything that’s encrypted this way, from anyone.';
  if (isBroad(rule)) return 'Rarely needed: it reaches well beyond this site.';
  return undefined;
}

/** A question as one sentence, with a quiet line under it if there's something to add. `who` is the site. */
export function headingOf(q: AnkhQuestion, who: string): { title: string; detail?: string } {
  switch (q.ask) {
    case 'sign': {
      if (q.kind.kind === AUTH_KIND) {
        const { host, does } = describeAuth(q.record.body);
        return { title: `Allow ${who} to sign you in to ${host}?`, detail: `It can act as you there for a few minutes, ${does}.` };
      }
      if (q.deletes > 0) return { title: `${who} wants to delete what you’ve published` };
      return { title: `${who} wants to sign as you`, detail: `A ${kindName(q.kind.kind, q.kind.name)}, which it can publish as yours.` };
    }
    case 'decrypt':
      return { title: `${who} wants to read something encrypted to you`, detail: `It holds: ${q.kinds.map((k) => kindName(k.kind, k.name)).join(', ')}.` };
    case 'derive':
      return { title: `${who} wants a secret of its own`, detail: 'It’s made from your account for this site alone, the same each time. Sites use them to encrypt what’s yours.' };
    case 'nostr-key':
      return { title: `Show ${who} your Nostr key?`, detail: 'It will see the public key that this account has on Nostr.' };
    case 'nostr-sign': {
      if (q.replacement?.severity === 'nuke') {
        const { kind, before, after, approximate } = q.replacement;
        const about = approximate ? 'about ' : '';
        return {
          title: `${who} wants to replace your ${kind.label} on Nostr`,
          detail: `This would remove ${about}${(before - after).toLocaleString()} of ${about}${before.toLocaleString()} ${kind.unit}s.`,
        };
      }
      if (q.scope) return { title: `Allow ${who} to ${q.scope.describe.action}?`, detail: q.scope.describe.detail };
      return { title: `${who} wants to sign as you on Nostr`, detail: getKindLabel(q.event.kind) };
    }
    case 'nostr-encrypt':
      return { title: `${who} wants to encrypt a Nostr message as you` };
    case 'nostr-decrypt':
      return { title: `${who} wants to read a Nostr message sent to you` };
  }
}

/** What to mind before saying yes to this one. */
export function warningsOf(q: AnkhQuestion): string[] {
  switch (q.ask) {
    case 'sign': {
      const out: string[] = [];
      if (q.deletes > 0) out.push(`This deletes ${q.deletes === 1 ? 'one thing that was' : `${q.deletes} things that were`} published. It can’t be undone.`);
      if (q.kind.kind === AUTH_KIND) {
        const { host, everything, unknown } = describeAuth(q.record.body);
        if (everything) out.push(`It’s for everything that you can do at ${host}.`);
        if (unknown) out.push('It’s also for something that Din doesn’t know.');
      }
      if (q.kind.encrypts) out.push('It can replace something encrypted that the site couldn’t read, such as another app’s.');
      return out;
    }
    case 'nostr-sign': {
      const { kind } = q.event;
      if (kind === 62) return ['This asks relays to delete everything by your Nostr key, for good.'];
      if (q.guard === 'ecash') return [kind === 5 ? 'This deletes part of your Cashu wallet. You could lose your ecash.' : 'This changes your Cashu wallet. The wrong change could lose your ecash.'];
      if (q.guard === 'wallet') return ['This changes or deletes the backup of your Monero wallet. Without its seed phrase, you could lose your Monero.'];
      if (q.scope?.longLivedUntil !== undefined) {
        return [`It’s good until ${new Date(q.scope.longLivedUntil * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}, for whoever has it.`];
      }
      if (q.guard) return ['This deletes what you’ve published on Nostr. Din can’t rule out that it’s part of a wallet.'];
      return kind === 5 ? ['This deletes what you’ve published on Nostr.'] : [];
    }
    case 'nostr-decrypt':
      return q.guard ? ['This holds the secret of a wallet or an account. Whoever has it could take your money or your account.'] : [];
    default:
      return [];
  }
}

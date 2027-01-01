import {
  ankh,
  AnkhCallError,
  ankhProfileUrl,
  describeAnkhError,
  getAnkhBridge,
  isAnkhCredential,
  MAX_ANKH_BIO,
  MAX_ANKH_NAME,
  rememberAnkhProfile,
  rememberedAnkhProfile,
  shortIdentity,
  type AnkhAccount,
  type AnkhState,
} from '@/lib/ankh';
import { getNostrAccount, nostrPubkeyOf, setNostrAccount } from '@/lib/ankhSigner/nostrKey';
import { getAnkhSites, removeSite } from '@/lib/ankhSigner/sites';
import { getFsBridge } from '@/lib/fs';
import { bringToFront } from '@/lib/frontProtocol';
import { nostrdCall, nostrdManagesAccounts, NostrdSigner, type NostrdStatus } from '@/lib/nostrd';
import type { PasswordsBridge } from '@/lib/passwords';

import { accountSummary, chooseAccount, signedInAccounts } from './accounts';
import { openVault } from './passwords';
import { CommandError, type Area, type Args, type CommandContext, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din ankh`: the account menu's Ankh accounts, and Settings → Connected
 * apps' sites with them. An account's secret is never an argument, as other
 * programs can read those, nor in an answer, which the Assistant would read:
 * it goes straight into Passwords.
 */

const ACCOUNT: Param = { name: 'account', type: 'string', positional: true, help: 'Its DID, or its name as din ankh accounts has it' };

/** One of Ankh's operations, its failure in words. */
async function run<T>(operation: () => Promise<T>): Promise<T> {
  need(getAnkhBridge(), 'Ankh');
  try {
    return await operation();
  } catch (error) {
    throw new CommandError(describeAnkhError(error));
  }
}

const nameOf = ({ identity }: AnkhAccount): string => rememberedAnkhProfile(identity)?.name?.trim() ?? '';

function summaryOf(account: AnkhAccount) {
  const { identity, active, whole, ended } = account;
  return { identity, name: nameOf(account) || null, current: active, whole, ended, nostr: nostrPubkeyOf(account) };
}

async function find(query: string): Promise<{ state: AnkhState; account: AnkhAccount }> {
  const state = await run(ankh.state);
  return { state, account: pick(state.accounts, query, (a) => [a.identity, nameOf(a)], 'Ankh account') };
}

const OPTIONAL_ACCOUNT: Param = { ...ACCOUNT, optional: true, help: 'Its DID, or its name as din ankh accounts has it (the one signed in if left out)' };
const PROFILE: Param[] = [
  { name: 'name', type: 'string', optional: true, help: 'What people see it called' },
  { name: 'about', type: 'string', optional: true, help: 'Its bio' },
];

/** The account asked for, or the one signed in. */
async function findOrCurrent(args: Args): Promise<AnkhAccount> {
  const query = args.optString('account');
  if (query !== undefined) return (await find(query)).account;
  const account = (await run(ankh.state)).accounts.find((a) => a.active);
  if (!account) throw new CommandError('You’re not signed in to an Ankh account');
  return account;
}

/** The name and bio given, if any is. */
function profileFrom(args: Args): { name?: string; about?: string } | null {
  const name = args.optString('name');
  const about = args.optString('about');
  if (name && [...name.trim()].length > MAX_ANKH_NAME) throw new CommandError(`A name is at most ${MAX_ANKH_NAME} characters`, 'usage');
  if (about && [...about.trim()].length > MAX_ANKH_BIO) throw new CommandError(`A bio is at most ${MAX_ANKH_BIO} characters`, 'usage');
  if (name === undefined && about === undefined) return null;
  return { ...(name === undefined ? {} : { name }), ...(about === undefined ? {} : { about }) };
}

/** Saves a new account's secret in Passwords. Gives what to call once it's known whose it is. */
async function saveSecret(bridge: PasswordsBridge, secret: string, name: string | undefined): Promise<(identity: string) => Promise<void>> {
  const item = {
    title: name ? `Ankh: ${name}` : 'Ankh account',
    username: '',
    password: secret,
    // None, so that it's never offered to a page.
    url: '',
    notes: 'The secret key of an Ankh account, and the only way back into it. Whoever has it has the account.',
    otpUri: '',
    fields: [],
    favorite: false,
    card: null,
  };
  const id = await call(bridge.save(item));
  if ((await call(bridge.get(id))).password !== secret) throw new CommandError('Passwords didn’t keep the secret, so no account was made');
  return async (identity) => void (await call(bridge.save({ ...item, id, title: name ? item.title : `Ankh: ${shortIdentity(identity)}`, username: identity })));
}

/** With the Nostr accounts that nostrd keeps while Nostr is signed out, which work for Ankh's sites too. */
async function withKeptAccounts(ctx: CommandContext): Promise<CommandContext> {
  if (!(await nostrdManagesAccounts())) return ctx;
  const { accounts } = await call(nostrdCall<NostrdStatus>('status'));
  const signedIn = signedInAccounts(ctx);
  const kept = accounts.filter((pubkey) => !signedIn.some((a) => a.pubkey === pubkey));
  return { ...ctx, accounts: [...signedIn, ...kept.map((pubkey) => ({ pubkey, signer: new NostrdSigner(pubkey) }))] };
}

/** An origin, from that or any address of the site. */
function originOf(site: string): string {
  const url = /^[a-z]+:\/\//i.test(site) ? site : `https://${site}`;
  if (!URL.canParse(url)) throw new CommandError(`Not a site: ${site}`, 'usage');
  const { protocol, host } = new URL(url);
  return `${protocol}//${host}`;
}

export const ankhArea: Area = {
  name: 'ankh',
  summary: 'Your Ankh accounts, and the sites that use them',
  commands: [
    command('ankh', 'accounts', 'Every Ankh account on this computer, the signed-in one marked', [], async () => {
      const { accounts, problem, locked, where } = await run(ankh.state);
      if (locked || problem === 'signer-down') throw new CommandError('The signer that keeps your keys is locked, or not running');
      const rows = accounts.map(summaryOf);
      const line = (r: (typeof rows)[number]) =>
        [r.current ? '*' : ' ', r.identity, r.name, !r.whole && '(a signing key only)', r.ended && '(its key was revoked)'].filter(Boolean).join(' ');
      return { data: { where, accounts: rows }, text: rows.length > 0 ? rows.map(line).join('\n') : 'No Ankh account is on this computer' };
    }),
    command(
      'ankh',
      'create',
      'Make a new Ankh account, save its secret in Passwords, tell relays of it, and sign in to it',
      PROFILE,
      async (args, ctx) => {
        const profile = profileFrom(args);
        const { problem, locked } = await run(ankh.state);
        if (problem || locked) throw new CommandError(describeAnkhError(new AnkhCallError(problem ?? 'locked', '')));
        const passwords = await openVault(ctx);
        const secret = await run(ankh.newSecret);
        // Before the account is anywhere: with no way back into it, it had better not be.
        const named = await saveSecret(passwords, secret, profile?.name?.trim());
        // If this fails the item stays, in case the account was kept after all.
        const account = await run(() => ankh.add(secret, true));
        const { identity } = account;
        bringToFront('ankh');
        const saved = 'Its secret is in Passwords, and is the only way back into the account';
        // The secret is there either way: this is only for telling which it is.
        await named(identity).catch(() => {});
        try {
          await ankh.publish(identity);
        } catch (error) {
          throw new CommandError(`${identity} is made, but relays don’t know of it yet: ${describeAnkhError(error)} Then run din ankh publish${profile ? ', and set its profile with din ankh profile' : ''}. ${saved}`);
        }
        if (profile) {
          try {
            rememberAnkhProfile(identity, await ankh.setProfile(identity, profile));
          } catch (error) {
            throw new CommandError(`${identity} is made, but its profile isn’t set: ${describeAnkhError(error)} Then run din ankh profile. ${saved}`);
          }
        }
        return { data: { ...summaryOf(account), url: ankhProfileUrl(identity) }, text: `Made ${nameOf(account) || 'an Ankh account'}, and signed in to it: ${identity}\n${saved}` };
      },
    ),
    command('ankh', 'publish', 'Tell relays of an Ankh account that was made while they couldn’t be reached', [OPTIONAL_ACCOUNT], async (args) => {
      const account = await findOrCurrent(args);
      await run(() => ankh.publish(account.identity));
      return { text: `Relays know of ${nameOf(account) || account.identity}` };
    }),
    command(
      'ankh',
      'profile',
      'An Ankh account’s name and bio, or change them (the rest of its profile stays as it is)',
      [OPTIONAL_ACCOUNT, ...PROFILE.map((p) => ({ ...p, help: `${p.help}, to change it ("" to remove it)` }))],
      async (args) => {
        const change = profileFrom(args);
        const { identity } = await findOrCurrent(args);
        const profile = await run(async () => (change ? ankh.setProfile(identity, change) : ((await ankh.profile(identity)) ?? {})));
        rememberAnkhProfile(identity, profile);
        return {
          data: { identity, name: profile.name ?? null, about: profile.about ?? null, picture: profile.picture?.url ?? null, url: ankhProfileUrl(identity) },
          text: [profile.name ?? '(no name)', profile.about, ankhProfileUrl(identity)].filter(Boolean).join('\n'),
        };
      },
    ),
    command('ankh', 'switch', 'Sign in to an Ankh account that’s on this computer', [ACCOUNT], async (args) => {
      const { account } = await find(args.string('account'));
      await run(() => ankh.setActive(account.identity));
      bringToFront('ankh');
      return { data: summaryOf({ ...account, active: true }), text: `Signed in as ${nameOf(account) || account.identity}` };
    }),
    command('ankh', 'sign-out', 'Sign out of Ankh. The accounts stay on this computer', [], async () => {
      await run(() => ankh.setActive(null));
    }),
    command(
      'ankh',
      'add',
      'Sign in to an Ankh account by the file its secret was saved in, or one with an ankh-key:',
      [{ name: 'file', type: 'path', positional: true, help: 'The file, such as ankh-….secret.txt. The secret itself is never an argument, as other programs could read it' }],
      async (args) => {
        const { data } = await call(need(getFsBridge(), 'Files').readFile(args.string('file'), 65_536));
        const text = new TextDecoder().decode(data);
        if (!isAnkhCredential(text)) throw new CommandError('That file has no Ankh secret or key');
        const account = await run(() => ankh.add(text.replace(/\s+/g, '')));
        bringToFront('ankh');
        return { data: summaryOf(account), text: `Signed in as ${nameOf(account) || account.identity}` };
      },
    ),
    command('ankh', 'remove', 'Delete an Ankh account’s key from this computer (asks on screen first)', [ACCOUNT], async (args, ctx) => {
      const { state, account } = await find(args.string('account'));
      if (state.password) throw new CommandError('Removing an account takes your computer’s password: right-click it in the account menu, and choose Remove from this computer');
      const name = nameOf(account) || shortIdentity(account.identity);
      const agreed = await ctx.confirm({
        title: `Remove ${name} from this computer?`,
        description: account.whole
          ? 'This deletes the Ankh account’s secret key from this computer. Unless you have a backup of it, the account can’t be used again.'
          : 'This deletes this computer’s key for the Ankh account. The account’s secret isn’t here, so the account itself is safe.',
        action: 'Remove',
        destructive: true,
      });
      if (!agreed) throw new CommandError('Cancelled');
      await run(() => ankh.remove(account.identity));
      return { text: `Removed ${name}` };
    }),
    command(
      'ankh',
      'nostr',
      'Which Nostr account sites get when they ask an Ankh account for Nostr, or choose one (sites then have to ask again)',
      [
        ACCOUNT,
        { name: 'nostr-account', type: 'string', positional: true, optional: true, help: 'One of your Nostr accounts: its npub, name or NIP-05. Or own, for the key that comes with the Ankh account' },
      ],
      async (args, ctx) => {
        const { account } = await find(args.string('account'));
        const wanted = args.optString('nostr-account');
        if (wanted !== undefined) setNostrAccount(account, wanted === 'own' ? null : chooseAccount(await withKeptAccounts(ctx), wanted || ' ').pubkey);
        const pubkey = nostrPubkeyOf(account);
        const own = getNostrAccount(account.identity) === null;
        if (pubkey === null) return { data: { own, nostr: null }, text: 'It has no Nostr key' };
        const nostr = accountSummary(ctx, pubkey);
        return { data: { own, nostr }, text: `${own ? 'Its own Nostr key' : (nostr.name ?? 'One of your Nostr accounts')}: ${nostr.npub}` };
      },
    ),
    command('ankh', 'use-nostr', 'Make the Nostr key that comes with an Ankh account one of your Nostr accounts too', [ACCOUNT], async (args) => {
      const { account } = await find(args.string('account'));
      const pubkey = await run(() => ankh.importNostrKey(account.identity));
      return { data: { pubkey }, text: 'It’s one of your Nostr accounts too' };
    }),
    command('ankh', 'sites', 'The sites that use your Ankh accounts, and the ones you blocked', [], () => {
      const sites = Object.entries(getAnkhSites()).sort(([, a], [, b]) => b.lastSeen - a.lastSeen);
      const held = (site: (typeof sites)[number][1]) => Object.entries(site.identities).filter(([, { gone }]) => !gone);
      return {
        data: Object.fromEntries(sites),
        text:
          sites
            .map(([origin, site]) =>
              site.blocked
                ? `${origin}  blocked`
                : [origin, ...held(site).map(([identity, { rules }]) => `  ${rememberedAnkhProfile(identity)?.name ?? identity}, with ${rules.length} remembered ${rules.length === 1 ? 'answer' : 'answers'}`)].join('\n'),
            )
            .join('\n') || 'No site uses your Ankh accounts',
      };
    }),
    command(
      'ankh',
      'site-remove',
      'Disconnect a site from your Ankh accounts, or unblock it, so that it has to ask again',
      [{ name: 'site', type: 'string', positional: true, help: 'Its address, as din ankh sites lists it' }],
      (args) => {
        const origin = originOf(args.string('site'));
        if (!Object.hasOwn(getAnkhSites(), origin)) throw new CommandError(`${origin} doesn’t use your Ankh accounts`);
        removeSite(origin);
        return { text: `${origin} has to ask again` };
      },
    ),
  ],
};

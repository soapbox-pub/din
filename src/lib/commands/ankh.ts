import { ankh, describeAnkhError, getAnkhBridge, isAnkhCredential, rememberedAnkhProfile, shortIdentity, type AnkhAccount, type AnkhState } from '@/lib/ankh';
import { getAnkhSites, removeSite } from '@/lib/ankhSigner/sites';
import { getFsBridge } from '@/lib/fs';
import { bringToFront } from '@/lib/frontProtocol';

import { CommandError, type Area, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din ankh`: the account menu's Ankh accounts, and Settings → Connected
 * apps' sites with them. An account's secret is never an argument, as other
 * programs can read those, and making an account is done on screen, where the
 * user saves its secret.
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
  const { identity, active, whole, ended, nostr } = account;
  return { identity, name: nameOf(account) || null, current: active, whole, ended, nostr };
}

async function find(query: string): Promise<{ state: AnkhState; account: AnkhAccount }> {
  const state = await run(ankh.state);
  return { state, account: pick(state.accounts, query, (a) => [a.identity, nameOf(a)], 'Ankh account') };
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

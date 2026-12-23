import type { NostrEvent } from '@nostrify/nostrify';
import { nip19 } from 'nostr-tools';

import { getEffectiveBlossomServers } from '@/lib/appBlossom';
import { NSITE_NAMED_KIND, NSITE_ROOT_KIND, parseCanonicalNsiteHost } from '@/lib/nsite';
import {
  appTag,
  buildDeletion,
  buildSnapshot,
  DEFAULT_GATEWAY,
  gatewayUrl,
  identifierProblem,
  manifestFilter,
  manifestPaths,
  newestManifest,
  nsiteUrl,
  parseExtraTag,
  planPublish,
  publishPlan,
  snapshotUrl,
  type RelayAnswer,
} from '@/lib/nsitePublish';
import { getNsitePublishBridge, type NsiteSiteConfig } from '@/lib/nsitePublishBridge';
import { normalizeBlossomUrl, normalizeRelayUrl } from '@/lib/relayLists';
import { actingAccount, accountSummary, AS_PARAM, chooseAccount, type ActingAccount } from './accounts';
import { CommandError, type Area, type CommandContext, type Param } from './types';
import { call, command, need } from './util';

/**
 * `din nsite`: static websites on Nostr (NIP-5A). A folder is published as
 * the account's root site or a named one: its files to Blossom servers, then
 * one manifest naming each path's hash, signed by the account. Also keeping a
 * version (a snapshot), listing and showing sites, and deleting one.
 */

const NAME: Param = { name: 'name', type: 'string', optional: true, help: 'A named site of yours (1–13 of a-z, 0-9, -); without it, your root site' };
const ROOT: Param = { name: 'root', type: 'boolean', optional: true, help: 'Your root site, even where .nsite/config.json names one' };
const RELAY: Param = { name: 'relay', type: 'string', optional: true, repeat: true, help: 'A relay to use instead of yours (again for more)' };
const GATEWAY: Param = { name: 'gateway', type: 'string', optional: true, help: `The gateway to give its web address on (default: ${DEFAULT_GATEWAY})` };

/** Which folder last published each of the account's sites, so publishing it again doesn't ask. */
const FOLDERS_KEY = 'din:nsite-folders';

function folders(): Record<string, string> {
  try {
    const value = JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? '{}') as unknown;
    return typeof value === 'object' && value !== null ? value as Record<string, string> : {};
  } catch {
    return {};
  }
}

function rememberFolder(key: string, folder: string): void {
  try {
    localStorage.setItem(FOLDERS_KEY, JSON.stringify({ ...folders(), [key]: folder }));
  } catch {
    // Asking again next time is all this costs.
  }
}

/** Who an account is in what a command says: “you”, or another signed-in account by name. */
function whom(ctx: CommandContext, account: ActingAccount): string {
  if (account.current) return 'you';
  const { name, npub } = accountSummary(ctx, account.pubkey);
  return name ? `${name} (${npub.slice(0, 12)}…)` : npub;
}

/** The Blossom servers an account uploads to, as its settings (or, for another account, its list) say. */
function accountServers(ctx: CommandContext, account: ActingAccount): string[] {
  return getEffectiveBlossomServers(
    { servers: account.servers, updatedAt: 0 },
    ctx.config.useAppBlossomServers || !account.servers.length,
  );
}

function relayAccess(ctx: CommandContext) {
  if (!ctx.queryRelays || !ctx.broadcast) throw new CommandError('Relays can’t be reached from here');
  return { query: ctx.queryRelays, broadcast: ctx.broadcast };
}

type RelayList = ActingAccount['relays'];

/** The relays a site is published to: --relay, else its nsyte config's, else the account's write relays. */
function writeRelays(accountRelays: RelayList, flag: string[], config?: NsiteSiteConfig | null): string[] {
  const urls = flag.length ? flag : config?.relays?.length ? config.relays : accountRelays.filter((r) => r.write).map((r) => r.url);
  return [...new Set(urls.map(normalizeRelayUrl))];
}

/** The relays sites are looked for on: --relay, else every relay of the account's. */
function readRelays(accountRelays: RelayList, flag: string[]): string[] {
  const urls = flag.length ? flag : accountRelays.map((r) => r.url);
  return [...new Set(urls.map(normalizeRelayUrl))];
}

/** The site a command is about: --root, else --name, else what an nsyte config names, else the root site. */
function siteName(name: string | undefined, root: boolean | undefined, config?: NsiteSiteConfig | null): string | undefined {
  if (root) {
    if (name) throw new CommandError('--name and --root name different sites: give one', 'usage');
    return undefined;
  }
  const identifier = name ?? config?.id;
  if (identifier) {
    const problem = identifierProblem(identifier);
    if (problem) throw new CommandError(problem, 'usage');
  }
  return identifier;
}

function siteLabel(identifier: string | undefined, owner = 'your'): string {
  return identifier ? `the site ${identifier}` : `${owner} root site`;
}

function date(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function relaySummary(answers: RelayAnswer[]): string {
  const ok = answers.filter((a) => a.ok).length;
  const refused = answers.filter((a) => !a.ok).map((a) => `  ${a.url}: ${a.error ?? 'refused it'}`);
  return [`${ok} of ${answers.length} relay${answers.length === 1 ? '' : 's'} took it`, ...refused].join('\n');
}

function bytes(total: number): string {
  if (total < 1024) return `${total} B`;
  if (total < 1024 * 1024) return `${(total / 1024).toFixed(1)} KB`;
  if (total < 1024 * 1024 * 1024) return `${(total / 1024 / 1024).toFixed(1)} MB`;
  return `${(total / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** What a publish changes about the site that's up: `3 new, 2 changed, 1 removed`. */
function changes(published: NostrEvent | undefined, paths: { path: string; sha256: string }[]): string {
  if (!published) return 'a new site';
  const before = manifestPaths(published);
  let added = 0;
  let changed = 0;
  for (const { path, sha256 } of paths) {
    const was = before.get(path);
    if (was === undefined) added++;
    else if (was !== sha256) changed++;
  }
  const after = new Set(paths.map((p) => p.path));
  const removed = [...before.keys()].filter((p) => !after.has(p)).length;
  const parts = [added && `${added} new`, changed && `${changed} changed`, removed && `${removed} removed`].filter(Boolean);
  return `replacing ${before.size} files published ${date(published.created_at)}${parts.length ? `: ${parts.join(', ')}` : ', with the same files'}`;
}

/** A site someone names: an npub (with --name), a canonical host, or an nsite:// or gateway URL. */
function siteOf(raw: string, name: string | undefined, ctx?: CommandContext): { pubkey: string; identifier?: string } {
  let value = raw.trim().replace(/^nostr:/, '');
  if (value.startsWith('npub1') && !value.includes('.')) {
    try {
      const decoded = nip19.decode(value);
      if (decoded.type === 'npub') return { pubkey: decoded.data, identifier: name };
    } catch {
      // Not an npub after all.
    }
  }
  if (value.startsWith('nprofile1')) {
    const decoded = nip19.decode(value);
    if (decoded.type === 'nprofile') return { pubkey: decoded.data.pubkey, identifier: name };
  }
  if (/^[0-9a-f]{64}$/.test(value)) return { pubkey: value, identifier: name };
  if (value.startsWith('naddr1')) {
    const decoded = nip19.decode(value);
    if (decoded.type === 'naddr' && (decoded.data.kind === NSITE_NAMED_KIND || decoded.data.kind === NSITE_ROOT_KIND)) {
      return { pubkey: decoded.data.pubkey, identifier: decoded.data.kind === NSITE_NAMED_KIND ? decoded.data.identifier : undefined };
    }
  }
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = new URL(value).hostname;
  } catch {
    // Read as a host below.
  }
  const site = parseCanonicalNsiteHost(value.split('.')[0].toLowerCase());
  // Else the name (or NIP-05) of an account signed in to Din.
  if (!site && ctx && !/[/:]/.test(raw) && (!raw.includes('.') || raw.includes('@'))) return { pubkey: chooseAccount(ctx, raw).pubkey, identifier: name };
  if (!site) throw new CommandError(`${raw} isn’t a site: give an npub (with --name for a named site), its address, or its nsite:// or gateway URL`, 'usage');
  return { pubkey: site.pubkey, identifier: site.dtag ?? undefined };
}

export const nsiteArea: Area = {
  name: 'nsite',
  summary: 'Static websites on Nostr (nsites, NIP-5A): publish a folder as your root site or a named one, keep a version, list and show sites, delete one',
  commands: [
    command('nsite', 'publish', 'Publish a folder (a site’s build output, say dist) as your root site or a named one: its files to your Blossom servers, then the manifest naming them, signed by you. Every file is published, whatever its name, except dotfiles, node_modules and what a .nsiteignore leaves out; .nsite/config.json (nsyte’s) is read when there. Publishing a folder to a site for the first time asks on screen; publishing it there again doesn’t', [
      { name: 'folder', type: 'path', positional: true, help: 'The folder the site is in, built (dist, build, public…)' },
      NAME,
      ROOT,
      { name: 'title', type: 'string', optional: true, help: 'The site’s title' },
      { name: 'description', type: 'string', optional: true, help: 'A short description of it' },
      { name: 'source', type: 'string', optional: true, help: 'Where its source is: a git URL (https:// or nostr://) or an https:// archive' },
      { name: 'fallback', type: 'string', optional: true, help: 'A file of the site to serve for paths it hasn’t got (published as /404.html): /index.html for a single-page app' },
      { name: 'server', type: 'string', optional: true, repeat: true, help: 'A Blossom server to upload to instead of yours (again for more)' },
      RELAY,
      { name: 'app', type: 'string', optional: true, repeat: true, help: 'An app the site is part of, its naddr or kind:pubkey:d (an app tag; again for more)' },
      { name: 'tag', type: 'string', optional: true, repeat: true, help: 'Another tag for the manifest, name=value (again for more)' },
      { name: 'config', type: 'path', optional: true, help: 'An nsyte config to read instead of .nsite/config.json' },
      { name: 'no-config', type: 'boolean', optional: true, help: 'Read no nsyte config' },
      GATEWAY,
      { name: 'snapshot', type: 'boolean', optional: true, help: 'Also keep this version at an address of its own (kind 5128)' },
      { name: 'force', type: 'boolean', optional: true, help: 'Upload every file, even ones the servers have, and sign the manifest again even if nothing changed' },
      { name: 'concurrency', type: 'integer', optional: true, min: 1, max: 16, help: 'Uploads at a time to each server (default: 4)' },
      { name: 'dry-run', type: 'boolean', optional: true, help: 'Say what would be published, and the manifest, without uploading or publishing anything' },
      { name: 'open', type: 'boolean', optional: true, help: 'Open the site once it’s published' },
      AS_PARAM,
    ], async (args, ctx) => {
      const relays = relayAccess(ctx);
      const bridge = need(getNsitePublishBridge(), 'Publishing a folder');
      const account = await actingAccount(ctx, args.optString('as'));
      const { pubkey, signer } = account;
      const by = whom(ctx, account);
      const owner = account.current ? 'your' : `${by}’s`;
      ctx.progress?.({ text: 'Reading the folder' });
      const scan = await call(bridge.scan(args.string('folder'), {
        cwd: ctx.cwd || undefined,
        config: args.optBool('no-config') ? null : args.optString('config'),
      }));
      try {
        const config = scan.config;
        const identifier = siteName(args.optString('name'), args.optBool('root'), config);
        const flagServers = args.list('server');
        const rawServers = flagServers.length ? flagServers : config?.servers?.length ? config.servers : accountServers(ctx, account);
        const servers = [...new Set(rawServers.map((s) => normalizeBlossomUrl(s)).filter((s): s is string => !!s))];
        const publishRelays = writeRelays(account.relays, args.list('relay'), config);
        const gateway = args.optString('gateway') ?? config?.gateways?.[0] ?? DEFAULT_GATEWAY;
        const source = args.optString('source') ?? config?.source;
        if (source && !/^(https|nostr):\/\//.test(source)) throw new CommandError('--source takes an https:// or nostr:// URL', 'usage');
        let apps: string[][];
        let tags: string[][];
        try {
          apps = args.list('app').map((a) => appTag(a, publishRelays[0]));
          tags = args.list('tag').map(parseExtraTag);
        } catch (error) {
          throw new CommandError(error instanceof Error ? error.message : String(error), 'usage');
        }

        const plan = await call(planPublish(scan, {
          identifier,
          servers,
          relays: publishRelays,
          fallback: args.optString('fallback') ?? config?.fallback,
          title: args.optString('title') ?? config?.title,
          description: args.optString('description') ?? config?.description,
          source,
          apps,
          tags,
        }, {
          pubkey,
          query: relays.query,
          progress: (text, percent) => ctx.progress?.({ text, percent }),
        }));

        const size = scan.files.reduce((total, f) => total + f.size, 0);
        const url = gatewayUrl(pubkey, identifier, gateway);
        const summary = {
          site: identifier ?? null,
          npub: nip19.npubEncode(pubkey),
          folder: scan.root,
          files: plan.paths.length,
          size,
          url,
          nsite: nsiteUrl(pubkey, identifier),
          servers,
          relays: publishRelays,
          ignoreFile: scan.ignoreFile,
          config: scan.configFile,
          skipped: scan.skipped,
        };
        const skippedText = scan.skipped.map((s) => `  not published: ${s.path}, ${s.reason}`);
        const missingIndex = !plan.paths.some((p) => p.path === '/index.html') ? ['  there’s no /index.html, so the site has no home page'] : [];

        if (args.optBool('dry-run')) {
          return {
            data: { ...summary, unchanged: plan.unchanged, replaces: plan.published ?? null, manifest: plan.manifest },
            text: [
              `Would publish ${scan.root} as ${siteLabel(identifier, owner)}${account.current ? '' : `, signed by ${by}`}: ${plan.paths.length} files, ${bytes(size)}, ${plan.unchanged ? 'the same as what’s published' : changes(plan.published, plan.paths)}`,
              ...missingIndex,
              ...skippedText,
              `${url}`,
              `servers: ${servers.join(', ')}`,
              `relays: ${publishRelays.join(', ')}`,
              '',
              JSON.stringify(plan.manifest, null, 2),
            ].join('\n'),
          };
        }

        const key = `${pubkey}:${identifier ?? ''}`;
        if (folders()[key] !== scan.root) {
          const replacing = plan.published
            ? ` It replaces the site published there ${date(plan.published.created_at)}, ${manifestPaths(plan.published).size} files${identifier ? '' : ': an account has one root site'}.`
            : '';
          const ok = await ctx.confirm({
            title: `Publish ${scan.root.split('/').pop() || scan.root} as ${siteLabel(identifier, owner)}?`,
            description: `A command asked to publish ${scan.root} (${plan.paths.length} files, ${bytes(size)}) on Nostr as ${siteLabel(identifier, owner)}, signed by ${by}, at ${url}. Its files go to ${account.current ? 'your' : 'its'} Blossom servers as they are: anyone can read them.${replacing} Publishing this folder there again won’t ask.`,
            action: 'Publish',
            destructive: !!plan.published && !identifier,
          });
          if (!ok) throw new CommandError('You didn’t allow it');
        }

        const outcome = await call(publishPlan(plan, {
          force: args.optBool('force'),
          snapshot: args.optBool('snapshot'),
          concurrency: args.optNumber('concurrency'),
        }, {
          bridge,
          signer,
          pubkey,
          query: relays.query,
          broadcast: relays.broadcast,
          progress: (text, percent) => ctx.progress?.({ text, percent }),
        }));
        rememberFolder(key, scan.root);
        await bridge.accept(outcome.event, accountServers(ctx, account)).catch(() => false);
        if (args.optBool('open')) ctx.openUrl(summary.nsite);

        const snapshot = outcome.snapshot ? { id: outcome.snapshot.event.id, url: snapshotUrl(outcome.snapshot.event.id, gateway), relays: outcome.snapshot.relays } : null;
        return {
          data: {
            ...summary,
            changed: outcome.changed,
            event: outcome.event,
            uploaded: outcome.uploaded,
            alreadyThere: outcome.alreadyThere,
            problems: outcome.problems,
            relayAnswers: outcome.relays,
            snapshot,
          },
          text: [
            outcome.changed
              ? `Published ${siteLabel(identifier, owner)}${account.current ? '' : ` as ${by}`}: ${plan.paths.length} files, ${outcome.uploaded} upload${outcome.uploaded === 1 ? '' : 's'}${outcome.alreadyThere ? `, ${outcome.alreadyThere} already on every server` : ''}`
              : `Nothing changed in ${siteLabel(identifier, owner)}: sent what’s published to the relays again`,
            ...missingIndex,
            ...skippedText,
            ...outcome.problems.map((p) => `  ${p.server} didn’t take ${p.files} file${p.files === 1 ? '' : 's'}: ${p.error}`),
            relaySummary(outcome.relays),
            url,
            summary.nsite,
            ...(snapshot ? [`This version: ${snapshot.url}`] : []),
          ].join('\n'),
        };
      } finally {
        void bridge.release(scan.id).catch(() => {});
      }
    }),

    command('nsite', 'snapshot', 'Keep the version of a site of yours that’s published now at an address of its own (kind 5128), which goes on working after the site changes. Nothing is uploaded', [
      NAME,
      ROOT,
      RELAY,
      GATEWAY,
      { name: 'dry-run', type: 'boolean', optional: true, help: 'Show the snapshot without publishing it' },
      AS_PARAM,
    ], async (args, ctx) => {
      const relays = relayAccess(ctx);
      const identifier = siteName(args.optString('name'), args.optBool('root'));
      const account = await actingAccount(ctx, args.optString('as'));
      const { pubkey, signer } = account;
      const targets = writeRelays(account.relays, args.list('relay'));
      const lookIn = [...new Set([...targets, ...readRelays(account.relays, args.list('relay'))])];
      ctx.progress?.({ text: 'Reading the site as it’s published now' });
      const manifest = newestManifest(await call(relays.query(lookIn, [manifestFilter(pubkey, identifier)])), pubkey, identifier);
      if (!manifest) throw new CommandError(`${account.current ? 'You have' : `${whom(ctx, account)} has`} no ${identifier ? `site named ${identifier}` : 'root site'} on ${account.current ? 'your' : 'its'} relays to keep a version of`);
      const template = await call(buildSnapshot(manifest));
      if (args.optBool('dry-run')) return { data: template, text: JSON.stringify(template, null, 2) };
      const event = await call(signer.signEvent(template));
      const answers = await relays.broadcast(event, targets);
      if (!answers.some((a) => a.ok)) throw new CommandError(`No relay took the snapshot\n${relaySummary(answers)}`);
      const url = snapshotUrl(event.id, args.optString('gateway') ?? DEFAULT_GATEWAY);
      return { data: { id: event.id, url, event, relays: answers }, text: `Kept this version of ${siteLabel(identifier, account.current ? 'your' : `${whom(ctx, account)}’s`)} (${date(manifest.created_at)}): ${url}\n${relaySummary(answers)}` };
    }),

    command('nsite', 'list', 'The sites an account publishes, yours by default: its root site and named ones, with their addresses', [
      { name: 'who', type: 'string', positional: true, optional: true, help: 'Whose: an npub, or the name of an account signed in to Din (default: you)' },
      RELAY,
      GATEWAY,
    ], async (args, ctx) => {
      const relays = relayAccess(ctx);
      const who = args.optString('who');
      const pubkey = who ? siteOf(who, undefined, ctx).pubkey : chooseAccount(ctx, undefined).pubkey;
      ctx.progress?.({ text: 'Looking for sites' });
      const events = await call(relays.query(readRelays(ctx.config.relayMetadata.relays, args.list('relay')), [
        { kinds: [NSITE_ROOT_KIND, NSITE_NAMED_KIND], authors: [pubkey], limit: 200 },
        { kinds: [5], authors: [pubkey], '#k': [String(NSITE_ROOT_KIND), String(NSITE_NAMED_KIND)], limit: 200 },
      ]));
      const deleted = new Map<string, number>();
      for (const e of events) {
        if (e.kind !== 5 || e.pubkey !== pubkey) continue;
        for (const [n, v] of e.tags) if (n === 'a' && v) deleted.set(v, Math.max(deleted.get(v) ?? 0, e.created_at));
      }
      const newest = new Map<string, NostrEvent>();
      for (const e of events) {
        if (e.pubkey !== pubkey || (e.kind !== NSITE_ROOT_KIND && e.kind !== NSITE_NAMED_KIND)) continue;
        const d = e.kind === NSITE_NAMED_KIND ? (e.tags.find(([n]) => n === 'd')?.[1] ?? '') : '';
        if (e.kind === NSITE_NAMED_KIND && identifierProblem(d)) continue;
        const coordinate = `${e.kind}:${pubkey}:${d}`;
        if ((deleted.get(coordinate) ?? -1) >= e.created_at) continue;
        const had = newest.get(coordinate);
        if (!had || had.created_at < e.created_at) newest.set(coordinate, e);
      }
      const gateway = args.optString('gateway') ?? DEFAULT_GATEWAY;
      const rows = [...newest.values()]
        .sort((a, b) => (a.kind - b.kind) || b.created_at - a.created_at)
        .map((e) => {
          const identifier = e.kind === NSITE_NAMED_KIND ? e.tags.find(([n]) => n === 'd')?.[1] : undefined;
          return {
            site: identifier ?? '(root)',
            title: e.tags.find(([n]) => n === 'title')?.[1] ?? '',
            files: manifestPaths(e).size,
            published: date(e.created_at),
            url: gatewayUrl(pubkey, identifier, gateway),
          };
        });
      return { data: rows, text: rows.length ? undefined : `${who ? 'They publish' : 'You publish'} no sites on ${args.list('relay').length ? 'those relays' : 'your relays'}` };
    }),

    command('nsite', 'show', 'A site’s files and what its manifest says: one of yours, or anyone’s by its address', [
      { name: 'site', type: 'string', positional: true, optional: true, help: 'Whose: an npub or a signed-in account’s name (with --name for a named site), its nsite:// or gateway URL, or its address (default: yours)' },
      NAME,
      RELAY,
      GATEWAY,
    ], async (args, ctx) => {
      const relays = relayAccess(ctx);
      const name = args.optString('name');
      if (name) {
        const problem = identifierProblem(name);
        if (problem) throw new CommandError(problem, 'usage');
      }
      const raw = args.optString('site');
      const target = raw ? siteOf(raw, name, ctx) : { pubkey: chooseAccount(ctx, undefined).pubkey, identifier: name };
      ctx.progress?.({ text: 'Looking for the site' });
      const events = await call(relays.query(readRelays(ctx.config.relayMetadata.relays, args.list('relay')), [manifestFilter(target.pubkey, target.identifier)]));
      const manifest = newestManifest(events, target.pubkey, target.identifier);
      if (!manifest) throw new CommandError(`${target.identifier ? `There’s no site named ${target.identifier}` : 'There’s no root site'} there on ${args.list('relay').length ? 'those relays' : 'your relays'}`);
      const values = (n: string) => manifest.tags.filter(([t]) => t === n).map(([, v]) => v);
      const files = [...manifestPaths(manifest)].map(([path, sha256]) => ({ path, sha256 }));
      const info = {
        site: target.identifier ?? null,
        npub: nip19.npubEncode(target.pubkey),
        published: date(manifest.created_at),
        id: manifest.id,
        title: values('title')[0] ?? null,
        description: values('description')[0] ?? null,
        source: values('source')[0] ?? null,
        aggregate: manifest.tags.find(([n, , m]) => n === 'x' && m === 'aggregate')?.[1] ?? null,
        servers: values('server'),
        apps: values('app'),
        url: gatewayUrl(target.pubkey, target.identifier, args.optString('gateway') ?? DEFAULT_GATEWAY),
        nsite: nsiteUrl(target.pubkey, target.identifier),
      };
      return {
        data: { ...info, files, event: manifest },
        text: [
          `${info.title ?? (target.identifier ? `The site ${target.identifier}` : 'Root site')}, published ${info.published}: ${files.length} files`,
          ...(info.description ? [info.description] : []),
          info.url,
          info.nsite,
          ...(info.source ? [`source: ${info.source}`] : []),
          ...(info.servers.length ? [`servers: ${info.servers.join(', ')}`] : []),
          ...(info.apps.length ? [`apps: ${info.apps.join(', ')}`] : []),
          '',
          ...files.map((f) => `${f.sha256.slice(0, 12)}  ${f.path}`),
        ].join('\n'),
      };
    }),

    command('nsite', 'delete', 'Delete a site of yours: a deletion request (NIP-09) for it, which relays and gateways that honor them act on (asks on screen first). Its files stay on the Blossom servers', [
      NAME,
      ROOT,
      RELAY,
      AS_PARAM,
    ], async (args, ctx) => {
      const relays = relayAccess(ctx);
      if (!args.optString('name') && !args.optBool('root')) throw new CommandError('Say which: --name <site>, or --root for your root site', 'usage');
      const identifier = siteName(args.optString('name'), args.optBool('root'));
      const account = await actingAccount(ctx, args.optString('as'));
      const { pubkey, signer } = account;
      const by = whom(ctx, account);
      const owner = account.current ? 'your' : `${by}’s`;
      const targets = writeRelays(account.relays, args.list('relay'));
      const lookIn = [...new Set([...targets, ...readRelays(account.relays, args.list('relay'))])];
      const manifest = newestManifest(await call(relays.query(lookIn, [manifestFilter(pubkey, identifier)])).catch(() => []), pubkey, identifier);
      if (!manifest) throw new CommandError(`${account.current ? 'You have' : `${by} has`} no ${identifier ? `site named ${identifier}` : 'root site'} on ${account.current ? 'your' : 'its'} relays`);
      const ok = await ctx.confirm({
        title: `Delete ${siteLabel(identifier, owner)}${account.current || !identifier ? '' : ` of ${by}`}?`,
        description: `A command asked to delete ${siteLabel(identifier, owner)}${account.current ? '' : `, signed by ${by}`} (${manifestPaths(manifest).size} files, published ${date(manifest.created_at)}) at ${gatewayUrl(pubkey, identifier)}. Relays and gateways that honor deletion requests stop serving it; others may keep it.`,
        action: 'Delete',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const event = await call(signer.signEvent(buildDeletion(pubkey, identifier, manifest)));
      const answers = await relays.broadcast(event, targets);
      if (!answers.some((a) => a.ok)) throw new CommandError(`No relay took the deletion\n${relaySummary(answers)}`);
      const remembered = folders();
      delete remembered[`${pubkey}:${identifier ?? ''}`];
      try {
        localStorage.setItem(FOLDERS_KEY, JSON.stringify(remembered));
      } catch {
        // Only means the next publish there doesn't ask.
      }
      return { data: { event, relays: answers }, text: `Asked for ${siteLabel(identifier, owner)} to be deleted\n${relaySummary(answers)}` };
    }),
  ],
};

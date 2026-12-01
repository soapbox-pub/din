import {
  getServersBridge,
  serverOrigin,
  serverStateLabel,
  type CatalogApp,
  type ServerInfo,
  type ServersBridge,
  type ServerStats,
  type StoreInfo,
} from '@/lib/servers';
import { resolvePath } from './parse';
import { CommandError, type Area, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din servers`: Servers (electron/servers.mts), Umbrel apps run by rootless
 * Podman under the user's systemd, from app stores or folders of the user's
 * own, as the Servers app shows and changes them: the same bridge, the same
 * checks.
 */

const servers = () => need(getServersBridge(), 'Servers');

/** Podman and docker-compose working, or why they aren't. */
async function ready(): Promise<ServersBridge> {
  const bridge = servers();
  const status = await call(bridge.status());
  if (status.problem) throw new CommandError(`Podman doesn’t work here: ${status.problem}`);
  if (!status.available) {
    throw new CommandError(
      status.optionalFeature
        ? `Servers need ${status.missing.join(' and ')}: install Linux containers (din features install containers)`
        : `Servers need ${status.missing.join(' and ')}`,
    );
  }
  return bridge;
}

async function target(bridge: ServersBridge, query: string): Promise<ServerInfo> {
  const list = await call(bridge.list());
  return pick(list, query, (s) => [s.id, s.name, s.app], 'server');
}

const SERVER: Param = { name: 'server', type: 'string', positional: true, help: 'Its id (din servers list), or its name' };

function summary(s: ServerInfo): string {
  const update = s.source?.updateAvailable ? `update to ${s.source.latest}` : '';
  return [s.id, s.name, serverStateLabel(s), s.url ?? '', update].filter(Boolean).join('\t');
}

function describe(s: ServerInfo): string {
  const src = s.source;
  const lines = [
    `${s.name} (${s.id})${s.version ? `, version ${s.version}` : ''}`,
    s.tagline ?? '',
    serverStateLabel(s),
    s.error ? `Error: ${s.error}` : '',
    s.url ? `Open at: ${s.url}${s.web === false ? ' (not answering yet)' : ''}` : 'It has no web page',
    s.credentials ? `Sign in with: ${[s.credentials.username, s.credentials.password].filter(Boolean).join(' / ')}` : '',
    serverOrigin(s) + (src ? `: ${src.app}, ${src.store}` : ''),
    src?.updateAvailable ? `Update available: ${src.version ?? '?'} → ${src.latest}${src.modified ? ' (its files were changed since; updating replaces them)' : ''}` : '',
    src && !src.detached && !src.updateAvailable && src.latest === null ? 'Its store no longer has it' : '',
    src?.modified && !src.updateAvailable ? 'Its files were changed since it was installed' : '',
    `Folder: ${s.dir}`,
    s.dependencies.length ? `Needs: ${s.dependencies.join(', ')}` : '',
    `Starts with the computer: ${s.autostart ? 'yes' : 'no'}`,
    'Reachable: from this computer only',
    s.risks.length ? `${s.approved ? 'Approved' : 'Needs approval (din servers approve)'}:\n${s.risks.map((r) => `  ${r}`).join('\n')}` : '',
    s.containers.length
      ? `Containers:\n${s.containers.map((c) => `  ${c.service}\t${c.name}\t${c.status}\t${c.image}`).join('\n')}`
      : s.services.length
        ? `Services: ${s.services.join(', ')}`
        : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function appLine(a: CatalogApp): string {
  return [`${a.storeId}/${a.id}`, a.name, a.tagline ?? '', a.installed.length ? `installed: ${a.installed.join(', ')}` : ''].filter(Boolean).join('\t');
}

function describeApp(a: CatalogApp): string {
  return [
    `${a.name} (${a.id})${a.version ? `, version ${a.version}` : ''}`,
    a.tagline ?? '',
    `From ${a.storeName} (${a.store})`,
    a.category ? `Category: ${a.category}` : '',
    a.developer ? `By ${a.developer}` : '',
    a.website ? `Website: ${a.website}` : '',
    a.dependencies.length ? `Needs: ${a.dependencies.join(', ')}` : '',
    a.installed.length ? `Installed as: ${a.installed.join(', ')}${a.copies ? ' (it can be installed again: --copy)' : ''}` : '',
    a.copies ? '' : 'Only one copy of it can run on a computer',
    a.defaultUsername || a.defaultPassword ? `Signs in with: ${[a.defaultUsername, a.defaultPassword].filter(Boolean).join(' / ')}` : '',
    a.description ? `\n${a.description}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function storeLine(s: StoreInfo): string {
  const state = s.error ?? (s.fetching ? 'fetching…' : s.fetchedAt ? `${s.apps} apps` : 'not fetched yet');
  return [s.id ?? '?', s.name, s.url, state].join('\t');
}

/** An app in the stores: `store-id/app-id`, or an app's id or name. */
function findApp(apps: CatalogApp[], query: string): CatalogApp {
  const slash = query.indexOf('/');
  if (slash > 0 && !query.includes('://')) {
    const [storeId, id] = [query.slice(0, slash), query.slice(slash + 1)];
    const found = apps.find((a) => a.storeId === storeId && a.id === id);
    if (found) return found;
  }
  return pick(apps, query, (a) => [a.id, a.name], 'app');
}

function formatBytes(bytes: number): string {
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} kB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

function statsText(list: ServerStats[]): string {
  if (!list.length) return 'Nothing of it is running';
  return list.map((s) => `${s.service}\tCPU ${s.cpuPercent.toFixed(1)}%\tmemory ${formatBytes(s.memoryBytes)}\tnet ↓ ${formatBytes(s.netInBytes)} ↑ ${formatBytes(s.netOutBytes)}`).join('\n');
}

function parseOnOff(value: string, key: string): boolean {
  if (/^(on|yes|true|1)$/i.test(value)) return true;
  if (/^(off|no|false|0)$/i.test(value)) return false;
  throw new CommandError(`${key} is on or off`, 'usage');
}

function started(s: ServerInfo, verb: string): string {
  if (s.risks.length && !s.approved) return `${verb} ${s.name} as ${s.id}. It needs your approval to start:\n${s.risks.map((r) => `  ${r}`).join('\n')}\n(din servers approve ${s.id})`;
  if (s.error) return `${verb} ${s.name} as ${s.id}, but: ${s.error}`;
  return `${verb} ${s.name} as ${s.id}; it’s being brought up (din servers show ${s.id})${s.url ? `, then it’s at ${s.url}` : ''}`;
}

const SET_KEYS = ['name', 'autostart'] as const;
type SetKey = (typeof SET_KEYS)[number];

export const serversArea: Area = {
  name: 'servers',
  summary: 'Servers: Umbrel apps that keep running on this computer, installed from app stores (Umbrel’s, and any added) or run from a folder of your own, by rootless Podman',
  commands: [
    command('servers', 'status', 'Whether servers can run here, where they’re kept, and whether they run with nobody signed in', [], async () => {
      const status = await call(servers().status());
      const lines = [
        status.available ? 'Servers can run here' : status.problem ? `Podman doesn’t work here: ${status.problem}` : `Missing: ${status.missing.join(', ')}`,
        `Kept in ${status.dir}`,
        `Run with nobody signed in: ${status.linger ? 'yes' : 'no'}`,
        'A laptop keeps them running with its lid closed only if din power lid says so',
      ];
      return { data: status, text: lines.join('\n') };
    }),
    command('servers', 'list', 'The servers: id, name, what each is doing, where to open it, and updates waiting', [], async () => {
      const list = await call((await ready()).list());
      return { data: list, text: list.length ? list.map(summary).join('\n') : 'No servers' };
    }),
    command('servers', 'show', 'Everything about a server: its state, where to open it, its sign-in, where it came from, its containers and what it needed approving', [SERVER], async (args) => {
      const s = await target(await ready(), args.string('server'));
      return { data: s, text: describe(s) };
    }),
    command('servers', 'search', 'Search the app stores’ apps, by name, tagline, category and description (all of them without a query)', [
      { name: 'query', type: 'string', positional: true, optional: true, help: 'What to look for, like “photos” or “bitcoin”' },
      { name: 'refresh', type: 'boolean', optional: true, help: 'Fetch the stores first' },
    ], async (args) => {
      const { apps } = await call((await ready()).catalog(args.optBool('refresh') ?? false));
      const q = args.optString('query')?.toLowerCase();
      const found = q ? apps.filter((a) => [a.id, a.name, a.tagline, a.category, a.description].some((f) => f?.toLowerCase().includes(q))) : apps;
      return { data: found, text: found.length ? found.map(appLine).join('\n') : 'No apps match' };
    }),
    command('servers', 'app', 'An app in the stores: what it is, where it’s from, what it needs, and whether it’s installed', [
      { name: 'app', type: 'string', positional: true, help: 'store-id/app-id, or its id or name' },
    ], async (args) => {
      const { apps } = await call((await ready()).catalog());
      const a = findApp(apps, args.string('app'));
      return { data: a, text: describeApp(a) };
    }),
    command('servers', 'install', 'Install an app from a store as a server and bring it up (unless what it asks for needs approving)', [
      { name: 'app', type: 'string', positional: true, help: 'store-id/app-id, or its id or name (din servers search)' },
      { name: 'copy', type: 'boolean', optional: true, help: 'Install another copy of an app that’s installed already' },
      { name: 'name', type: 'string', optional: true, help: 'A name of its own' },
      { name: 'autostart', type: 'boolean', optional: true, help: 'Start it with the computer (the default; --no-autostart)' },
    ], async (args) => {
      const bridge = await ready();
      const { apps } = await call(bridge.catalog());
      const a = findApp(apps, args.string('app'));
      const s = await call(bridge.install({ store: a.store, app: a.id, copy: args.optBool('copy'), name: args.optString('name'), autostart: args.optBool('autostart') }));
      return { data: s, text: started(s, 'Installed') };
    }),
    command('servers', 'add', 'Run a folder of your own as a server, where it is: an Umbrel app, with umbrel-app.yml beside its docker-compose.yml', [
      { name: 'folder', type: 'path', positional: true, help: 'The app’s folder' },
      { name: 'name', type: 'string', optional: true, help: 'A name of its own, rather than its manifest’s' },
      { name: 'autostart', type: 'boolean', optional: true, help: 'Start it with the computer (the default; --no-autostart)' },
    ], async (args, ctx) => {
      const s = await call((await ready()).addFolder({ path: resolvePath(args.string('folder'), ctx.cwd), name: args.optString('name'), autostart: args.optBool('autostart') }));
      return { data: s, text: started(s, 'Added') };
    }),
    command('servers', 'update', 'Update a server: to its store’s new version (its files replaced, never data/), or, for one that’s current or not from a store, its images pulled again', [
      SERVER,
      { name: 'replace-changes', type: 'boolean', optional: true, help: 'Replace its files with the store’s even if they were changed since it was installed' },
    ], async (args) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const next = await call(bridge.update(s.id, { replaceChanges: args.optBool('replace-changes') }));
      const to = s.source?.updateAvailable ? ` to ${s.source.latest}` : '';
      return { data: next, text: `Updating ${next.name}${to} (din servers show ${next.id} says when it’s done)` };
    }),
    command('servers', 'detach', 'Unlink a server from its store, so only you change it: it gets no more updates from there', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.detach((await target(bridge, args.string('server'))).id));
      return { data: s, text: `${s.name} is detached from ${s.source?.storeName ?? 'its store'}` };
    }),
    command('servers', 'start', 'Bring a server up (it starts with the computer unless that’s off)', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.start((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Starting ${s.name}` };
    }),
    command('servers', 'stop', 'Take a server down (it still starts with the computer unless that’s off)', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.stop((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Stopping ${s.name}` };
    }),
    command('servers', 'restart', 'Take a server down and bring it up again, its environment and compose file written again', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.restart((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Restarting ${s.name}` };
    }),
    command('servers', 'logs', 'What a server’s containers have said, the newest last', [
      SERVER,
      { name: 'service', type: 'string', optional: true, help: 'Only this service’s' },
      { name: 'tail', type: 'integer', optional: true, min: 1, max: 5000, help: 'How many lines (200)' },
    ], async (args) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const text = await call(bridge.logs(s.id, { service: args.optString('service'), tail: args.optNumber('tail') }));
      return { data: { logs: text }, text: text.trim() || 'Nothing yet' };
    }),
    command('servers', 'stats', 'What a server’s running containers use: CPU, memory and network', [SERVER], async (args) => {
      const bridge = await ready();
      const list = await call(bridge.stats((await target(bridge, args.string('server'))).id));
      return { data: list, text: statsText(list) };
    }),
    command('servers', 'approve', 'Allow what a server’s compose file asks for that servers don’t get unasked: privileges, the host’s network, folders outside its own (asks on screen first)', [SERVER], async (args, ctx) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      if (!s.risks.length) return { data: s, text: `${s.name} doesn’t need approving` };
      if (s.approved) return { data: s, text: `${s.name} is approved as it is` };
      const ok = await ctx.confirm({
        title: `Let “${s.name}” run with more access?`,
        description: `A command asked to allow what its compose file asks for. ${s.risks.join('. ')}. It can then reach more of this computer than a server does by itself.`,
        action: 'Allow',
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const next = await call(bridge.approve(s.id));
      return { data: next, text: `Approved ${next.name} (din servers start ${next.id})` };
    }),
    command('servers', 'set', 'Change a server: its name, or whether it starts with the computer', [
      SERVER,
      { name: 'key', type: 'string', positional: true, choices: SET_KEYS, help: 'What to change' },
      { name: 'value', type: 'string', positional: true, help: 'Its value: a name (empty for its app’s), or on/off' },
    ], async (args) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const key = args.string('key') as SetKey;
      const value = args.string('value');
      const next = await call(bridge.configure(s.id, key === 'name' ? { name: value } : { autostart: parseOnOff(value, key) }));
      return { data: next, text: describe(next) };
    }),
    command('servers', 'open', 'Open a server’s page in the browser', [SERVER], async (args, ctx) => {
      const s = await target(await ready(), args.string('server'));
      if (!s.url) throw new CommandError(`${s.name} has no web page`);
      ctx.openUrl(s.url);
      return { data: { url: s.url }, text: `Opened ${s.url}` };
    }),
    command('servers', 'remove', 'Remove a server: its containers go, and its folder to the Trash (a folder of your own stays where it is; asks on screen first)', [SERVER], async (args, ctx) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const ok = await ctx.confirm({
        title: `Remove “${s.name}”?`,
        description: s.local
          ? `A command asked to remove this server. Its containers are deleted; its folder, ${s.dir}, stays where it is.`
          : 'A command asked to remove this server. Its containers and their volumes are deleted, and its folder, with what it keeps in data/, goes to the Trash.',
        action: 'Remove',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(bridge.remove(s.id));
      return { data: { removed: s.id }, text: s.local ? `Removed ${s.name}; its folder is where it was` : `Removed ${s.name}; its folder is in the Trash` };
    }),
    command('servers', 'stores', 'The app stores servers are installed from: Umbrel’s own, and any added', [], async () => {
      const list = await call(servers().stores());
      return { data: list, text: list.map(storeLine).join('\n') };
    }),
    command('servers', 'add-store', 'Add an app store: a git repository in Umbrel’s format (with umbrel-app-store.yml), by its https:// or nostr:// address (asks on screen first)', [
      { name: 'url', type: 'string', positional: true, help: 'Its address, like https://github.com/owner/repo.git or nostr://npub…/relay/repo' },
    ], async (args, ctx) => {
      const url = args.string('url');
      const bridge = await ready();
      // Trust given away: whoever runs the store chooses the programs its
      // apps run here, and nobody reviews a community store's as Umbrel
      // reviews its own.
      const ok = await ctx.confirm({
        title: 'Add this app store?',
        description: `A command asked to add ${url} to the stores servers are installed from. Whoever runs it decides what its apps are and what they run on this computer when you install one, and nobody checks them as Umbrel checks its own store’s.`,
        action: 'Add Store',
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const list = await call(bridge.addStore(url));
      const added = list[list.length - 1];
      return { data: list, text: `Added ${added.name} (${added.apps} apps)` };
    }),
    command('servers', 'remove-store', 'Remove an app store (servers installed from it stay, and get no more updates)', [
      { name: 'store', type: 'string', positional: true, help: 'Its id, name or address (din servers stores)' },
    ], async (args) => {
      const bridge = await ready();
      const store = pick(await call(bridge.stores()), args.string('store'), (s) => [s.url, s.id, s.name], 'store');
      await call(bridge.removeStore(store.url));
      return { data: { removed: store.url }, text: `Removed ${store.name}` };
    }),
    command('servers', 'refresh', 'Fetch the app stores again now, for new apps and updates', [], async () => {
      const { stores, apps } = await call((await ready()).catalog(true));
      return { data: stores, text: `${apps.length} apps\n${stores.map(storeLine).join('\n')}` };
    }),
  ],
};

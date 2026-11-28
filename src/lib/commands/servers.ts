import { getFsBridge } from '@/lib/fs';
import {
  getServersBridge,
  serverStateLabel,
  type ServerEntry,
  type ServerInfo,
  type ServersBridge,
  type ServerStats,
} from '@/lib/servers';
import { resolvePath } from './parse';
import { CommandError, type Area, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din servers`: Servers (electron/servers.mts), compose projects in
 * ~/Servers that rootless Podman runs under the user's systemd, as the
 * Servers app shows and changes them: the same bridge, the same checks.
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
  return pick(list, query, (s) => [s.id, s.config.name], 'server');
}

const SERVER: Param = { name: 'server', type: 'string', positional: true, help: 'By its folder’s name in ~/Servers, or its name' };

function summary(s: ServerInfo): string {
  return [s.id, serverStateLabel(s), s.config.name, s.url ?? ''].filter(Boolean).join('\t');
}

function describe(s: ServerInfo): string {
  const lines = [
    `${s.config.name} (${s.id})`,
    s.config.description,
    serverStateLabel(s),
    s.error ? `Error: ${s.error}` : '',
    `Folder: ${s.dir}`,
    s.url ? `Way in: ${s.url}${s.lanUrl ? `, and ${s.lanUrl} on the network` : ''}` : 'Way in: none (din servers set … entry <service>:<port>)',
    `Starts with the computer: ${s.config.autostart ? 'yes' : 'no'}`,
    `Reachable: ${s.config.network === 'lan' ? 'on the network' : 'from this computer only'}`,
    s.risks.length ? `${s.approved ? 'Approved' : 'Needs approval (din servers approve)'}:\n${s.risks.map((r) => `  ${r}`).join('\n')}` : '',
    s.containers.length
      ? `Containers:\n${s.containers.map((c) => `  ${c.service}\t${c.name}\t${c.status}\t${c.image}`).join('\n')}`
      : `Services: ${s.services.join(', ') || 'none'}`,
  ];
  return lines.filter(Boolean).join('\n');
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

/** `web:8080`, `web:8080/admin`: a service, the port it serves on inside its container, and a path. */
function parseEntry(value: string, web: boolean): ServerEntry {
  const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*):(\d{1,5})(\/.*)?$/.exec(value.trim());
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new CommandError('A way in is a service and its port in the container, like web:8080 or web:8080/admin', 'usage');
  return { service: m[1], port: Number(m[2]), web, ...(m[3] && m[3] !== '/' ? { path: m[3] } : {}) };
}

function parseOnOff(value: string, key: string): boolean {
  if (/^(on|yes|true|1)$/i.test(value)) return true;
  if (/^(off|no|false|0)$/i.test(value)) return false;
  throw new CommandError(`${key} is on or off`, 'usage');
}

const SET_KEYS = ['name', 'description', 'autostart', 'network', 'entry', 'web'] as const;
type SetKey = (typeof SET_KEYS)[number];

export const serversArea: Area = {
  name: 'servers',
  summary: 'Servers: services that keep running on this computer, each a compose project in ~/Servers, by rootless Podman',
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
    command('servers', 'list', 'The servers: folder, what each is doing, its name and its way in', [], async () => {
      const list = await call((await ready()).list());
      return { data: list, text: list.length ? list.map(summary).join('\n') : 'No servers' };
    }),
    command('servers', 'show', 'Everything about a server: its state, way in, containers and what it needed approving', [SERVER], async (args) => {
      const s = await target(await ready(), args.string('server'));
      return { data: s, text: describe(s) };
    }),
    command('servers', 'create', 'Make a server and start it: from one image (--image), or a compose file (--compose); a folder in ~/Servers with a compose.yaml is one already (din servers start)', [
      { name: 'name', type: 'string', positional: true, help: 'What it’s called, like “Nextcloud”; its folder is named after it' },
      { name: 'image', type: 'string', optional: true, help: 'An image to run, like docker.io/jellyfin/jellyfin:latest' },
      { name: 'port', type: 'integer', optional: true, min: 1, max: 65535, help: 'With --image: the port it serves on inside its container, its way in' },
      { name: 'keep', type: 'string', optional: true, help: 'With --image: folders in the container kept in its data/ folder, by commas: /config,/cache' },
      { name: 'compose', type: 'path', optional: true, help: 'A compose file to copy in as its compose.yaml (paths in it are from its new folder)' },
      { name: 'entry', type: 'string', optional: true, help: 'With --compose: its way in, a service and its port in the container: web:8080, or web:8080/admin' },
      { name: 'web', type: 'boolean', optional: true, help: 'Whether its way in is a web page (the default), or another protocol (--no-web)' },
      { name: 'description', type: 'string', optional: true, help: 'What it is, in a line' },
      { name: 'autostart', type: 'boolean', optional: true, help: 'Start it with the computer (the default; --no-autostart)' },
    ], async (args, ctx) => {
      const bridge = await ready();
      const name = args.string('name');
      const image = args.optString('image');
      const composePath = args.optString('compose');
      if (!!image === !!composePath) throw new CommandError('Give it an --image or a --compose file', 'usage');
      const web = args.optBool('web') !== false;
      const common = { name, description: args.optString('description'), autostart: args.optBool('autostart') };
      let created: ServerInfo;
      if (image) {
        const keep = args.optString('keep')?.split(',').map((v) => v.trim()).filter(Boolean);
        created = await call(bridge.create({ ...common, image, port: args.optNumber('port'), web, volumes: keep }));
      } else {
        const file = resolvePath(composePath!, ctx.cwd);
        const fsBridge = need(getFsBridge(), 'Reading files');
        const read = await call(fsBridge.readFile(file, 256 * 1024));
        if (read.truncated) throw new CommandError('That compose file is too big');
        const compose = new TextDecoder().decode(read.data);
        const entry = args.optString('entry');
        created = await call(bridge.create({ ...common, compose, entry: entry ? parseEntry(entry, web) : undefined }));
      }
      const needs = created.risks.length && !created.approved;
      return {
        data: created,
        text: needs
          ? `Made ${created.config.name} in ${created.dir}. It needs your approval to start:\n${created.risks.map((r) => `  ${r}`).join('\n')}\n(din servers approve ${created.id})`
          : `Made ${created.config.name} in ${created.dir}, starting${created.url ? `: ${created.url}` : ''}`,
      };
    }),
    command('servers', 'start', 'Bring a server up, and keep it up: it starts with the computer unless that’s off', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.start((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Starting ${s.config.name}${s.url ? `: ${s.url}` : ''}` };
    }),
    command('servers', 'stop', 'Take a server down (it still starts with the computer unless that’s off)', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.stop((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Stopping ${s.config.name}` };
    }),
    command('servers', 'restart', 'Take a server down and bring it up again', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.restart((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Restarting ${s.config.name}` };
    }),
    command('servers', 'update', 'Pull a server’s images again, rebuild what it builds, and recreate what changed', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.update((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Updating ${s.config.name} (din servers show ${s.id} says when it’s done)` };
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
      if (!s.risks.length) return { data: s, text: `${s.config.name} doesn’t need approving` };
      if (s.approved) return { data: s, text: `${s.config.name} is approved as it is` };
      const ok = await ctx.confirm({
        title: `Let “${s.config.name}” run with more access?`,
        description: `A command asked to allow what its compose file asks for. ${s.risks.join('. ')}. It can then reach more of this computer than a server does by itself.`,
        action: 'Allow',
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const next = await call(bridge.approve(s.id));
      return { data: next, text: `Approved ${next.config.name} (din servers start ${next.id})` };
    }),
    command('servers', 'set', 'Change a server: its name, description, whether it starts with the computer, its way in (service:port[/path]), whether that’s a web page, or the network (lan lets other devices reach it, asks on screen first)', [
      SERVER,
      { name: 'key', type: 'string', positional: true, choices: SET_KEYS, help: 'What to change' },
      { name: 'value', type: 'string', positional: true, help: 'Its value: text, on/off, local/lan, service:port[/path] (or none)' },
    ], async (args, ctx) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const key = args.string('key') as SetKey;
      const value = args.string('value');
      let patch: Parameters<ServersBridge['configure']>[1];
      switch (key) {
        case 'name':
          patch = { name: value };
          break;
        case 'description':
          patch = { description: value };
          break;
        case 'autostart':
          patch = { autostart: parseOnOff(value, key) };
          break;
        case 'web':
          if (!s.config.entry) throw new CommandError('It has no way in yet (din servers set … entry <service>:<port>)');
          patch = { entry: { ...s.config.entry, web: parseOnOff(value, key) } };
          break;
        case 'entry':
          patch = { entry: /^none$/i.test(value) ? null : parseEntry(value, s.config.entry?.web ?? true) };
          break;
        case 'network': {
          if (value !== 'local' && value !== 'lan') throw new CommandError('The network is local (this computer) or lan (other devices too)', 'usage');
          if (value === 'lan' && s.config.network !== 'lan') {
            const ok = await ctx.confirm({
              title: `Let other devices reach “${s.config.name}”?`,
              description: 'Its way in is opened to your network, and let through the firewall. Anything on the network can then reach it, and so can the internet if this computer is reachable from it.',
              action: 'Allow',
            });
            if (!ok) throw new CommandError('You didn’t allow it');
          }
          patch = { network: value };
          break;
        }
      }
      const next = await call(bridge.configure(s.id, patch));
      return { data: next, text: describe(next) };
    }),
    command('servers', 'secret', 'Put a random secret in a server’s .env under a name (unless it has one), for its compose file to use as ${NAME}', [
      SERVER,
      { name: 'name', type: 'string', positional: true, help: 'The variable’s name, like DB_PASSWORD' },
    ], async (args) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const name = args.string('name');
      const made = await call(bridge.secret(s.id, name));
      return { data: { made }, text: made ? `${name} is in ${s.dir}/.env` : `${s.config.name} has ${name} already` };
    }),
    command('servers', 'open', 'Open a server’s way in: its web page in the browser', [SERVER], async (args, ctx) => {
      const s = await target(await ready(), args.string('server'));
      if (!s.url) throw new CommandError(`${s.config.name} has no way in (din servers set ${s.id} entry <service>:<port>)`);
      if (!s.config.entry?.web) return { data: { url: s.url }, text: `${s.config.name} isn’t a web page: connect to ${s.url}` };
      ctx.openUrl(s.url);
      return { data: { url: s.url }, text: `Opened ${s.url}` };
    }),
    command('servers', 'remove', 'Take a server’s containers and volumes down for good and move its folder to the Trash (asks on screen first)', [SERVER], async (args, ctx) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const ok = await ctx.confirm({
        title: `Remove “${s.config.name}”?`,
        description: 'A command asked to remove this server. Its containers and their volumes are deleted, and its folder, with what it keeps in data/, goes to the Trash.',
        action: 'Remove',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(bridge.remove(s.id));
      return { data: { removed: s.id }, text: `Removed ${s.config.name}; its folder is in the Trash` };
    }),
  ],
};


import { getFsBridge } from '@/lib/fs';
import { getServersBridge, serverStateLabel, webPort, type ServerInfo, type ServerPort, type ServersBridge, type ServerStats } from '@/lib/servers';
import { resolvePath } from './parse';
import { CommandError, type Area, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din servers`: Servers (electron/servers.mts), compose projects in folders
 * of ~/Servers that rootless Podman runs under the user's systemd, as the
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
  return pick(list, query, (s) => [s.id, s.project], 'server');
}

const SERVER: Param = { name: 'server', type: 'string', positional: true, help: 'Its name: its folder’s in ~/Servers' };

function portLine(p: ServerPort): string {
  const where = p.url ?? `published by Podman when it runs`;
  const kind = p.web === true ? 'web page' : p.web === false ? 'not a web page' : p.protocol;
  return `${p.service}:${p.containerPort}\t${where}${p.lanUrl ? `, and ${p.lanUrl} on the network` : ''}\t(${kind})`;
}

function summary(s: ServerInfo): string {
  const shown = webPort(s) ?? s.ports.find((p) => p.url) ?? null;
  return [s.id, serverStateLabel(s), shown?.url ?? ''].filter(Boolean).join('\t');
}

function describe(s: ServerInfo): string {
  const lines = [
    s.id,
    serverStateLabel(s),
    s.error ? `Error: ${s.error}` : '',
    `Folder: ${s.dir}`,
    `Compose project: ${s.project}`,
    s.ports.length ? `Ports:\n${s.ports.map((p) => `  ${portLine(p)}`).join('\n')}` : 'Ports: none (its compose file publishes none)',
    `Starts with the computer: ${s.autostart ? 'yes' : 'no'}`,
    `Reachable: ${s.network === 'lan' ? 'from other devices on the network too' : 'from this computer only'}`,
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

function parseOnOff(value: string, key: string): boolean {
  if (/^(on|yes|true|1)$/i.test(value)) return true;
  if (/^(off|no|false|0)$/i.test(value)) return false;
  throw new CommandError(`${key} is on or off`, 'usage');
}

const SET_KEYS = ['name', 'autostart', 'network'] as const;
type SetKey = (typeof SET_KEYS)[number];

export const serversArea: Area = {
  name: 'servers',
  summary: 'Servers: services that keep running on this computer, each a folder in ~/Servers with a compose file, run by rootless Podman',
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
    command('servers', 'list', 'The servers: name, what each is doing, and where to open it', [], async () => {
      const list = await call((await ready()).list());
      return { data: list, text: list.length ? list.map(summary).join('\n') : 'No servers' };
    }),
    command('servers', 'show', 'Everything about a server: its state, ports, containers and what it needed approving', [SERVER], async (args) => {
      const s = await target(await ready(), args.string('server'));
      return { data: s, text: describe(s) };
    }),
    command('servers', 'create', 'Make a server and start it: from one image (--image), or a compose file (--compose). A folder in ~/Servers with a compose.yaml is one already (din servers start)', [
      { name: 'name', type: 'string', positional: true, help: 'Its name, which is its folder’s, like “Jellyfin”' },
      { name: 'image', type: 'string', optional: true, help: 'An image to run, like docker.io/jellyfin/jellyfin:latest' },
      { name: 'port', type: 'integer', optional: true, min: 1, max: 65535, help: 'With --image: the port it serves on inside its container, published on a free port here' },
      { name: 'keep', type: 'string', optional: true, help: 'With --image: folders in the container kept in its data/ folder, by commas: /config,/cache' },
      { name: 'compose', type: 'path', optional: true, help: 'A compose file to copy in as its compose.yaml (paths in it are from its new folder)' },
      { name: 'autostart', type: 'boolean', optional: true, help: 'Start it with the computer (the default; --no-autostart)' },
    ], async (args, ctx) => {
      const bridge = await ready();
      const name = args.string('name');
      const image = args.optString('image');
      const composePath = args.optString('compose');
      if (!!image === !!composePath) throw new CommandError('Give it an --image or a --compose file', 'usage');
      const autostart = args.optBool('autostart');
      let created: ServerInfo;
      if (image) {
        const keep = args.optString('keep')?.split(',').map((v) => v.trim()).filter(Boolean);
        created = await call(bridge.create({ name, image, port: args.optNumber('port'), volumes: keep, autostart }));
      } else {
        const file = resolvePath(composePath!, ctx.cwd);
        const read = await call(need(getFsBridge(), 'Reading files').readFile(file, 256 * 1024));
        if (read.truncated) throw new CommandError('That compose file is too big');
        created = await call(bridge.create({ name, compose: new TextDecoder().decode(read.data), autostart }));
      }
      const needs = created.risks.length && !created.approved;
      const at = created.ports.find((p) => p.url)?.url;
      return {
        data: created,
        text: needs
          ? `Made ${created.id} in ${created.dir}. It needs your approval to start:\n${created.risks.map((r) => `  ${r}`).join('\n')}\n(din servers approve ${JSON.stringify(created.id)})`
          : `Made ${created.id} in ${created.dir}, starting${at ? `: ${at}` : ''}`,
      };
    }),
    command('servers', 'start', 'Bring a server up (it starts with the computer unless that’s off)', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.start((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Starting ${s.id}` };
    }),
    command('servers', 'stop', 'Take a server down (it still starts with the computer unless that’s off)', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.stop((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Stopping ${s.id}` };
    }),
    command('servers', 'restart', 'Take a server down and bring it up again', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.restart((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Restarting ${s.id}` };
    }),
    command('servers', 'update', 'Pull a server’s images again, rebuild what it builds, and recreate what changed', [SERVER], async (args) => {
      const bridge = await ready();
      const s = await call(bridge.update((await target(bridge, args.string('server'))).id));
      return { data: s, text: `Updating ${s.id} (din servers show says when it’s done)` };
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
      if (!s.risks.length) return { data: s, text: `${s.id} doesn’t need approving` };
      if (s.approved) return { data: s, text: `${s.id} is approved as it is` };
      const ok = await ctx.confirm({
        title: `Let “${s.id}” run with more access?`,
        description: `A command asked to allow what its compose file asks for. ${s.risks.join('. ')}. It can then reach more of this computer than a server does by itself.`,
        action: 'Allow',
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      const next = await call(bridge.approve(s.id));
      return { data: next, text: `Approved ${next.id} (din servers start ${JSON.stringify(next.id)})` };
    }),
    command('servers', 'set', 'Change a server: its name (renames its folder), whether it starts with the computer, or the network (lan lets other devices reach its ports, asks on screen first)', [
      SERVER,
      { name: 'key', type: 'string', positional: true, choices: SET_KEYS, help: 'What to change' },
      { name: 'value', type: 'string', positional: true, help: 'Its value: a name, on/off, or local/lan' },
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
        case 'autostart':
          patch = { autostart: parseOnOff(value, key) };
          break;
        case 'network': {
          if (value !== 'local' && value !== 'lan') throw new CommandError('The network is local (this computer) or lan (other devices too)', 'usage');
          if (value === 'lan' && s.network !== 'lan') {
            const ok = await ctx.confirm({
              title: `Let other devices reach “${s.id}”?`,
              description: 'The ports its compose file publishes are opened to your network, and let through the firewall. Anything on the network can then reach them, and so can the internet if this computer is reachable from it.',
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
      return { data: { made }, text: made ? `${name} is in ${s.dir}/.env` : `${s.id} has ${name} already` };
    }),
    command('servers', 'open', 'Open a server in the browser: the first of its ports that’s a web page, or the one given', [
      SERVER,
      { name: 'port', type: 'integer', optional: true, min: 1, max: 65535, help: 'Its port here, or in its container' },
    ], async (args, ctx) => {
      const s = await target(await ready(), args.string('server'));
      const asked = args.optNumber('port');
      const port = asked ? s.ports.find((p) => p.hostPort === asked || p.containerPort === asked) : webPort(s);
      if (!port?.url) throw new CommandError(asked ? `${s.id} has no port ${asked} running` : `${s.id} has nothing running that answers as a web page`);
      if (port.web === false) return { data: { url: port.url }, text: `That isn’t a web page: connect to ${port.url}` };
      ctx.openUrl(port.url);
      return { data: { url: port.url }, text: `Opened ${port.url}` };
    }),
    command('servers', 'remove', 'Take a server’s containers and volumes down for good and move its folder to the Trash (asks on screen first)', [SERVER], async (args, ctx) => {
      const bridge = await ready();
      const s = await target(bridge, args.string('server'));
      const ok = await ctx.confirm({
        title: `Remove “${s.id}”?`,
        description: 'A command asked to remove this server. Its containers and their volumes are deleted, and its folder, with what it keeps in data/, goes to the Trash.',
        action: 'Remove',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(bridge.remove(s.id));
      return { data: { removed: s.id }, text: `Removed ${s.id}; its folder is in the Trash` };
    }),
  ],
};

import {
  defaultVmName,
  getVmsBridge,
  guessOs,
  OS_LABELS,
  vmDefaultsFor,
  type VmConfig,
  type VmInfo,
  type VmInstallerId,
  type VmOs,
  type VmPointerAction,
  type VmPortForward,
} from '@/lib/vms';
import { installStepText, installStepTime } from '@/shared/vmInstall';
import { CommandError, type Area, type Args, type Param } from './types';
import { call, command, need, pick } from './util';

/**
 * `din vms`: the Virtual Machines app's machines (electron/vms.mts), and
 * installing a system on a new one, as its gallery does, or making one for
 * any other system from its disc image, as its Other form does (the same
 * defaults and names, from src/lib/vms.ts); their settings, CD drive and
 * snapshots, as their Settings window does; and seeing and driving one as a
 * person at its window would (its screen, keyboard and pointer), or over
 * SSH where Din set that up (`din vms ssh`, which the din client runs
 * itself, with the terminal: electron/din-cli.mts).
 */

const vms = () => need(getVmsBridge(), 'Virtual machines');
const SYSTEMS: readonly VmInstallerId[] = ['windows', 'macos', 'ubuntu', 'fedora'];
const MACHINE: Param = { name: 'machine', type: 'string', positional: true, help: 'The machine, by name' };
const X: Param = { name: 'x', type: 'integer', positional: true, min: 0, help: 'Pixels from the left of its screenshot' };
const Y: Param = { name: 'y', type: 'integer', positional: true, min: 0, help: 'Pixels from the top of its screenshot' };
const SNAPSHOT: Param = { name: 'name', type: 'string', positional: true, help: 'The snapshot, by name' };
const OSES: readonly VmOs[] = ['windows', 'macos', 'linux', 'other'];

/** Hardware, as `create` and `set` both take it. */
const HARDWARE: Param[] = [
  { name: 'memory', type: 'number', optional: true, min: 0.5, help: 'Its memory, in GiB' },
  { name: 'cpus', type: 'integer', optional: true, min: 1, max: 256, help: 'How many processors it has' },
  { name: 'os', type: 'string', optional: true, choices: OSES, help: 'What’s on it, which picks its devices (Windows’ disk and network card, Linux’s virtio)' },
  { name: 'uefi', type: 'boolean', optional: true, help: 'Modern firmware; --no-uefi is a legacy BIOS, for older systems' },
  { name: 'secure-boot', type: 'boolean', optional: true, help: 'UEFI with Microsoft’s keys: starts only Windows, and Linux with shim' },
  { name: 'tpm', type: 'boolean', optional: true, help: 'A TPM 2.0, which Windows 11 needs' },
  { name: 'network', type: 'boolean', optional: true, help: 'Through this computer’s connection' },
  { name: 'sound', type: 'boolean', optional: true, help: 'Through this computer’s speakers and microphone' },
];

/** The hardware flags given, as a change to a machine's config. */
function hardwarePatch(args: Args): Partial<VmConfig> {
  const patch: Partial<VmConfig> = {};
  const memory = args.optNumber('memory');
  if (memory !== undefined) patch.memoryMiB = Math.round(memory * 1024);
  const cpus = args.optNumber('cpus');
  if (cpus !== undefined) patch.cpus = cpus;
  const os = args.optString('os');
  if (os !== undefined) patch.os = os as VmOs;
  const uefi = args.optBool('uefi');
  if (uefi !== undefined) patch.firmware = uefi ? 'uefi' : 'bios';
  const secureBoot = args.optBool('secure-boot');
  if (secureBoot !== undefined) patch.secureBoot = secureBoot;
  if (uefi === false) {
    if (secureBoot) throw new CommandError('Secure Boot needs UEFI');
    patch.secureBoot = false;
  }
  const tpm = args.optBool('tpm');
  if (tpm !== undefined) patch.tpm = tpm;
  const network = args.optBool('network');
  if (network !== undefined) patch.network = network;
  const sound = args.optBool('sound');
  if (sound !== undefined) patch.audio = sound;
  return patch;
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

function hardwareText(vm: VmInfo): string {
  const c = vm.config;
  const extras = [
    c.firmware === 'uefi' ? (c.secureBoot ? 'UEFI with Secure Boot' : 'UEFI') : 'BIOS',
    ...(c.tpm ? ['a TPM'] : []),
    ...(c.network ? [] : ['no network']),
  ];
  return `${OS_LABELS[c.os]}, ${c.memoryMiB / 1024} GiB, ${c.cpus} processors, ${Math.round(vm.diskSizeBytes / 1024 ** 3)} GB disk, ${extras.join(', ')}`;
}

async function machine(query: string): Promise<VmInfo> {
  return pick(await call(vms().list()), query, (vm) => [vm.id, vm.config.name], 'machine');
}

function describe(vm: VmInfo): string {
  const install = vm.install;
  if (!install) return vm.state;
  if (install.phase === 'downloading' && install.totalBytes) return `downloading ${Math.round((install.receivedBytes / install.totalBytes) * 100)}%`;
  if (install.phase === 'installing') {
    const time = installStepTime(install);
    return `installing ${Math.round(install.progress * 100)}%: ${installStepText(install)}${time ? ` (for ${time})` : ''}`;
  }
  if (install.phase === 'failed') return `couldn’t install: ${install.error ?? ''}`;
  return install.phase;
}

/** An argument as a POSIX shell reads it back. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

const forwardText = (f: VmPortForward) => `127.0.0.1:${f.host} → its ${f.guest}${f.protocol === 'udp' ? '/udp' : ''}`;

async function act(query: string, action: VmPointerAction): Promise<void> {
  await call(vms().pointer((await machine(query)).id, action));
}

export const vmsArea: Area = {
  name: 'vms',
  summary: 'Virtual machines: install a system, or make one for any other from its disc image; start and stop, see and drive one (screen, keys, pointer, SSH)',
  commands: [
    command('vms', 'list', 'The machines, and what each is doing', [], async () => {
      const list = await call(vms().list());
      return {
        data: list,
        text: list.length ? list.map((vm) => `${vm.config.name}\t${describe(vm)}`).join('\n') : 'No virtual machines',
      };
    }),
    command(
      'vms',
      'install',
      'A new machine with a system on it, downloaded and set up by itself, signed in to its account (and on macOS, Ubuntu and Fedora, reachable with din vms ssh)',
      [
        { name: 'system', type: 'string', positional: true, choices: SYSTEMS, help: 'What to install' },
        { name: 'iso', type: 'path', optional: true, help: 'Install from this disc image instead of downloading' },
        { name: 'name', type: 'string', optional: true, help: 'The machine’s name' },
        { name: 'memory', type: 'number', optional: true, min: 0.5, help: 'Its memory, in GiB (default: suited to it and this computer)' },
        { name: 'cpus', type: 'integer', optional: true, min: 1, max: 256, help: 'How many processors it has' },
        { name: 'disk', type: 'integer', optional: true, min: 8, max: 4096, help: 'Its disk, in GB' },
      ],
      async (args) => {
        const memory = args.optNumber('memory');
        const vm = await call(
          vms().install(args.string('system') as VmInstallerId, {
            iso: args.optString('iso'),
            name: args.optString('name'),
            memoryMiB: memory !== undefined ? Math.round(memory * 1024) : undefined,
            cpus: args.optNumber('cpus'),
            diskGiB: args.optNumber('disk'),
          }),
        );
        return { data: vm, text: `Installing on “${vm.config.name}”; din vms list shows how far along it is` };
      },
    ),
    command(
      'vms',
      'create',
      'A new machine for any other system, as Virtual Machines’ Other does: from a disc image it starts at once to install, which you then drive with shot, click, type and key; without one it’s empty, for din vms disc',
      [
        { name: 'iso', type: 'path', positional: true, optional: true, help: 'The installer’s disc image (.iso), in its CD drive' },
        { name: 'name', type: 'string', optional: true, help: 'The machine’s name (default: from the disc image’s, or its system’s)' },
        { name: 'disk', type: 'integer', optional: true, min: 1, max: 4096, help: 'Its disk, in GB; it takes up only what’s written to it' },
        ...HARDWARE,
        { name: 'start', type: 'boolean', optional: true, help: 'Start it once made (default: when it has a disc image); --no-start leaves it off' },
      ],
      async (args) => {
        const status = await call(vms().status());
        if (!status.available) throw new CommandError(`Virtual machines can’t run here: ${status.missing.join(', ')} missing`);
        const iso = args.optString('iso') ?? null;
        const patch = hardwarePatch(args);
        const os = patch.os ?? (iso ? guessOs(fileName(iso)) : 'other');
        const config = { ...vmDefaultsFor(os, status), ...patch };
        if (config.firmware !== 'uefi') config.secureBoot = false;
        if (config.secureBoot && !status.secureBoot) throw new CommandError('Secure Boot’s keys for the firmware aren’t installed; leave out --secure-boot');
        if (config.tpm && !status.tpm) throw new CommandError('swtpm isn’t installed, so it can’t have a TPM; leave out --tpm');
        const existing = await call(vms().list());
        const name = args.optString('name')?.trim() || defaultVmName(os, existing, iso ? fileName(iso) : null);
        const diskGiB = args.optNumber('disk') ?? config.diskGiB;
        const created = await call(vms().create({ ...config, diskGiB, name, cdrom: iso }));
        const start = args.optBool('start') ?? !!iso;
        if (start) await call(vms().start(created.id));
        const next = start
          ? iso
            ? `; it’s starting from ${fileName(iso)}: din vms shot “${name}” shows its screen`
            : '; it’s starting'
          : iso
            ? `; din vms start “${name}” boots ${fileName(iso)}`
            : `; din vms disc “${name}” <file.iso> puts an installer in, then din vms start “${name}”`;
        return { data: created, text: `Made “${created.config.name}” (${hardwareText(created)})${next}` };
      },
    ),
    command(
      'vms',
      'disc',
      'Put a disc image in a machine’s CD drive, at once if it’s running; an empty disk starts from it',
      [MACHINE, { name: 'iso', type: 'path', positional: true, help: 'The disc image' }],
      async (args) => {
        const vm = await machine(args.string('machine'));
        await call(vms().setCdrom(vm.id, args.string('iso')));
      },
    ),
    command('vms', 'eject', 'Take the disc out of a machine’s CD drive, as when its installer is done', [MACHINE], async (args) => {
      const vm = await machine(args.string('machine'));
      if (!vm.config.cdrom) throw new CommandError(`${vm.config.name}’s CD drive is empty`);
      await call(vms().setCdrom(vm.id, null));
    }),
    command(
      'vms',
      'resize',
      'Grow a machine’s disk (it can’t shrink); it has to be off, and its system then grows its partition into the room',
      [MACHINE, { name: 'size', type: 'integer', positional: true, min: 1, max: 4096, help: 'Its new size, in GB' }],
      async (args) => {
        const vm = await machine(args.string('machine'));
        await call(vms().resizeDisk(vm.id, args.number('size')));
      },
    ),
    command('vms', 'start', 'Turn a machine on', [MACHINE], async (args) => {
      await call(vms().start((await machine(args.string('machine'))).id));
    }),
    command(
      'vms',
      'stop',
      'Shut a machine down, as its power button does',
      [MACHINE, { name: 'force', type: 'boolean', optional: true, help: 'Pull the plug instead' }],
      async (args) => {
        const vm = await machine(args.string('machine'));
        await call(args.optBool('force') ? vms().forceStop(vm.id) : vms().shutdown(vm.id));
      },
    ),
    command('vms', 'reset', 'Restart a running machine at once, as its reset button does, losing what wasn’t saved', [MACHINE], async (args) => {
      await call(vms().reset((await machine(args.string('machine'))).id));
    }),
    command('vms', 'pause', 'Freeze a running machine where it is', [MACHINE], async (args) => {
      await call(vms().pause((await machine(args.string('machine'))).id));
    }),
    command('vms', 'resume', 'Carry on with a paused machine', [MACHINE], async (args) => {
      await call(vms().resume((await machine(args.string('machine'))).id));
    }),
    command(
      'vms',
      'set',
      'Change a machine’s settings, as its Settings window does; hardware changes take effect when it next starts',
      [
        MACHINE,
        ...HARDWARE,
        { name: 'gpu', type: 'string', optional: true, choices: ['on', 'off'], help: 'macOS: drawn on this computer’s GPU, or on QEMU’s display' },
        { name: 'name', type: 'string', optional: true, help: 'Rename it; it has to be off' },
      ],
      async (args) => {
        const vm = await machine(args.string('machine'));
        const patch = hardwarePatch(args);
        const gpu = args.optString('gpu');
        if (gpu !== undefined) {
          if ((patch.os ?? vm.config.os) !== 'macos') throw new CommandError('Graphics acceleration is for macOS machines');
          patch.gpu = gpu === 'on';
        }
        const name = args.optString('name')?.trim();
        if (name) patch.name = name;
        if (Object.keys(patch).length === 0) {
          throw new CommandError('Say what to change: --memory, --cpus, --os, --uefi, --secure-boot, --tpm, --network, --sound, --gpu or --name');
        }
        const saved = await call(vms().update(vm.id, patch));
        const c = saved.config;
        const pending = saved.changesPending ? ' (from its next start)' : '';
        const graphics = c.os === 'macos' ? `, drawn on ${c.gpu ? 'this computer’s GPU' : 'QEMU’s display'}` : '';
        return { data: saved, text: `${c.name}: ${hardwareText(saved)}${graphics}${pending}` };
      },
    ),
    command(
      'vms',
      'forward',
      'Forward a port on this computer (127.0.0.1 alone) to one in the machine, from its next start',
      [
        MACHINE,
        { name: 'host', type: 'integer', positional: true, min: 1, max: 65535, help: 'The port on this computer' },
        { name: 'guest', type: 'integer', positional: true, optional: true, min: 1, max: 65535, help: 'The port in the machine (default: the same)' },
        { name: 'udp', type: 'boolean', optional: true, help: 'UDP instead of TCP' },
      ],
      async (args) => {
        const vm = await machine(args.string('machine'));
        const forward: VmPortForward = {
          protocol: args.optBool('udp') ? 'udp' : 'tcp',
          host: args.number('host'),
          guest: args.has('guest') ? args.number('guest') : args.number('host'),
        };
        const all = await call(vms().list());
        const taken = all.find((other) => other.config.forwards.some((f) => f.host === forward.host && f.protocol === forward.protocol));
        if (taken) throw new CommandError(`${taken.config.name} already forwards port ${forward.host}`);
        const saved = await call(vms().update(vm.id, { forwards: [...vm.config.forwards, forward] }));
        const pending = saved.state !== 'stopped' ? ', from its next start' : '';
        return { data: saved.config.forwards, text: `${forwardText(forward)}${pending}` };
      },
    ),
    command(
      'vms',
      'unforward',
      'Stop forwarding a port to the machine, from its next start',
      [MACHINE, { name: 'host', type: 'integer', positional: true, min: 1, max: 65535, help: 'The port on this computer' }],
      async (args) => {
        const vm = await machine(args.string('machine'));
        const host = args.number('host');
        const forwards = vm.config.forwards.filter((f) => f.host !== host);
        if (forwards.length === vm.config.forwards.length) throw new CommandError(`${vm.config.name} doesn’t forward port ${host}`);
        await call(vms().update(vm.id, { forwards }));
      },
    ),
    command('vms', 'snapshots', 'A machine’s snapshots', [MACHINE], async (args) => {
      const list = await call(vms().snapshots((await machine(args.string('machine'))).id));
      return {
        data: list,
        text: list.length
          ? list.map((s) => `${s.name}\t${new Date(s.date).toLocaleString()}\t${s.stateBytes ? 'running' : 'off'}`).join('\n')
          : 'No snapshots',
      };
    }),
    command(
      'vms',
      'snapshot',
      'Save a machine as it is now, running or off (a Mac on the GPU only while off)',
      [MACHINE, SNAPSHOT],
      async (args) => {
        await call(vms().takeSnapshot((await machine(args.string('machine'))).id, args.string('name')));
      },
    ),
    command('vms', 'restore', 'Take a machine back to a snapshot, losing what’s changed since', [MACHINE, SNAPSHOT], async (args, ctx) => {
      const vm = await machine(args.string('machine'));
      const name = args.string('name');
      const ok = await ctx.confirm({
        title: `Go back to “${name}”?`,
        description: `What’s changed on “${vm.config.name}” since it was taken is lost.`,
        action: 'Go Back',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(vms().restoreSnapshot(vm.id, name));
    }),
    command('vms', 'delete-snapshot', 'Delete one of a machine’s snapshots', [MACHINE, SNAPSHOT], async (args, ctx) => {
      const vm = await machine(args.string('machine'));
      const name = args.string('name');
      const ok = await ctx.confirm({
        title: `Delete the snapshot “${name}”?`,
        description: `“${vm.config.name}” can’t go back to it afterwards.`,
        action: 'Delete',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(vms().deleteSnapshot(vm.id, name));
    }),
    command('vms', 'remove', 'Move a machine, its disk and snapshots to the Trash; it has to be off', [MACHINE], async (args, ctx) => {
      const vm = await machine(args.string('machine'));
      const ok = await ctx.confirm({
        title: `Move “${vm.config.name}” to the Trash?`,
        description: 'Its disk, its snapshots and everything on it go with it.',
        action: 'Move to Trash',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(vms().remove(vm.id));
    }),
    command(
      'vms',
      'shot',
      'Save a running machine’s screen as a PNG, and print where; its pixels are the points click, drag and scroll take',
      [MACHINE, { name: 'file', type: 'path', positional: true, optional: true, help: 'Where to save it (default: a file for the machine in the temporary folder)' }],
      async (args) => {
        const shot = await call(vms().screenshot((await machine(args.string('machine'))).id, args.optString('file')));
        return { data: shot, text: `${shot.path}\t${shot.width}×${shot.height}` };
      },
    ),
    command(
      'vms',
      'key',
      'Press keys on a running machine, a combination at a time: cmd+space, ctrl+alt+delete, return, esc, tab, f5, up, shift+tab (cmd is the Windows key on a PC; backspace is a Mac’s delete)',
      [MACHINE, { name: 'keys', type: 'string', positional: true, rest: true, help: 'The combinations, in turn' }],
      async (args) => {
        const keys = args.list('keys');
        if (keys.length === 0) throw new CommandError('Say which keys to press', 'usage');
        await call(vms().pressKeys((await machine(args.string('machine'))).id, keys));
      },
    ),
    command(
      'vms',
      'type',
      'Type text into a running machine, on its US keyboard (ASCII alone; \\n is return)',
      [MACHINE, { name: 'text', type: 'string', positional: true, rest: true, help: 'What to type (words are joined with spaces)' }],
      async (args) => {
        const text = args.list('text').join(' ').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        if (!text) throw new CommandError('Say what to type', 'usage');
        await call(vms().typeText((await machine(args.string('machine'))).id, text));
      },
    ),
    command(
      'vms',
      'click',
      'Click at a point of a running machine’s screen',
      [
        MACHINE, X, Y,
        { name: 'button', type: 'string', optional: true, choices: ['left', 'right', 'middle'], help: 'Which button (default: left)' },
        { name: 'double', type: 'boolean', optional: true, help: 'A double click' },
      ],
      async (args) => {
        await act(args.string('machine'), {
          kind: 'click',
          x: args.number('x'),
          y: args.number('y'),
          button: (args.optString('button') ?? 'left') as VmPointerAction['button'],
          count: args.optBool('double') ? 2 : 1,
        });
      },
    ),
    command('vms', 'move', 'Move a running machine’s pointer to a point, as hovering does', [MACHINE, X, Y], async (args) => {
      await act(args.string('machine'), { kind: 'move', x: args.number('x'), y: args.number('y') });
    }),
    command(
      'vms',
      'drag',
      'Drag with a running machine’s pointer, from one point to another',
      [
        MACHINE, X, Y,
        { name: 'to-x', type: 'integer', positional: true, min: 0, help: 'Where to let go, from the left' },
        { name: 'to-y', type: 'integer', positional: true, min: 0, help: 'Where to let go, from the top' },
      ],
      async (args) => {
        await act(args.string('machine'), { kind: 'drag', x: args.number('x'), y: args.number('y'), toX: args.number('to-x'), toY: args.number('to-y') });
      },
    ),
    command(
      'vms',
      'scroll',
      'Scroll a running machine’s screen at a point',
      [MACHINE, X, Y, { name: 'amount', type: 'integer', positional: true, min: -100, max: 100, help: 'Notches of the wheel: down when positive, up when negative' }],
      async (args) => {
        await act(args.string('machine'), { kind: 'scroll', x: args.number('x'), y: args.number('y'), amount: args.number('amount') });
      },
    ),
    command(
      'vms',
      'ssh',
      'Sign in to a running machine over SSH with Din’s key for it, or run a command there (after --); from a terminal it runs ssh, elsewhere it gives the command line',
      [MACHINE, { name: 'command', type: 'string', positional: true, rest: true, help: 'What to run there (after --), instead of a shell' }],
      async (args) => {
        const ssh = await call(vms().ssh((await machine(args.string('machine'))).id));
        const remote = args.list('command');
        const argv = remote.length ? [...ssh.argv, '--', ...remote] : ssh.argv;
        return { data: { ...ssh, argv }, text: argv.map(shellWord).join(' ') };
      },
    ),
    command('vms', 'cancel-install', 'Stop installing a machine’s system and throw the machine away', [MACHINE], async (args, ctx) => {
      const vm = await machine(args.string('machine'));
      const ok = await ctx.confirm({
        title: `Stop installing “${vm.config.name}”?`,
        description: 'The machine is thrown away. Nothing’s on it yet.',
        action: 'Stop and Throw Away',
        destructive: true,
      });
      if (!ok) throw new CommandError('You didn’t allow it');
      await call(vms().cancelInstall(vm.id));
    }),
  ],
};

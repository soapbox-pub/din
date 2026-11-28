// Virtual machines (din.system.vms, for the Virtual Machines app in
// src/apps/virtual-machines/), behind the `vms:*` channels.
//
// Plain QEMU with KVM, no libvirt: each machine is a folder in ~/VMs with its
// settings (vm.json), its disk (disk.qcow2), and for UEFI its firmware's
// variables (vars.qcow2, qcow2 so live snapshots can include them), for a
// TPM swtpm's state (tpm/), and for macOS its boot loader (opencore/). The
// folder is the whole machine, to copy or back up.
//
// A running machine is a qemu-system-x86_64 in a transient unit of the
// user's systemd (din-vm-<uuid>, and din-vm-<uuid>-tpm for its swtpm), so it
// inherits none of Electron's descriptors, with its sockets in $XDG_RUNTIME_DIR/din-vms/<uuid>/: QMP, which this
// module drives it over, VNC, which the app's console speaks (the bytes go
// to and from the app over its bridge port, since apps can't open sockets),
// swtpm's, and a pidfile. Machines keep running when the app closes, and
// when Din restarts this module finds them again by their pidfiles.
//
// Windows works out of the box: Windows machines get a SATA disk and an
// e1000e network card, which its installer has drivers for, Hyper-V
// enlightenments, a TPM 2.0 and Secure Boot with Microsoft's keys (OVMF's
// OVMF_VARS.ms.fd). Linux gets virtio, and the screen follows the window's
// size. macOS gets what a Mac would have: an Intel CPU (whatever the host's
// is), Apple's SMC (QEMU's applesmc), USB input, and OpenCore to start it
// from a FAT drive QEMU makes of opencore/. Where it can, a Mac is drawn on
// this computer's GPU: reims-vgpu's virtual GPU (os/reims-vgpu.nix, its own
// QEMU, DIN_QEMU_REIMS) turns its Metal into Vulkan, through kexts its
// OpenCore loads; elsewhere it gets QEMU's VGA, which it draws on the CPU.
// The clipboard is shared over QEMU's vdagent wherever the guest runs
// spice-vdagent.
//
// Snapshots are qcow2's internal ones: savevm/loadvm while running (which
// keep memory too), qemu-img while off. Types are src/lib/vms.ts. Runs as
// TypeScript directly via Node's native type stripping - erasable syntax
// only, like the rest of electron/.

import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ipcMain, nativeImage } from 'electron';
import { trash } from './files.mts';
import { canInstall } from './system-packages.mts';
import {
  account,
  download,
  forgetPartial,
  installer,
  INSTALLERS,
  INSTALLERS_DIR,
  MACOS_COMMAND,
  MACOS_FAILED,
  MACOS_FINISH_COMMAND,
  MACOS_FINISHED,
  MACOS_FINISHING,
  MACOS_GPU_SCREEN,
  MACOS_SCREEN,
  MACOS_STARTED,
  openCoreReady,
  prepareLinux,
  prepareMacos,
  prepareOpenCore,
  prepareRecoveryOpenCore,
  prepareWindows,
  pruneDownloads,
  syncOpenCore,
  WINDOWS_READY,
  type InstallBoot,
} from './vm-installers.mts';
import type {
  NewVm,
  VmPointerAction,
  VmScreenshot,
  VmSsh,
  VmConfig,
  VmInfo,
  VmInstall,
  VmInstallerId,
  VmInstallOptions,
  VmOs,
  VmPortForward,
  VmSnapshot,
  VmsStatus,
  VmState,
} from '../src/lib/vms.ts';

const run = promisify(execFile);

interface Deps {
  assertShellSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  sendToShell: (channel: string, payload?: unknown) => void;
}

let deps: Deps | null = null;

const VMS_DIR = path.join(os.homedir(), 'VMs');
const RUN_ROOT = path.join(process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `din-${process.getuid?.() ?? 0}`), 'din-vms');

const MAX_MEMORY_MIB = 1024 * 1024;
const MAX_DISK_GIB = 64 * 1024;
const SNAPSHOT_NAME = /^[^\s"\\][^"\\\n\r\t]{0,62}[^\s"\\]$|^[^\s"\\]$/;
const VM_NAME = /^[^/\0.][^/\0]{0,63}$/;
const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 8_000;
const QMP_HANDSHAKE_MS = 3_000;

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

interface Firmware {
  /** Secure Boot-capable code, which needs SMM. */
  code: string;
  /** Empty variables: Secure Boot off. */
  vars: string;
  /** Variables with Microsoft's keys enrolled: Secure Boot on. Null where there are none. */
  varsMs: string | null;
}

interface Tools {
  qemu: string | null;
  qemuImg: string | null;
  swtpm: string | null;
  firmware: Firmware | null;
  kvm: boolean;
  /**
   * QEMU with reims-vgpu's GPU (DIN_QEMU_REIMS, os/reims-vgpu.nix), for
   * macOS, and beside it its option ROM and the guest's kexts.
   */
  reims: { qemu: string; rom: string; kexts: string } | null;
}

/** reims-vgpu's QEMU and its share/reims-vgpu, as os/reims-vgpu.nix lays them out. */
function findReims(): Tools['reims'] {
  const qemu = existing(process.env.DIN_QEMU_REIMS);
  if (!qemu) return null;
  const share = path.join(path.dirname(path.dirname(fs.realpathSync(qemu))), 'share', 'reims-vgpu');
  const rom = existing(path.join(share, 'ReimsGraphics.rom'));
  const kexts = existing(path.join(share, 'kexts', 'set.toml')) ? path.join(share, 'kexts') : null;
  return rom && kexts ? { qemu, rom, kexts } : null;
}

/**
 * Why a Mac can't be drawn on this computer's GPU now, or null: reims-vgpu
 * needs its QEMU, a GPU with a render node, /dev/udmabuf (through which the
 * GPU uses the guest's own memory; systemd gives it to the seat's user),
 * and Linux 6.13 or later, before which KVM can't map the GPU's memory
 * into the guest and it hangs at boot.
 */
function gpuProblem(t: Tools): string | null {
  if (!t.reims) return 'Din’s GPU for Macs isn’t installed: update the Virtual machines feature in Settings → Optional Features.';
  const [major, minor] = os.release().split('.').map((n) => Number.parseInt(n, 10));
  if (major < 6 || (major === 6 && minor < 13)) return `It needs Linux 6.13 or later, and this computer runs ${os.release()}.`;
  let renderNode = false;
  try {
    renderNode = fs.readdirSync('/dev/dri').some((n) => n.startsWith('renderD'));
  } catch {
    // No DRM devices at all.
  }
  if (!renderNode) return 'This computer has no GPU Din can use for it.';
  try {
    fs.accessSync('/dev/udmabuf', fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return '/dev/udmabuf isn’t yours to open: load the udmabuf module, and give the seat’s user access to it.';
  }
  return null;
}

function which(command: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

function existing(file: string | undefined): string | null {
  return file && fs.existsSync(file) ? file : null;
}

/**
 * OVMF, as DinOS names it (DIN_OVMF, nixpkgs' OVMF.fd/FV) and as other
 * distros package it: Secure Boot-capable code, empty variables, and
 * variables with Microsoft's keys.
 */
function findFirmware(): Firmware | null {
  const candidates: [string, string, string, string | null][] = [
    ...(process.env.DIN_OVMF ? [[process.env.DIN_OVMF, 'OVMF_CODE.fd', 'OVMF_VARS.fd', 'OVMF_VARS.ms.fd'] as [string, string, string, string]] : []),
    ['/usr/share/OVMF', 'OVMF_CODE_4M.secboot.fd', 'OVMF_VARS_4M.fd', 'OVMF_VARS_4M.ms.fd'],
    ['/usr/share/edk2/ovmf', 'OVMF_CODE.secboot.fd', 'OVMF_VARS.fd', 'OVMF_VARS.secboot.fd'],
    ['/usr/share/edk2/x64', 'OVMF_CODE.secboot.4m.fd', 'OVMF_VARS.4m.fd', null],
    ['/usr/share/qemu', 'edk2-x86_64-secure-code.fd', 'edk2-i386-vars.fd', null],
  ];
  for (const [dir, code, vars, varsMs] of candidates) {
    const c = existing(path.join(dir, code));
    const v = existing(path.join(dir, vars));
    if (c && v) return { code: c, vars: v, varsMs: varsMs ? existing(path.join(dir, varsMs)) : null };
  }
  return null;
}

let tools: Tools | null = null;

function getTools(): Tools {
  if (tools) return tools;
  let kvm = false;
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    kvm = true;
  } catch {
    // No KVM, or not ours.
  }
  const found: Tools = {
    qemu: existing(process.env.DIN_QEMU) ?? which('qemu-system-x86_64'),
    qemuImg: existing(process.env.DIN_QEMU_IMG) ?? which('qemu-img'),
    swtpm: existing(process.env.DIN_SWTPM) ?? which('swtpm'),
    firmware: findFirmware(),
    kvm,
    reims: findReims(),
  };
  // Found once; missing things are looked for again, in case they're installed meanwhile.
  if (found.qemu && found.qemuImg && found.swtpm && found.firmware && found.kvm) tools = found;
  return found;
}

function status(): VmsStatus {
  const t = getTools();
  const missing: string[] = [];
  if (!t.qemu || !t.qemuImg) missing.push('QEMU');
  if (!t.kvm) missing.push('KVM (/dev/kvm)');
  return {
    available: missing.length === 0,
    missing,
    optionalFeature: (!t.qemu || !t.qemuImg) && (Boolean(process.env.DIN_FEATURES) || canInstall('vms')),
    secureBoot: !!t.firmware?.varsMs,
    tpm: !!t.swtpm,
    gpuProblem: gpuProblem(t),
    dir: VMS_DIR,
    hostMemoryMiB: Math.floor(os.totalmem() / 1024 / 1024),
    hostCpus: os.availableParallelism(),
    installers: Object.keys(INSTALLERS) as VmInstallerId[],
  };
}

function need<T>(tool: T | null, name: string): T {
  if (!tool) throw new Error(`${name} isn’t installed.`);
  return tool;
}

async function qemuImg(...args: string[]): Promise<string> {
  try {
    const { stdout } = await run(need(getTools().qemuImg, 'QEMU'), args, { maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr ? stderr.replace(/^qemu-img:\s*/, '') : String(error), { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Machines on disk
// ---------------------------------------------------------------------------

/** A system Din is installing on the machine, kept in vm.json so it carries on after a restart. */
interface StoredInstall {
  installer: VmInstallerId;
  label: string;
  /**
   * Getting the disc image ready, then the installer running in the
   * machine. macOS goes on: Apple's installer running from the disk by
   * itself until Setup Assistant shows ('apple'), then Din's script in
   * Recovery setting it up in Setup Assistant's place ('finish').
   */
  step: 'download' | 'install' | 'apple' | 'finish';
  /** When it got to that step (ms since the epoch), for how long it's been at it. */
  stepSince: number | null;
  /** A disc image of the user's to install from, instead of downloading. */
  iso: string | null;
  /** The download's name in ~/VMs/.installers, once it's known. */
  download: string | null;
  /** How the installer starts, while it runs. */
  boot: InstallBoot | null;
  error: string | null;
}

interface StoredConfig extends VmConfig {
  version: 1;
  /** Stable for the machine's life: QEMU's -uuid (Windows' activation keys to it) and its run directory. */
  uuid: string;
  created: number;
  install?: StoredInstall;
  /** macOS: the TSC's rate it was first started with, which QEMU needs to save it running (it tells macOS the TSC is invariant). */
  tscHz?: number;
  /**
   * The account Din signs in to over SSH with the machine's own key (sshKeyPath), set
   * up by Din's installer: Remote Login on, the key in its authorized_keys.
   */
  ssh?: { user: string };
}

const dirOf = (id: string) => path.join(VMS_DIR, id);

/**
 * Make ~/VMs, without copy-on-write on Btrfs: disks rewritten in small pieces
 * fragment and write several times over under it. Only files made after the
 * flag is set get it, so it's set every time, for a folder made before.
 * Compression, which home's files inherit, can't go with it, so it goes
 * first: Btrfs refuses both in one call.
 * Elsewhere chattr refuses, and nothing changes.
 */
async function makeVmsDir(): Promise<void> {
  await fsp.mkdir(VMS_DIR, { recursive: true });
  await run('chattr', ['-c', VMS_DIR])
    .then(() => run('chattr', ['+C', VMS_DIR]))
    .catch(() => {});
}
const configPath = (id: string) => path.join(dirOf(id), 'vm.json');
const diskPath = (id: string) => path.join(dirOf(id), 'disk.qcow2');
const varsPath = (id: string) => path.join(dirOf(id), 'vars.qcow2');
const tpmDir = (id: string) => path.join(dirOf(id), 'tpm');
const logPath = (id: string) => path.join(dirOf(id), 'qemu.log');
/** The installer's kernel and answer file, while it's being installed. */
const installDir = (id: string) => path.join(dirOf(id), 'install');
const openCoreDir = (id: string) => path.join(dirOf(id), 'opencore');
/** macOS's boot loader for starting Din's recovery image again, to finish setting it up. */
const recoveryOpenCoreDir = (id: string) => path.join(installDir(id), 'opencore');
const runDir = (config: StoredConfig) => path.join(RUN_ROOT, config.uuid);
/** The machine's SSH key, which only Din (and `din vms ssh`) uses; its .pub is in the guest. */
const sshDir = (id: string) => path.join(dirOf(id), 'ssh');
const sshKeyPath = (id: string) => path.join(sshDir(id), 'id_ed25519');
const SSH_USER = /^[a-z_][a-z0-9_-]{0,31}$/;

function requireId(id: unknown): string {
  if (typeof id !== 'string' || !VM_NAME.test(id) || !fs.existsSync(configPath(id))) throw new Error('No such virtual machine.');
  return id;
}

async function readConfig(id: string): Promise<StoredConfig> {
  const raw = JSON.parse(await fsp.readFile(configPath(id), 'utf8')) as Partial<StoredConfig>;
  // Its name is its folder's.
  const config = { ...cleanConfig(raw as Partial<VmConfig>, { name: id, os: 'other' }), name: id, version: 1, uuid: '', created: 0 } as StoredConfig;
  config.uuid = typeof raw.uuid === 'string' && /^[0-9a-f-]{36}$/.test(raw.uuid) ? raw.uuid : randomUUID();
  config.created = typeof raw.created === 'number' ? raw.created : Date.now();
  if (typeof raw.tscHz === 'number' && Number.isInteger(raw.tscHz) && raw.tscHz > 0) config.tscHz = raw.tscHz;
  if (typeof raw.ssh?.user === 'string' && SSH_USER.test(raw.ssh.user)) config.ssh = { user: raw.ssh.user };
  const install = cleanInstall(raw.install);
  if (install) config.install = install;
  if (config.uuid !== raw.uuid) await writeConfig(id, config);
  return config;
}

function cleanInstall(value: unknown): StoredInstall | null {
  const raw = (value ?? null) as Partial<StoredInstall> | null;
  if (!raw || typeof raw.installer !== 'string') return null;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  const boot = raw.boot as Partial<InstallBoot> | null | undefined;
  return {
    installer: raw.installer,
    label: str(raw.label) ?? '',
    step: raw.step === 'install' || raw.step === 'apple' || raw.step === 'finish' ? raw.step : 'download',
    stepSince: typeof raw.stepSince === 'number' && Number.isFinite(raw.stepSince) ? raw.stepSince : null,
    iso: cleanPath(raw.iso),
    download: str(raw.download),
    boot:
      boot &&
      [boot.seedDir, boot.seedLabel].every((v) => typeof v === 'string') &&
      [boot.kernel, boot.initrd, boot.append, boot.disk].every((v) => v === undefined || typeof v === 'string')
        ? (boot as InstallBoot)
        : null,
    error: str(raw.error),
  };
}

async function writeConfig(id: string, config: StoredConfig): Promise<void> {
  const file = configPath(id);
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(config, null, 2) + '\n');
  await fsp.rename(tmp, file);
}

function int(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(Math.max(value, min), max) : fallback;
}

function cleanForwards(value: unknown): VmPortForward[] {
  if (!Array.isArray(value)) return [];
  const forwards: VmPortForward[] = [];
  for (const f of value.slice(0, 64)) {
    const { protocol, host, guest } = (f ?? {}) as Partial<VmPortForward>;
    if (protocol !== 'tcp' && protocol !== 'udp') continue;
    if (!Number.isInteger(host) || !Number.isInteger(guest)) continue;
    if ((host as number) < 1 || (host as number) > 65535 || (guest as number) < 1 || (guest as number) > 65535) continue;
    forwards.push({ protocol, host: host as number, guest: guest as number });
  }
  return forwards;
}

function cleanPath(value: unknown): string | null {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) return null;
  return path.resolve(value);
}

/** A whole config from whatever was given, with `base` for what's missing. */
function cleanConfig(input: Partial<VmConfig>, base: Pick<VmConfig, 'name' | 'os'> & Partial<VmConfig>): VmConfig {
  const pick = <K extends keyof VmConfig>(key: K): unknown => (input[key] !== undefined ? input[key] : base[key]);
  const osValue = pick('os');
  const firmware = pick('firmware') === 'bios' ? 'bios' : 'uefi';
  return {
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 64) : base.name,
    os: osValue === 'windows' || osValue === 'macos' || osValue === 'linux' ? osValue : 'other',
    system: (['windows', 'macos', 'ubuntu', 'fedora'] as unknown[]).includes(pick('system')) ? (pick('system') as VmInstallerId) : null,
    memoryMiB: int(pick('memoryMiB'), 128, MAX_MEMORY_MIB, 2048),
    cpus: int(pick('cpus'), 1, 256, 2),
    firmware,
    secureBoot: firmware === 'uefi' && pick('secureBoot') === true,
    tpm: pick('tpm') === true,
    cdrom: cleanPath(pick('cdrom')),
    network: pick('network') !== false,
    forwards: cleanForwards(pick('forwards')),
    audio: pick('audio') !== false,
    // On for a Mac unless turned off, machines from before it was a setting among them.
    gpu: osValue === 'macos' && pick('gpu') !== false,
  };
}

/** The disk's virtual size, from its qcow2 header (bytes 24-31, big-endian). */
async function diskSize(id: string): Promise<{ size: number; used: number }> {
  try {
    const handle = await fsp.open(diskPath(id), 'r');
    try {
      const header = Buffer.alloc(32);
      await handle.read(header, 0, 32, 0);
      const stat = await handle.stat();
      const size = header.readUInt32BE(0) === 0x514649fb ? Number(header.readBigUInt64BE(24)) : stat.size;
      return { size, used: stat.blocks * 512 };
    } finally {
      await handle.close();
    }
  } catch {
    return { size: 0, used: 0 };
  }
}

async function ids(): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(VMS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && VM_NAME.test(e.name) && fs.existsSync(configPath(e.name)))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

async function info(id: string): Promise<VmInfo> {
  const config = await readConfig(id);
  const running = machines.get(id);
  const { size, used } = await diskSize(id);
  // A live snapshot's memory is often kept in the firmware's variables.
  const varsUsed = await fsp.stat(varsPath(id)).then((s) => s.blocks * 512, () => 0);
  const { version: _v, uuid: _u, created: _c, install: _i, tscHz: _t, ...shown } = config;
  return {
    id,
    dir: dirOf(id),
    config: shown,
    state: running?.state ?? 'stopped',
    diskSizeBytes: size,
    diskUsedBytes: used + varsUsed,
    changesPending: !!running && JSON.stringify(hardware(running.config)) !== JSON.stringify(hardware(config)),
    error: errors.get(id) ?? null,
    install: installInfo(id, config, used),
    graphics: running?.graphics ?? null,
  };
}

/** How far along each install has got: macOS's installer frees space on the disk on its way, which isn't going back. */
const installHighWater = new Map<string, number>();

/** The disk filling is the best sign of how far along it is; done is the installer turning the machine off. */
function installProgress(id: string, stored: StoredInstall, filled: number): number {
  if (stored.step === 'download' || stored.error) {
    installHighWater.delete(id);
    return 0;
  }
  const progress = Math.max(installHighWater.get(id) ?? 0, Math.min(0.97, filled));
  installHighWater.set(id, progress);
  return progress;
}

function installInfo(id: string, config: StoredConfig, diskUsed: number): VmInstall | null {
  const stored = config.install;
  if (!stored) return null;
  const live = installing.get(id);
  let installedBytes = 8 * 1024 ** 3;
  let manualUrl = '';
  try {
    ({ installedBytes, manualUrl } = installer(stored.installer));
  } catch {
    // One this version of Din doesn't know.
  }
  return {
    installer: stored.installer,
    label: stored.label,
    step: stored.step,
    stepSince: stored.stepSince,
    phase: stored.error ? 'failed' : stored.step !== 'download' ? 'installing' : (live?.phase ?? 'resolving'),
    receivedBytes: live?.received ?? 0,
    totalBytes: live?.total ?? 0,
    progress: installProgress(id, stored, diskUsed / installedBytes),
    error: stored.error,
    manualUrl,
  };
}

/** What a restart would change (the CD drive changes live, the name doesn't matter). */
function hardware(config: StoredConfig): unknown {
  const { name: _n, cdrom: _c, install: _i, ...rest } = config;
  return rest;
}

async function list(): Promise<VmInfo[]> {
  await rediscover();
  const out: VmInfo[] = [];
  for (const id of await ids()) {
    try {
      out.push(await info(id));
    } catch (error) {
      console.error(`vms: reading ${id} failed`, error);
    }
  }
  return out;
}

let changedTimer: NodeJS.Timeout | null = null;

/** Tell the app, soon, that something changed. */
function changed(): void {
  if (changedTimer) return;
  changedTimer = setTimeout(() => {
    changedTimer = null;
    void list().then((vms) => deps?.sendToShell('vms:changed', vms));
  }, 50);
}

async function create(input: unknown): Promise<VmInfo> {
  const raw = (input ?? {}) as Partial<NewVm>;
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!VM_NAME.test(name)) throw new Error('Give it a name without slashes that doesn’t start with a dot.');
  const t = getTools();
  need(t.qemuImg, 'QEMU');
  const config: StoredConfig = {
    ...cleanConfig(raw, { name, os: 'other' }),
    name,
    version: 1,
    uuid: randomUUID(),
    created: Date.now(),
  };
  if (config.firmware === 'uefi' && !t.firmware) throw new Error('UEFI firmware (OVMF) isn’t installed.');
  if (config.secureBoot && !t.firmware?.varsMs) config.secureBoot = false;
  const diskGiB = int(raw.diskGiB, 1, MAX_DISK_GIB, 32);

  await makeVmsDir();
  const dir = dirOf(name);
  try {
    await fsp.mkdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`There’s already a machine called “${name}”.`, { cause: error });
    throw error;
  }
  try {
    await qemuImg('create', '-q', '-f', 'qcow2', diskPath(name), `${diskGiB}G`);
    if (config.firmware === 'uefi') await makeVars(name, config);
    if (config.tpm) await fsp.mkdir(tpmDir(name), { mode: 0o700 });
    await writeConfig(name, config);
  } catch (error) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw error;
  }
  changed();
  return info(name);
}

/** Fresh firmware variables: Microsoft's keys for Secure Boot, else none. */
async function makeVars(id: string, config: VmConfig): Promise<void> {
  const firmware = need(getTools().firmware, 'UEFI firmware (OVMF)');
  const source = config.secureBoot && firmware.varsMs ? firmware.varsMs : firmware.vars;
  await fsp.rm(varsPath(id), { force: true });
  await qemuImg('convert', '-q', '-f', 'raw', '-O', 'qcow2', source, varsPath(id));
}

async function update(id: string, patch: unknown): Promise<VmInfo> {
  const config = await readConfig(id);
  const p = (patch ?? {}) as Partial<VmConfig>;
  const next: StoredConfig = { ...config, ...cleanConfig(p, config) };
  const running = machines.has(id);
  let target = id;

  if (typeof p.name === 'string' && p.name.trim() !== config.name) {
    const name = p.name.trim();
    if (!VM_NAME.test(name)) throw new Error('Give it a name without slashes that doesn’t start with a dot.');
    if (running) throw new Error('Turn it off to rename it.');
    if (config.install) throw new Error('Rename it once it’s installed.');
    if (fs.existsSync(dirOf(name)) && dirOf(name).toLowerCase() !== dirOf(id).toLowerCase()) {
      throw new Error(`There’s already a machine called “${name}”.`);
    }
    await fsp.rename(dirOf(id), dirOf(name));
    target = name;
    next.name = name;
  }

  const firmwareChanged = next.firmware !== config.firmware || next.secureBoot !== config.secureBoot;
  if (firmwareChanged) {
    if (running) throw new Error('Turn it off to change its firmware.');
    if (next.secureBoot && !getTools().firmware?.varsMs) throw new Error('Secure Boot’s keys aren’t installed.');
    if (next.firmware === 'uefi') await makeVars(target, next);
    else await fsp.rm(varsPath(target), { force: true });
  }
  if (next.tpm) await fsp.mkdir(tpmDir(target), { recursive: true, mode: 0o700 });

  // The CD drive changes now, if it's running.
  if (next.cdrom !== config.cdrom && running) await changeMedium(target, next.cdrom);

  await writeConfig(target, next);
  changed();
  return info(target);
}

async function remove(id: string): Promise<void> {
  if (machines.has(id)) throw new Error('Turn it off first.');
  installing.get(id)?.abort.abort();
  await trash(dirOf(id));
  errors.delete(id);
  changed();
}

async function resizeDisk(id: string, gib: unknown): Promise<void> {
  if (machines.has(id)) throw new Error('Turn it off to resize its disk.');
  const size = int(gib, 1, MAX_DISK_GIB, 0);
  const { size: current } = await diskSize(id);
  if (!size || size * 1024 ** 3 <= current) throw new Error('A disk can only grow.');
  await qemuImg('resize', '-q', diskPath(id), `${size}G`);
  changed();
}

// ---------------------------------------------------------------------------
// QEMU's command line
// ---------------------------------------------------------------------------

/** QEMU's options for a string inside a comma-separated list: commas doubled. */
const opt = (value: string) => value.replace(/,/g, ',,');

/** The hardware each OS gets. */
const DEVICES: Record<VmOs, { disk: string; nic: string; vga: string }> = {
  windows: { disk: 'ide-hd,bus=ide.0', nic: 'e1000e', vga: 'VGA,vgamem_mb=64' },
  // An SSD on SATA, so macOS TRIMs it; and the screen OpenCore picks (vm-installers).
  macos: {
    disk: 'ide-hd,bus=ide.0,rotation_rate=1',
    nic: 'virtio-net-pci',
    vga: `VGA,vgamem_mb=64,xres=${MACOS_SCREEN.width},yres=${MACOS_SCREEN.height}`,
  },
  linux: { disk: 'virtio-blk-pci', nic: 'virtio-net-pci', vga: 'virtio-vga' },
  other: { disk: 'ide-hd,bus=ide.0', nic: 'e1000', vga: 'VGA,vgamem_mb=64' },
};

/**
 * The CPU macOS gets: an Intel one, on AMD hosts too, with the TSC's rate
 * given so QEMU can save it running though macOS is told the TSC is
 * invariant (+invtsc), and that rate in VMware's CPUID leaf, where
 * OpenCore reads it.
 */
const macosCpu = (tscHz: number) => `Skylake-Client,-hle,-rtm,-pcid,kvm=on,vendor=GenuineIntel,+invtsc,tsc-frequency=${tscHz},vmware-cpuid-freq=on`;

/** What a Mac's SMC answers when macOS asks for its key; macOS won't start without it. */
const APPLE_SMC_KEY = 'ourhardworkbythesewordsguardedpleasedontsteal(c)AppleComputerInc';

/**
 * QEMU's command line for a machine. `gpuRom`, reims-vgpu's option ROM, puts
 * a Mac on this computer's GPU (reims-vgpu's QEMU, which `start` runs then).
 */
function qemuArgs(id: string, config: StoredConfig, rundir: string, loadvm: string | null, gpuRom: string | null): string[] {
  const t = getTools();
  const devices = DEVICES[config.os];
  const windows = config.os === 'windows';
  const mac = config.os === 'macos';
  const gpu = mac && gpuRom !== null;
  // On the GPU, the guest's RAM is a shared memfd, whose pages the GPU uses
  // in place (an IOSurface's, through /dev/udmabuf), allocated whole as it
  // starts; and at most 1 GiB of it below 4 GiB, where macOS lays out every
  // 64-bit BAR, the device's 1 GiB region among them.
  const machine = `q35,accel=kvm${config.firmware === 'uefi' ? ',smm=on' : ''}${gpu ? ',memory-backend=ram,max-ram-below-4g=1G' : ''}`;
  const args = [
    '-name', opt(config.name),
    '-uuid', config.uuid,
    '-machine', machine,
    '-cpu', windows ? 'host,hv_relaxed,hv_vapic,hv_spinlocks=0x1fff,hv_vpindex,hv_runtime,hv_synic,hv_stimer,hv_time,hv_frequencies' : mac ? macosCpu(config.tscHz ?? 0) : 'host',
    '-smp', mac ? `${config.cpus},sockets=1,cores=${config.cpus},threads=1` : String(config.cpus),
    '-m', `${config.memoryMiB}M`,
    '-nodefaults',
    '-no-user-config',
  ];
  if (gpu) {
    args.push('-object', `memory-backend-memfd,id=ram,size=${config.memoryMiB}M,share=on,prealloc=on,prealloc-threads=${Math.min(config.cpus, 8)}`);
  }
  if (mac) {
    args.push(
      '-device', `isa-applesmc,osk=${APPLE_SMC_KEY}`, '-smbios', 'type=2',
      // The PIT's missed ticks dropped, not made up: making them up keeps
      // AMD's AVIC off for the whole machine, so every interrupt and IPI
      // traps to KVM (about 6,000 a second in Setup Assistant, and half the
      // machine's exits). macOS keeps time by the TSC and doesn't miss them.
      '-global', 'kvm-pit.lost_tick_policy=discard',
    );
  }
  if (config.firmware === 'uefi') {
    const firmware = need(t.firmware, 'UEFI firmware (OVMF)');
    args.push(
      '-global', 'driver=cfi.pflash01,property=secure,value=on',
      '-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${opt(firmware.code)}`,
      '-drive', `if=pflash,format=qcow2,unit=1,file=${opt(varsPath(id))}`,
    );
  }
  if (config.tpm) {
    args.push(
      '-chardev', `socket,id=chrtpm,path=${opt(path.join(rundir, 'swtpm.sock'))}`,
      '-tpmdev', 'emulator,id=tpm0,chardev=chrtpm',
      '-device', 'tpm-crb,tpmdev=tpm0',
    );
  }
  // An installer's kernel (-kernel), or OpenCore, takes the first place to start from itself.
  const boot = config.install?.step === 'install' ? config.install.boot : null;
  // macOS on the disk, set up by Din's script in its recovery image, which
  // is plugged in as a USB drive, the only kind this boot loader looks at.
  const finish = mac && config.install?.step === 'finish' ? config.install.boot : null;
  const script = boot ?? finish;
  const first = boot?.kernel || mac ? 1 : 0;
  args.push(
    '-drive', `if=none,id=disk0,format=qcow2,discard=unmap,file=${opt(diskPath(id))}`,
    // The disk first: one with nothing on it yet falls through to the CD.
    '-device', `${devices.disk},drive=disk0,bootindex=${first}`,
    '-drive', `if=none,id=cd0,media=cdrom,readonly=on${config.cdrom ? `,format=raw,file=${opt(config.cdrom)}` : ''}`,
    '-device', `ide-cd,drive=cd0,bus=ide.1,id=cd0dev,bootindex=${first + 1}`,
  );
  if (config.network) {
    const forwards = config.forwards.map((f) => `,hostfwd=${f.protocol}:127.0.0.1:${f.host}-:${f.guest}`).join('');
    args.push('-netdev', `user,id=net0${forwards}`, '-device', `${devices.nic},netdev=net0`);
  }
  args.push(
    '-device',
    gpu
      ? `reims-graphics-pci,id=gfx,romfile=${opt(gpuRom)},resolution=${MACOS_GPU_SCREEN.width}x${MACOS_GPU_SCREEN.height}`
      : devices.vga,
    // Ports enough for every USB device without a hub, behind which macOS sometimes misses the tablet.
    '-device', `qemu-xhci,id=xhci${mac ? ',p2=8,p3=8' : ''}`,
    '-device', 'usb-tablet,bus=xhci.0',
  );
  if (mac) {
    args.push(
      // macOS has no PS/2 driver.
      '-device', 'usb-kbd,bus=xhci.0',
      '-blockdev', JSON.stringify({ driver: 'vvfat', 'node-name': 'opencore', dir: finish ? recoveryOpenCoreDir(id) : openCoreDir(id), label: 'OPENCORE', 'read-only': true }),
      '-device', 'usb-storage,bus=xhci.0,drive=opencore,removable=on,bootindex=0',
    );
    if (boot?.disk) {
      // Recovery, on a disk of its own with its writes kept aside (it won't start read-only).
      const format = /\.dmg$/i.test(boot.disk) ? 'dmg' : 'raw';
      args.push('-drive', `if=none,id=recovery,format=${format},snapshot=on,file=${opt(boot.disk)}`, '-device', 'ide-hd,bus=ide.2,drive=recovery');
    }
    if (finish?.disk) {
      const format = /\.dmg$/i.test(finish.disk) ? 'dmg' : 'raw';
      args.push('-drive', `if=none,id=recovery,format=${format},snapshot=on,file=${opt(finish.disk)}`, '-device', 'usb-storage,bus=xhci.0,drive=recovery,removable=on');
    }
  }
  if (!mac) {
    // Clipboard sharing, through spice-vdagent in the guest (macOS has none).
    args.push(
      '-chardev', 'qemu-vdagent,id=vdagent,name=vdagent,clipboard=on',
      '-device', 'virtio-serial-pci',
      '-device', 'virtserialport,chardev=vdagent,name=com.redhat.spice.0',
    );
  }
  // No balloon on the GPU: the GPU keeps views of the guest's pages, which
  // must stay its RAM.
  if (!gpu) args.push('-device', 'virtio-balloon-pci');
  args.push(
    '-object', 'rng-random,id=rng0,filename=/dev/urandom',
    '-device', 'virtio-rng-pci,rng=rng0',
  );
  if (config.audio) {
    args.push('-audiodev', 'pipewire,id=snd0', '-device', 'ich9-intel-hda', '-device', 'hda-duplex,audiodev=snd0');
  }
  if (boot?.kernel) {
    // The installer's own kernel, told to install by itself from the answer
    // file on the FAT drive below. Its reboot at the end turns the machine
    // off instead, which is how Din hears it's done.
    args.push('-kernel', boot.kernel, '-initrd', boot.initrd ?? '', '-append', boot.append ?? '', '-action', 'reboot=shutdown');
  } else if (script) {
    // Windows Setup, which restarts several times on its way, says it's done
    // on the first serial port (vm-installers' answer file), and Din's
    // scripts in macOS's Recovery say there how they're going.
    args.push('-chardev', `file,id=ser0,path=${opt(path.join(rundir, 'serial.log'))}`, '-device', 'isa-serial,chardev=ser0');
  }
  if (script) {
    // The answer file, on a FAT drive QEMU makes from a folder.
    args.push(
      '-blockdev', JSON.stringify({ driver: 'vvfat', 'node-name': 'seed', dir: script.seedDir, label: script.seedLabel, 'read-only': true }),
      '-device', 'usb-storage,bus=xhci.0,drive=seed,removable=on,id=seeddev',
    );
  }
  if (windows) args.push('-rtc', 'base=localtime');
  args.push(
    '-display', 'none',
    '-vnc', `unix:${opt(path.join(rundir, 'vnc.sock'))}`,
    // Nothing connects to it: it's here for its steady 30 ms look at the
    // screen. QEMU looks for changes as often as its fastest display asks,
    // and VNC alone asks less and less often while the screen sits still
    // (up to 3 s), so the first change after a pause, the pointer moving
    // or what a click did, showed up to a step late: 420 ms for what the
    // guest drew in 250.
    '-spice', `unix=on,addr=${opt(path.join(rundir, 'refresh.sock'))},disable-ticketing=on`,
    '-qmp', `unix:${opt(path.join(rundir, 'qmp.sock'))},server=on,wait=off`,
    '-pidfile', path.join(rundir, 'qemu.pid'),
  );
  if (loadvm) args.push('-loadvm', loadvm);
  return args;
}

// ---------------------------------------------------------------------------
// QMP
// ---------------------------------------------------------------------------

type QmpReply = { return?: unknown; error?: { class: string; desc: string }; id?: number; event?: string };

/** QEMU's JSON control protocol over its socket: commands, and the events in between. */
class Qmp {
  private socket: net.Socket;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  onEvent: (event: string, data: unknown) => void = () => {};
  onClose: () => void = () => {};
  closed = false;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      this.buffer += chunk;
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (line) this.message(line);
      }
    });
    socket.on('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('The machine stopped.'));
      this.pending.clear();
      this.onClose();
    });
    socket.on('error', () => {});
  }

  /**
   * Connect and leave capability negotiation, retrying until `deadline`,
   * or until `alive` says the process has gone (resolving null).
   */
  static async connect(socketPath: string, deadline: number, alive: () => Promise<boolean> = async () => true): Promise<Qmp | null> {
    for (;;) {
      try {
        const socket = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.createConnection(socketPath);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        const qmp = new Qmp(socket);
        // QEMU serves one QMP client at a time: while another holds it, nothing answers.
        const timer = setTimeout(() => qmp.close(), QMP_HANDSHAKE_MS);
        try {
          await qmp.execute('qmp_capabilities');
        } finally {
          clearTimeout(timer);
        }
        return qmp;
      } catch (error) {
        if (Date.now() > deadline) throw error;
        if (!(await alive())) return null;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }

  private message(line: string): void {
    let reply: QmpReply & { data?: unknown };
    try {
      reply = JSON.parse(line) as QmpReply & { data?: unknown };
    } catch {
      return;
    }
    if (reply.event) {
      this.onEvent(reply.event, reply.data);
      return;
    }
    if (typeof reply.id !== 'number') return;
    const p = this.pending.get(reply.id);
    if (!p) return;
    this.pending.delete(reply.id);
    if (reply.error) p.reject(new Error(reply.error.desc));
    else p.resolve(reply.return);
  }

  execute(command: string, args?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('The machine isn’t running.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify(args ? { execute: command, arguments: args, id } : { execute: command, id }) + '\n');
    });
  }

  /** An HMP command; what it prints is an error when there's anything. */
  async human(commandLine: string): Promise<void> {
    const output = String((await this.execute('human-monitor-command', { 'command-line': commandLine })) ?? '').trim();
    if (output) throw new Error(output.replace(/^Error:\s*/, ''));
  }

  close(): void {
    this.socket.destroy();
  }
}

// ---------------------------------------------------------------------------
// Running machines
// ---------------------------------------------------------------------------

interface Machine {
  config: StoredConfig;
  state: VmState;
  qmp: Qmp | null;
  pid: number | null;
  /** Stops swtpm, when this module started it. */
  stopTpm: (() => void) | null;
  rundir: string;
  /** Asked to stop, so its exiting isn't an error. */
  stopping: boolean;
  /** Its power button was pressed, so its turning off isn't an installer finishing. */
  poweredDown: boolean;
  /** Drawn on this computer's GPU (reims-vgpu's device) or on QEMU's VGA. */
  graphics: 'gpu' | 'vga';
  exited: Promise<void>;
  markExited: () => void;
}

const machines = new Map<string, Machine>();
/** Why each machine last stopped badly. */
const errors = new Map<string, string>();

function machine(id: string): Machine {
  const m = machines.get(id);
  if (!m || !m.qmp) throw new Error('It isn’t running.');
  return m;
}

function setState(m: Machine, state: VmState): void {
  if (m.state === state) return;
  m.state = state;
  changed();
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function newMachine(config: StoredConfig, rundir: string, graphics: Machine['graphics'] = 'vga'): Machine {
  let markExited!: () => void;
  const exited = new Promise<void>((r) => (markExited = r));
  return { config, state: 'starting', qmp: null, pid: null, stopTpm: null, rundir, stopping: false, poweredDown: false, graphics, exited, markExited };
}

interface Launched {
  alive(): Promise<boolean>;
  stop(): void;
}

/**
 * Start a long-lived program of a machine's: as a transient unit of the
 * user's systemd (din-vm-<uuid>), so it inherits none of Electron's file
 * descriptors (its listening sockets among them) and lives in a cgroup of
 * its own, outliving a restart of Din's. Where there's no systemd user
 * manager, as a detached child. Its output goes to the end of `log`, and
 * `env` adds to the environment it gets.
 */
async function launch(unit: string, argv: string[], log: string, env: Record<string, string> = {}): Promise<Launched> {
  const systemdRun = which('systemd-run');
  const systemctl = which('systemctl');
  if (systemdRun && systemctl) {
    // The last run's unit lingers a moment after its process ends (QMP
    // closing tells us first), and its name can't be reused until it goes.
    for (const deadline = Date.now() + 5000; Date.now() < deadline; ) {
      const { stdout } = await run(systemctl, ['--user', 'show', '-p', 'LoadState', '--value', `${unit}.service`]).catch(() => ({ stdout: 'not-found' }));
      if (stdout.trim() === 'not-found') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      await run(systemdRun, [
        '--user', '--collect', '--quiet', '--unit', unit,
        '-p', `StandardOutput=append:${log}`, '-p', 'StandardError=inherit',
        ...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`),
        '--', ...argv,
      ]);
      return {
        alive: () =>
          run(systemctl, ['--user', 'is-active', '--quiet', unit]).then(
            () => true,
            () => false,
          ),
        stop: () => void run(systemctl, ['--user', 'stop', unit]).catch(() => {}),
      };
    } catch (error) {
      console.warn(`vms: systemd-run ${unit} failed; starting it directly`, error);
    }
  }
  const fd = fs.openSync(log, 'a');
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: ['ignore', fd, fd], env: { ...process.env, ...env } });
  fs.closeSync(fd);
  child.unref();
  let done = false;
  child.once('exit', () => (done = true));
  child.once('error', () => (done = true));
  return { alive: async () => !done, stop: () => void (done || child.kill()) };
}

/** What QEMU last said in its log, for an error. */
async function logTail(id: string): Promise<string> {
  try {
    const text = await fsp.readFile(logPath(id), 'utf8');
    const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !/terminating on signal/.test(l));
    return lines.slice(-3).join('\n').replace(/qemu-system-x86_64:\s*/g, '');
  } catch {
    return '';
  }
}

/** Wire up a machine's QMP connection; its closing means it stopped. */
async function attach(id: string, m: Machine, qmp: Qmp): Promise<void> {
  m.qmp = qmp;
  qmp.onEvent = (event) => {
    if (event === 'STOP') setState(m, 'paused');
    else if (event === 'RESUME') setState(m, 'running');
    // Not POWERDOWN, the button being pressed: the guest may not listen.
    else if (event === 'SHUTDOWN') setState(m, 'stopping');
    else if (event === 'RESET') void installerRestarted(id, m);
  };
  qmp.onClose = () => void exited(id, m);
  const result = (await qmp.execute('query-status')) as { running?: boolean; status?: string };
  setState(m, result.running ? 'running' : 'paused');
}

async function exited(id: string, m: Machine): Promise<void> {
  if (machines.get(id) !== m) return;
  machines.delete(id);
  m.qmp?.close();
  // Not asked to stop, and not shut down by its guest (which says SHUTDOWN
  // first): it failed to start, or crashed, or was killed.
  const byGuest = !m.stopping && m.state === 'stopping';
  if (!m.stopping && m.state !== 'stopping') errors.set(id, (await logTail(id)) || 'It stopped unexpectedly.');
  for (const [conn, d] of displays) if (d.id === id) closeDisplay(conn);
  // swtpm ends with QEMU, unless QEMU never reached it.
  m.stopTpm?.();
  // Din's script finishing macOS's setup says so before it turns the machine off.
  const finished =
    m.config.install?.step === 'finish' &&
    (await fsp.readFile(path.join(m.rundir, 'serial.log'), 'latin1').catch(() => '')).includes(MACOS_FINISHED);
  void fsp.rm(m.rundir, { recursive: true, force: true });
  m.markExited();
  changed();
  // An installer turning the machine off by itself is it finishing.
  if (byGuest && !m.poweredDown && m.config.install?.step === 'install' && m.config.install.boot?.kernel) void finishInstall(id);
  if (byGuest && !m.poweredDown && finished) void finishInstall(id);
}

/** Machines still running from before Din (re)started, found by their pidfiles. */
let rediscovered = false;
async function rediscover(): Promise<void> {
  if (rediscovered) return;
  rediscovered = true;
  for (const id of await ids()) {
    if (machines.has(id)) continue;
    let config: StoredConfig;
    try {
      config = await readConfig(id);
    } catch {
      continue;
    }
    const rundir = runDir(config);
    let pid: number;
    try {
      pid = Number.parseInt(await fsp.readFile(path.join(rundir, 'qemu.pid'), 'utf8'), 10);
    } catch {
      continue;
    }
    if (!Number.isInteger(pid) || !alive(pid)) continue;
    const cmdline = await fsp.readFile(`/proc/${pid}/cmdline`, 'latin1').catch(() => '');
    const m = newMachine(config, rundir, cmdline.includes('reims-graphics-pci') ? 'gpu' : 'vga');
    m.pid = pid;
    machines.set(id, m);
    try {
      const qmp = await Qmp.connect(path.join(rundir, 'qmp.sock'), Date.now() + 2000, async () => alive(pid));
      if (!qmp) throw new Error('It stopped.');
      await attach(id, m, qmp);
      watchMacosSetup(id, m);
    } catch (error) {
      console.error(`vms: reconnecting to ${id} failed`, error);
      machines.delete(id);
    }
  }
}

/** The TSC's rate KVM gives a guest on this computer, from a QEMU that's started and quit at once. */
async function hostTscHz(qemu: string): Promise<number> {
  const child = spawn(qemu, ['-machine', 'q35,accel=kvm', '-cpu', 'host', '-S', '-nodefaults', '-display', 'none', '-qmp', 'stdio'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const timer = setTimeout(() => child.kill(), 10_000);
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => (out += chunk));
  child.stdin.end(
    [
      { execute: 'qmp_capabilities' },
      { execute: 'qom-get', arguments: { path: '/machine/unattached/device[0]', property: 'tsc-frequency' } },
      { execute: 'quit' },
    ].map((c) => JSON.stringify(c)).join('\n') + '\n',
  );
  await new Promise((resolve) => child.once('close', resolve));
  clearTimeout(timer);
  for (const line of out.split('\n')) {
    try {
      const reply = JSON.parse(line) as { return?: unknown };
      if (typeof reply.return === 'number' && reply.return > 0) return reply.return;
    } catch {
      // Not JSON.
    }
  }
  throw new Error('QEMU didn’t say how fast this computer’s TSC is.');
}

async function waitForSocket(file: string, deadline: number): Promise<void> {
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error('The TPM didn’t start.');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function start(id: string, loadvm: string | null = null): Promise<void> {
  await rediscover();
  if (machines.has(id)) throw new Error('It’s already running.');
  const t = getTools();
  const qemu = need(t.qemu, 'QEMU');
  if (!t.kvm) throw new Error('KVM isn’t available on this computer (/dev/kvm).');
  const config = await readConfig(id);
  if (config.install?.step === 'download') throw new Error('Its system is still being downloaded.');
  if (config.cdrom && !fs.existsSync(config.cdrom)) {
    throw new Error(`The disc image in its CD drive is gone: ${config.cdrom}. Eject it in Settings.`);
  }
  const rundir = runDir(config);
  await fsp.rm(rundir, { recursive: true, force: true });
  await fsp.mkdir(rundir, { recursive: true, mode: 0o700 });
  errors.delete(id);

  // A Mac on this computer's GPU where it can be: not from a snapshot saved
  // running, which was saved on QEMU's VGA (the GPU's device can't be
  // saved running), and comes back as it was saved. Nor while Din installs
  // it: Din follows the install by reading the screen (Recovery showing,
  // Setup Assistant), and on some computers QEMU's screendump of the GPU's
  // display comes back black, so an install sat at Setup Assistant for
  // hours with Din none the wiser. The installer has no use for Metal; the
  // Mac goes on the GPU at its first start once it's installed.
  const gpuError = config.os === 'macos' && config.gpu && !config.install ? gpuProblem(t) : null;
  const graphics = config.os === 'macos' && config.gpu && !config.install && !gpuError && !loadvm ? 'gpu' : 'vga';
  if (gpuError) console.warn(`vms: ${id} starts on QEMU's VGA: ${gpuError}`);
  const m = newMachine(config, rundir, graphics);
  machines.set(id, m);
  changed();
  await fsp.writeFile(logPath(id), '');
  const unit = `din-vm-${config.uuid}`;
  let qemuProcess: Launched | null = null;
  try {
    if (config.os === 'macos') {
      if (config.firmware !== 'uefi') throw new Error('macOS needs UEFI firmware: turn it on in Settings.');
      if (!config.tscHz) {
        config.tscHz = await hostTscHz(qemu);
        await writeConfig(id, config);
      }
      // A machine made by hand gets its boot loader the first time it starts.
      if (!openCoreReady(openCoreDir(id))) await prepareOpenCore(openCoreDir(id), config.uuid, AbortSignal.timeout(5 * 60_000));
      await syncOpenCore(openCoreDir(id), { gpu: graphics === 'gpu', kexts: t.reims?.kexts ?? null });
      if (config.install?.step === 'finish') await prepareRecoveryOpenCore(openCoreDir(id), recoveryOpenCoreDir(id));
    }
    if (config.tpm) {
      const swtpm = need(t.swtpm, 'swtpm (for the TPM)');
      await fsp.mkdir(tpmDir(id), { recursive: true, mode: 0o700 });
      const tpm = await launch(`${unit}-tpm`, [
        swtpm, 'socket', '--tpm2',
        '--tpmstate', `dir=${tpmDir(id)},mode=0600`,
        '--ctrl', `type=unixio,path=${path.join(rundir, 'swtpm.sock')}`,
        // It ends when QEMU lets go of it.
        '--terminate',
      ], logPath(id));
      m.stopTpm = tpm.stop;
      await waitForSocket(path.join(rundir, 'swtpm.sock'), Date.now() + 5000);
    }
    const launched = await withSshForward(id, config, rundir);
    qemuProcess =
      graphics === 'gpu' && t.reims
        ? // Its display's window is Din's console, over VNC: none of the library's own.
          await launch(unit, [t.reims.qemu, ...qemuArgs(id, launched, rundir, loadvm, t.reims.rom)], logPath(id), { REIMS_VGPU_WINDOW: '0' })
        : await launch(unit, [qemu, ...qemuArgs(id, launched, rundir, loadvm, null)], logPath(id));
    const qmp = await Qmp.connect(path.join(rundir, 'qmp.sock'), Date.now() + START_TIMEOUT_MS, qemuProcess.alive);
    if (!qmp) throw new Error((await logTail(id)) || 'It didn’t start.');
    try {
      m.pid = Number.parseInt(await fsp.readFile(path.join(rundir, 'qemu.pid'), 'utf8'), 10) || null;
    } catch {
      // Stopping falls back on QMP alone.
    }
    await attach(id, m, qmp);
    if (config.install?.step === 'install' && config.install.installer === 'windows') void pressAnyKey(m);
    watchMacosSetup(id, m);
  } catch (error) {
    if (machines.get(id) === m) {
      m.stopping = true;
      qemuProcess?.stop();
      void exited(id, m);
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

// ---------------------------------------------------------------------------
// SSH
// ---------------------------------------------------------------------------

/** The user's own forward to the machine's port 22, if it has one. */
const userSshForward = (config: VmConfig) => config.forwards.find((f) => f.protocol === 'tcp' && f.guest === 22) ?? null;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * The machine's config as QEMU starts it: with a forward from a free port on
 * 127.0.0.1 to its port 22, kept in its run directory for sshInfo, where Din
 * can sign in to it (its installer set that up) and the user hasn't
 * forwarded one there. Not in its settings: the port's picked anew each start.
 */
async function withSshForward(id: string, config: StoredConfig, rundir: string): Promise<StoredConfig> {
  if (!config.ssh || !config.network || userSshForward(config) || !fs.existsSync(sshKeyPath(id))) return config;
  const port = await freePort();
  await fsp.writeFile(path.join(rundir, 'ssh.port'), String(port));
  return { ...config, forwards: [...config.forwards, { protocol: 'tcp', host: port, guest: 22 }] };
}

/**
 * The machine's SSH key, made if it hasn't one: its public half, for the
 * installer to put in the guest, or null where there's no ssh-keygen.
 */
async function ensureSshKey(id: string): Promise<string | null> {
  const key = sshKeyPath(id);
  if (!fs.existsSync(key)) {
    const keygen = which('ssh-keygen');
    if (!keygen) {
      console.warn(`vms: ${id} gets no SSH key: ssh-keygen isn't installed`);
      return null;
    }
    await fsp.mkdir(sshDir(id), { recursive: true, mode: 0o700 });
    await fsp.rm(`${key}.pub`, { force: true });
    await run(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', 'din', '-f', key]);
  }
  const pub = (await fsp.readFile(`${key}.pub`, 'utf8')).trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [\w@.-]*)?$/.test(pub)) throw new Error('The machine’s SSH key isn’t one Din made.');
  return pub;
}

/** How to sign in to a running machine over SSH, as `din vms ssh` does. */
async function sshInfo(id: string): Promise<VmSsh> {
  const config = await readConfig(id);
  const key = sshKeyPath(id);
  if (!config.ssh || !fs.existsSync(key)) {
    throw new Error(`Din didn’t set “${id}” up for SSH. Machines Din installs macOS, Ubuntu or Fedora on are; for another, put a key Din can use at ${key} and add "ssh": { "user": "…" } to its vm.json.`);
  }
  const m = machines.get(id);
  if (!m || m.state === 'stopped' || m.state === 'starting') throw new Error('It isn’t running: start it first.');
  const own = userSshForward(m.config);
  let port = own?.host ?? 0;
  if (!own) port = Number.parseInt(await fsp.readFile(path.join(m.rundir, 'ssh.port'), 'utf8').catch(() => ''), 10) || 0;
  if (!port) throw new Error('It was started before it had a way in over SSH: restart it.');
  const knownHosts = path.join(sshDir(id), 'known_hosts');
  const argv = [
    'ssh', '-i', key, '-p', String(port),
    '-o', 'IdentitiesOnly=yes',
    // One host key for the machine, whichever port it's on this time, taken the first time it's seen.
    '-o', `HostKeyAlias=din-vm-${config.uuid}`, '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'StrictHostKeyChecking=accept-new',
    // Din's key or nothing: never a password prompt for a script to hang on.
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
    `${config.ssh.user}@127.0.0.1`,
  ];
  return { host: '127.0.0.1', port, user: config.ssh.user, key, knownHosts, argv };
}

async function shutdown(id: string): Promise<void> {
  const m = machine(id);
  m.poweredDown = true;
  if (m.state === 'paused') await m.qmp!.execute('cont');
  await m.qmp!.execute('system_powerdown');
}

async function forceStop(id: string): Promise<void> {
  const m = machines.get(id);
  if (!m) return;
  m.stopping = true;
  setState(m, 'stopping');
  try {
    await m.qmp?.execute('quit');
  } catch {
    // It went, or it's stuck; either way:
  }
  const timer = setTimeout(() => {
    if (m.pid && alive(m.pid)) process.kill(m.pid, 'SIGKILL');
  }, STOP_TIMEOUT_MS);
  // Its QMP closing is how we hear it's gone.
  await m.exited;
  clearTimeout(timer);
}

async function changeMedium(id: string, cdrom: string | null): Promise<void> {
  const m = machine(id);
  if (cdrom) {
    if (!fs.existsSync(cdrom)) throw new Error('That disc image doesn’t exist.');
    await m.qmp!.execute('blockdev-change-medium', { id: 'cd0dev', filename: cdrom, format: 'raw', 'read-only-mode': 'read-only' });
  } else {
    await m.qmp!.execute('eject', { id: 'cd0dev', force: true });
  }
}

async function setCdrom(id: string, file: unknown): Promise<void> {
  const cdrom = file === null ? null : cleanPath(file);
  if (file !== null && !cdrom) throw new Error('That isn’t a disc image.');
  const config = await readConfig(id);
  if (machines.has(id)) await changeMedium(id, cdrom);
  await writeConfig(id, { ...config, cdrom });
  changed();
}

// ---------------------------------------------------------------------------
// Installing a system by itself (electron/vm-installers.mts)
// ---------------------------------------------------------------------------

interface LiveInstall {
  phase: 'resolving' | 'downloading' | 'verifying';
  received: number;
  total: number;
  abort: AbortController;
}

/** Machines whose disc image is being fetched now. */
const installing = new Map<string, LiveInstall>();

async function writeInstall(id: string, patch: Partial<StoredInstall>): Promise<StoredConfig> {
  const config = await readConfig(id);
  if (!config.install) throw new Error('It isn’t being installed.');
  const next = { ...config, install: { ...config.install, ...patch } };
  if (patch.step) {
    next.install.stepSince = Date.now();
    // In the journal, for how long each step took.
    console.log(`vms: ${id} installing: ${patch.step}`);
  }
  if (patch.error) console.warn(`vms: ${id} installing failed at ${next.install.step}: ${patch.error}`);
  await writeConfig(id, next);
  changed();
  return next;
}

/** A new machine, sized to this computer, with the system on it to come. */
async function install(which: unknown, options: unknown): Promise<VmInfo> {
  const info = installer(which);
  const opts = (options ?? {}) as VmInstallOptions;
  const iso = opts.iso === undefined ? null : cleanPath(opts.iso);
  if (opts.iso !== undefined && (!iso || !fs.existsSync(iso))) throw new Error('That disc image doesn’t exist.');
  const host = status();
  const taken = new Set((await ids()).map((n) => n.toLowerCase()));
  let name = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : info.name;
  if (!(typeof opts.name === 'string' && opts.name.trim())) for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${info.name} ${n}`;
  const hw = info.hardware;
  const created = await create({
    name,
    os: hw.os,
    system: which as VmInstallerId,
    // Half of this computer, up to what the system makes good use of.
    memoryMiB: opts.memoryMiB ?? Math.max(hw.minMemoryMiB, Math.min(8192, Math.floor(host.hostMemoryMiB / 2 / 512) * 512)),
    cpus: opts.cpus ?? Math.max(1, Math.min(4, Math.floor(host.hostCpus / 2))),
    diskGiB: opts.diskGiB ?? hw.diskGiB,
    firmware: 'uefi',
    // What's missing, Windows' answer file tells Setup not to check for.
    secureBoot: hw.secureBoot && host.secureBoot,
    tpm: hw.tpm && host.tpm,
    cdrom: null,
    network: true,
    forwards: [],
    // macOS has no driver for QEMU's sound card.
    audio: hw.os !== 'macos',
    // A Mac draws on this computer's GPU where it can (qemuArgs).
    gpu: hw.os === 'macos',
  } satisfies NewVm);
  const config = await readConfig(created.id);
  config.install = { installer: which as VmInstallerId, label: info.name, step: 'download', stepSince: Date.now(), iso, download: null, boot: null, error: null };
  await writeConfig(created.id, config);
  void runInstall(created.id);
  return (await list()).find((v) => v.id === created.id) ?? created;
}

/** Get the disc image (downloading it unless it's the user's), then start the installer. */
async function runInstall(id: string): Promise<void> {
  if (installing.has(id)) return;
  const live: LiveInstall = { phase: 'resolving', received: 0, total: 0, abort: new AbortController() };
  installing.set(id, live);
  changed();
  try {
    let config = await readConfig(id);
    const stored = config.install;
    if (!stored || stored.step !== 'download') return;
    const info = installer(stored.installer);
    let iso = stored.iso;
    if (!iso) {
      const release = await info.resolve();
      await writeInstall(id, { label: release.label, download: release.file.name });
      iso = await download(
        release.file,
        (phase, received, total) => {
          Object.assign(live, { phase, received, total });
          changed();
        },
        live.abort.signal,
      );
    }
    live.phase = 'verifying';
    changed();
    let boot: InstallBoot;
    // A way in over SSH with a key only Din has, for `din vms ssh`: not on
    // Windows, whose OpenSSH server is a download of its own.
    const sshKey = stored.installer === 'windows' ? null : await ensureSshKey(id).catch((error) => {
      console.warn(`vms: ${id} gets no SSH key`, error);
      return null;
    });
    if (stored.installer === 'macos') {
      await prepareOpenCore(openCoreDir(id), config.uuid, live.abort.signal);
      boot = await prepareMacos(iso, installDir(id), sshKey);
    } else if (stored.installer === 'windows') {
      boot = await prepareWindows(iso, installDir(id));
    } else {
      boot = await prepareLinux(stored.installer, iso, installDir(id), sshKey);
    }
    if (sshKey) {
      const latest = await readConfig(id);
      await writeConfig(id, { ...latest, ssh: { user: account().username } });
    }
    if (live.abort.signal.aborted) return;
    config = await readConfig(id);
    // macOS's recovery image goes in as a disk, not a disc.
    const cdrom = boot.disk ? config.cdrom : iso;
    await writeConfig(id, { ...config, cdrom, install: { ...config.install!, step: 'install', stepSince: Date.now(), boot, error: null } });
    console.log(`vms: ${id} installing: install`);
    installing.delete(id);
    void keepOnlyUsedDownloads();
    await start(id);
  } catch (error) {
    if (live.abort.signal.aborted || !fs.existsSync(configPath(id))) return;
    console.error(`vms: installing ${id} failed`, error);
    await writeInstall(id, { error: error instanceof Error ? error.message : String(error) }).catch(() => {});
  } finally {
    if (installing.get(id) === live) installing.delete(id);
    changed();
  }
}

/** The installer turned the machine off: take the disc out and start the new system. */
async function finishInstall(id: string): Promise<void> {
  try {
    const config = await readConfig(id);
    delete config.install;
    await writeConfig(id, { ...config, cdrom: null });
    installWatches.delete(id);
    console.log(`vms: ${id} installed`);
    await fsp.rm(installDir(id), { recursive: true, force: true });
    void keepOnlyUsedDownloads();
    changed();
    await start(id);
  } catch (error) {
    console.error(`vms: finishing installing ${id} failed`, error);
    errors.set(id, error instanceof Error ? error.message : String(error));
    changed();
  }
}

async function retryInstall(id: string, options: unknown): Promise<void> {
  const config = await readConfig(id);
  if (!config.install) throw new Error('It isn’t being installed.');
  if (machines.has(id)) throw new Error('Turn it off first.');
  const opts = (options ?? {}) as VmInstallOptions;
  const iso = opts.iso === undefined ? config.install.iso : cleanPath(opts.iso);
  if (iso && !fs.existsSync(iso)) throw new Error('That disc image doesn’t exist.');
  await writeInstall(id, { step: 'download', iso, boot: null, error: null });
  void runInstall(id);
}

async function cancelInstall(id: string): Promise<void> {
  const config = await readConfig(id);
  if (!config.install) throw new Error('It isn’t being installed.');
  installing.get(id)?.abort.abort();
  if (machines.has(id)) await forceStop(id);
  installWatches.delete(id);
  // Nothing on it yet to keep.
  await fsp.rm(dirOf(id), { recursive: true, force: true });
  errors.delete(id);
  const name = config.install.download;
  if (name) {
    const others = await Promise.all((await ids()).map((other) => readConfig(other).then((c) => c.install?.download, () => null)));
    if (!others.includes(name)) forgetPartial(name);
  }
  changed();
}

/** Throw away downloads no machine is installing from, or has in its CD drive. */
async function keepOnlyUsedDownloads(): Promise<void> {
  const keep = new Set<string>();
  for (const id of await ids()) {
    const config = await readConfig(id).catch(() => null);
    if (config?.cdrom?.startsWith(INSTALLERS_DIR)) keep.add(config.cdrom);
    const disk = config?.install && config.install.step !== 'download' ? config.install.boot?.disk : undefined;
    if (disk?.startsWith(INSTALLERS_DIR)) keep.add(disk);
    if (config?.install?.download && config.install.step === 'download') keep.add(path.join(INSTALLERS_DIR, config.install.download));
  }
  await pruneDownloads(keep);
}

/**
 * Windows Setup is done (it said so on the serial port, at its first
 * logon): take the disc and answer drive out while it runs, and it's an
 * ordinary machine.
 */
async function finishSaidInstall(id: string, m: Machine): Promise<void> {
  try {
    const config = await readConfig(id);
    delete config.install;
    await writeConfig(id, { ...config, cdrom: null });
    installWatches.delete(id);
    console.log(`vms: ${id} installed`);
    // The machine's own copy too, so its settings don't read as changed.
    delete m.config.install;
    m.config.cdrom = null;
    if (m.qmp) {
      await changeMedium(id, null).catch(() => {});
      await m.qmp.execute('device_del', { id: 'seeddev' }).catch(() => {});
    }
    await fsp.rm(installDir(id), { recursive: true, force: true });
    void keepOnlyUsedDownloads();
  } catch (error) {
    console.error(`vms: finishing installing ${id} failed`, error);
  }
  changed();
}

/**
 * Windows' disc says "Press any key to boot from CD or DVD" and gives up
 * after a few seconds: press Enter for it while the firmware gets there.
 * Once Windows is on the disk, the disk starts first and this goes unread.
 */
async function pressAnyKey(m: Machine): Promise<void> {
  for (const until = Date.now() + 25_000; Date.now() < until && m.qmp && !m.qmp.closed; ) {
    await m.qmp.execute('send-key', { keys: [{ type: 'qcode', data: 'ret' }] }).catch(() => {});
    await new Promise((r) => setTimeout(r, 700));
  }
}

/**
 * Recovery has no answer file: once it's showing, open its Terminal
 * (Shift-Command-T) and, once the Terminal's window has appeared, type the
 * command that runs one of vm-installers' scripts, until it's `begun`.
 * Nothing's typed into Recovery's own window, where Return would choose
 * what's selected.
 */
async function typeInRecovery(m: Machine, command: string, begun: () => Promise<boolean>): Promise<void> {
  const file = path.join(m.rundir, 'screen.ppm');
  const live = () => !!m.qmp && !m.qmp.closed;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let last: Screen | null = null;
  for (const until = Date.now() + 20 * 60_000; Date.now() < until && live(); ) {
    await sleep(5000);
    if (await begun()) return;
    const before = await screenshot(m, file);
    // Recovery, and settled: nothing else is opening by itself.
    const settled = !!before && !!last && recoveryShowing(before) && !windowOpened(last, before);
    last = before;
    if (!before || !settled) continue;
    await sendKeys(m, ['shift', 'meta_l', 't']);
    // Terminal can take a while to open the first time (well over 3 s on
    // the GPU), and pressing the keys again once it's in front only shows
    // or hides its tab bar, so wait for its window as long as it takes.
    let after: Screen | null = null;
    for (let waited = 0; waited < 30_000 && live(); waited += 2000) {
      await sleep(2000);
      after = await screenshot(m, file);
      if (after && windowOpened(before, after)) break;
    }
    last = after;
    if (!after || !windowOpened(before, after)) continue;
    // And settled, so the first keys aren't typed while it's still drawing.
    await sleep(1500);
    await typeText(m, `${command}\n`);
    // The script says it's begun at once; the disk fills within a minute or two.
    await sleep(45_000);
    last = null;
  }
}

/**
 * Whether Din's script in Recovery has begun: it says so on the serial port,
 * or Apple's installer is filling the disk (an erased one holds a few MB).
 */
async function macosBegun(m: Machine): Promise<boolean> {
  if ((await fsp.readFile(path.join(m.rundir, 'serial.log'), 'latin1').catch(() => '')).includes(MACOS_STARTED)) return true;
  return (await diskSize(m.config.name)).used > 1024 ** 3;
}

/** What's left of installing macOS, for the step it's at, once it's running. */
function watchMacosSetup(id: string, m: Machine): void {
  const install = m.config.install;
  if (install?.installer !== 'macos' || install.error) return;
  const said = async (what: string) => (await fsp.readFile(path.join(m.rundir, 'serial.log'), 'latin1').catch(() => '')).includes(what);
  if (install.step === 'install') void typeInRecovery(m, MACOS_COMMAND, () => macosBegun(m));
  else if (install.step === 'apple') void awaitSetupAssistant(id, m);
  else if (install.step === 'finish') void typeInRecovery(m, MACOS_FINISH_COMMAND, () => said(MACOS_FINISHING));
}

/**
 * macOS's installer restarting the machine, once Din's script has begun, is
 * Apple's installer taking over: it goes on from the disk by itself, on the
 * screen, restarting a few times, until Setup Assistant shows.
 */
async function installerRestarted(id: string, m: Machine): Promise<void> {
  const install = m.config.install;
  if (install?.step !== 'install' || install.installer !== 'macos' || finishing.has(id)) return;
  if (!(await macosBegun(m)) || finishing.has(id)) return;
  finishing.add(id);
  try {
    await writeInstall(id, { step: 'apple' });
    m.config.install = { ...install, step: 'apple' };
    await m.qmp?.execute('device_del', { id: 'seeddev' }).catch(() => {});
  } catch (error) {
    console.error(`vms: installing ${id} went wrong`, error);
    return;
  } finally {
    finishing.delete(id);
  }
  void awaitSetupAssistant(id, m);
}

/**
 * Once Setup Assistant shows, macOS is on the disk: start the machine
 * again in Din's recovery image to set it up in Setup Assistant's place
 * (vm-installers' macosFinishScript). Seen twice, ten seconds apart, so a
 * frame on its way somewhere else isn't taken for it. The pointer is
 * nudged before each look, as macOS turns the display off after a few
 * idle minutes, Setup Assistant's too, and a black screen hides it.
 */
async function awaitSetupAssistant(id: string, m: Machine): Promise<void> {
  const file = path.join(m.rundir, 'screen.ppm');
  const live = () => !!m.qmp && !m.qmp.closed && machines.get(id) === m && m.config.install?.step === 'apple';
  let seen = 0;
  let nudge = 0;
  while (live()) {
    await new Promise((r) => setTimeout(r, 10_000));
    if (!live() || m.state !== 'running') continue;
    // Off to the right, clear of Setup Assistant's card, so nothing shows a tooltip.
    await m.qmp!.execute('input-send-event', {
      events: [
        { type: 'abs', data: { axis: 'x', value: Math.round(0x7fff * 0.93) } },
        { type: 'abs', data: { axis: 'y', value: Math.round(0x7fff * (0.5 + 0.01 * (nudge++ % 2))) } },
      ],
    }).catch(() => {});
    await sleep(1000);
    const screen = await screenshot(m, file);
    seen = screen && setupAssistantShowing(screen) ? seen + 1 : 0;
    if (seen < 2 || finishing.has(id)) continue;
    finishing.add(id);
    try {
      await forceStop(id);
      await writeInstall(id, { step: 'finish' });
      await start(id);
    } catch (error) {
      console.error(`vms: finishing installing ${id} failed`, error);
      errors.set(id, error instanceof Error ? error.message : String(error));
      changed();
    } finally {
      finishing.delete(id);
    }
    return;
  }
}

interface Screen {
  width: number;
  height: number;
  /** RGB, a row at a time. */
  pixels: Buffer;
}

/** What's on the machine's screen now, from QEMU's screendump (a PPM). */
async function screenshot(m: Machine, file: string): Promise<Screen | null> {
  try {
    await m.qmp!.execute('screendump', { filename: file });
    const ppm = await fsp.readFile(file);
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.toString('latin1', 0, 32));
    if (!header) return null;
    return { width: Number(header[1]), height: Number(header[2]), pixels: ppm.subarray(header[0].length) };
  } catch {
    return null;
  } finally {
    void fsp.rm(file, { force: true });
  }
}

const pixelAt = (screen: Screen, x: number, y: number) => {
  const at = (y * screen.width + x) * 3;
  return [screen.pixels[at], screen.pixels[at + 1], screen.pixels[at + 2]];
};

/**
 * Whether Recovery's menu bar is up: light text at its left on a dark bar
 * (at either scale macOS draws it). Before, the screen is plain grey, or
 * black: OpenCore's text and the Apple logo are on black, and a key
 * pressed then would stop OpenCore at its menu.
 */
function recoveryShowing(screen: Screen): boolean {
  let light = 0;
  for (let y = 4; y < 48; y++) for (let x = 40; x < 480; x++) if (pixelAt(screen, x, y).every((c) => c > 200)) light++;
  let bar = 0;
  let samples = 0;
  for (let x = screen.width / 2; x < screen.width - 200; x += 8, samples++) bar += Math.max(...pixelAt(screen, x, 10));
  return light > 30 && bar / samples > 12 && bar / samples < 90;
}

/** The share of a part of the screen (given in fractions of it) that's grey within `lo`-`hi`. */
function greyShare(screen: Screen, x0: number, x1: number, y0: number, y1: number, lo: number, hi: number): number {
  let grey = 0;
  let samples = 0;
  for (let y = Math.floor(y0 * screen.height); y < y1 * screen.height; y += 4) {
    for (let x = Math.floor(x0 * screen.width); x < x1 * screen.width; x += 4, samples++) {
      const rgb = pixelAt(screen, x, y);
      if (Math.min(...rgb) >= lo && Math.max(...rgb) <= hi && Math.max(...rgb) - Math.min(...rgb) < 10) grey++;
    }
  }
  return samples ? grey / samples : 0;
}

/**
 * Whether Setup Assistant is showing. On VGA it's a light card in the
 * middle of a light grey screen, with a darker grey band along its foot
 * for its buttons, on every page (dimmed under a sheet, too). On the GPU
 * it's a white card over the wallpaper, which is anything but grey. The
 * installer's screens before it are one color with the Apple logo in the
 * middle, black or grey.
 */
function setupAssistantShowing(screen: Screen): boolean {
  const sides = Math.min(greyShare(screen, 0.015, 0.17, 0.3, 0.7, 205, 245), greyShare(screen, 0.83, 0.985, 0.3, 0.7, 205, 245));
  const card = greyShare(screen, 0.2, 0.8, 0.19, 0.75, 185, 255);
  const foot = greyShare(screen, 0.23, 0.68, 0.81, 0.86, 90, 175);
  if (sides > 0.9 && card > 0.6 && foot > 0.6) return true;
  const white = greyShare(screen, 0.34, 0.66, 0.26, 0.74, 225, 255);
  const plain = Math.max(greyShare(screen, 0.015, 0.17, 0.3, 0.7, 0, 255), greyShare(screen, 0.83, 0.985, 0.3, 0.7, 0, 255));
  return white > 0.7 && plain < 0.5;
}

/** Whether a window appeared between two screenshots: a good part of the screen changed. */
function windowOpened(before: Screen, after: Screen): boolean {
  if (before.width !== after.width || before.height !== after.height) return false;
  let changed = 0;
  let samples = 0;
  // Faint changes count: Terminal's window is translucent, dark over dark.
  for (let at = 0; at + 2 < before.pixels.length; at += 3 * 16, samples++) {
    const diff = [0, 1, 2].reduce((n, c) => n + Math.abs(before.pixels[at + c] - after.pixels[at + c]), 0);
    if (diff > 24) changed++;
  }
  return changed / samples > 0.05;
}

async function sendKeys(m: Machine, keys: string[]): Promise<void> {
  await m.qmp?.execute('send-key', { keys: keys.map((data) => ({ type: 'qcode', data })) }).catch(() => {});
}

/** The keys a character is on a US keyboard (QEMU's qcodes), or null for one it hasn't. */
function charKeys(char: string): string[] | null {
  if (/^[a-z0-9]$/.test(char)) return [char];
  if (/^[A-Z]$/.test(char)) return ['shift', char.toLowerCase()];
  if (US_KEYS[char]) return [US_KEYS[char]];
  if (US_SHIFTED[char]) return ['shift', US_SHIFTED[char]];
  return null;
}
const US_KEYS: Record<string, string> = {
  ' ': 'spc', '\n': 'ret', '\t': 'tab', '-': 'minus', '=': 'equal', '[': 'bracket_left', ']': 'bracket_right', '\\': 'backslash',
  ';': 'semicolon', "'": 'apostrophe', '`': 'grave_accent', ',': 'comma', '.': 'dot', '/': 'slash',
};
const US_SHIFTED: Record<string, string> = {
  '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  _: 'minus', '+': 'equal', '{': 'bracket_left', '}': 'bracket_right', '|': 'backslash', ':': 'semicolon', '"': 'apostrophe',
  '~': 'grave_accent', '<': 'comma', '>': 'dot', '?': 'slash',
};

/** Type plain ASCII on a US keyboard, as macOS starts with. */
async function typeText(m: Machine, text: string, holdMs?: number): Promise<void> {
  for (const char of text) {
    const keys = charKeys(char);
    if (!keys) continue;
    if (holdMs === undefined) await sendKeys(m, keys);
    else await m.qmp?.execute('send-key', { keys: keys.map((data) => ({ type: 'qcode', data })), 'hold-time': holdMs }).catch(() => {});
    await new Promise((r) => setTimeout(r, holdMs === undefined ? 40 : holdMs + 15));
  }
}

// ---------------------------------------------------------------------------
// Seeing and driving a machine (`din vms shot|key|type|click|…`): its screen
// and its keyboard and tablet, through QMP, as a person at its window has
// them. Points are the screenshot's pixels.
// ---------------------------------------------------------------------------

/** A running machine, as the screen and input need it. */
function onScreen(id: string): Machine {
  const m = machine(id);
  if (m.state !== 'running' && m.state !== 'paused') throw new Error('It isn’t running: start it first.');
  return m;
}

async function screenNow(m: Machine): Promise<Screen> {
  const screen = await screenshot(m, path.join(m.rundir, `screen-${randomUUID()}.ppm`));
  if (!screen || screen.width === 0) throw new Error('Its screen couldn’t be read.');
  return screen;
}

/** Its screen as a PNG in `file` (default: one for the machine in the temporary folder). */
async function screenshotPng(id: string, file: unknown): Promise<VmScreenshot> {
  const m = onScreen(id);
  const screen = await screenNow(m);
  const { width, height, pixels } = screen;
  const bgra = Buffer.alloc(width * height * 4);
  for (let i = 0, o = 0; o < bgra.length; i += 3, o += 4) {
    bgra[o] = pixels[i + 2];
    bgra[o + 1] = pixels[i + 1];
    bgra[o + 2] = pixels[i];
    bgra[o + 3] = 255;
  }
  const out = typeof file === 'string' && path.isAbsolute(file) ? file : path.join(os.tmpdir(), `din-vm-${m.config.uuid}.png`);
  await fsp.writeFile(out, nativeImage.createFromBitmap(bgra, { width, height }).toPNG());
  return { path: out, width, height };
}

const KEY_NAMES: Record<string, string> = {
  cmd: 'meta_l', command: 'meta_l', super: 'meta_l', win: 'meta_l', windows: 'meta_l', meta: 'meta_l',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', shift: 'shift',
  return: 'ret', enter: 'ret', esc: 'esc', escape: 'esc', tab: 'tab', space: 'spc', backspace: 'backspace',
  delete: 'delete', del: 'delete', up: 'up', down: 'down', left: 'left', right: 'right', home: 'home', end: 'end',
  pageup: 'pgup', pagedown: 'pgdn', insert: 'insert', capslock: 'caps_lock', menu: 'menu', plus: 'equal',
};

/** A combination ("cmd+shift+g", "return", "f5") as the qcodes held down together. */
function comboKeys(combo: string): string[] {
  const keys: string[] = [];
  for (const part of combo.split('+')) {
    const name = part.toLowerCase();
    const named = KEY_NAMES[name] ?? (/^f([1-9]|1[0-2])$/.test(name) ? name : null);
    const these = named ? [named] : part.length === 1 ? charKeys(part) : null;
    if (!these) throw new Error(`Din doesn’t know the key “${part}”.`);
    for (const key of these) if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** Press each combination in turn. */
async function pressKeys(id: string, combos: unknown): Promise<void> {
  const m = onScreen(id);
  if (!Array.isArray(combos) || combos.length === 0 || !combos.every((c) => typeof c === 'string' && c)) throw new Error('Say which keys to press.');
  const keys = combos.map((combo: string) => comboKeys(combo));
  for (const combo of keys) {
    await m.qmp!.execute('send-key', { keys: combo.map((data) => ({ type: 'qcode', data })), 'hold-time': 60 });
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Type text on its US keyboard. */
async function typeInto(id: string, text: unknown): Promise<void> {
  const m = onScreen(id);
  if (typeof text !== 'string' || !text) throw new Error('Say what to type.');
  const missing = [...new Set([...text].filter((c) => !charKeys(c)))];
  if (missing.length) throw new Error(`There’s no key for ${missing.map((c) => `“${c}”`).join(' ')} on a US keyboard: type ASCII alone, or paste the rest over SSH.`);
  await typeText(m, text, 25);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Move, click, drag or scroll with its tablet. */
async function pointer(id: string, input: unknown): Promise<void> {
  const m = onScreen(id);
  const a = (input ?? {}) as Partial<VmPointerAction>;
  const screen = await screenNow(m);
  const coord = (value: unknown, size: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= size) {
      throw new Error(`Points are on its ${screen.width}×${screen.height} screen, as its screenshot has it.`);
    }
    return Math.round((value * 0x7fff) / Math.max(1, size - 1));
  };
  const send = (events: unknown[]) => m.qmp!.execute('input-send-event', { events });
  const to = (x: unknown, y: unknown) =>
    send([
      { type: 'abs', data: { axis: 'x', value: coord(x, screen.width) } },
      { type: 'abs', data: { axis: 'y', value: coord(y, screen.height) } },
    ]);
  const button = (name: string, down: boolean) => send([{ type: 'btn', data: { button: name, down } }]);
  const which = a.button === 'right' || a.button === 'middle' ? a.button : 'left';

  if (a.kind === 'move') {
    await to(a.x, a.y);
  } else if (a.kind === 'click') {
    const count = Number.isInteger(a.count) && a.count! > 0 && a.count! <= 3 ? a.count! : 1;
    await to(a.x, a.y);
    await sleep(60);
    for (let i = 0; i < count; i++) {
      await button(which, true);
      await sleep(50);
      await button(which, false);
      await sleep(80);
    }
  } else if (a.kind === 'drag') {
    const [x0, y0] = [coord(a.x, screen.width), coord(a.y, screen.height)];
    const [x1, y1] = [coord(a.toX, screen.width), coord(a.toY, screen.height)];
    const at = (x: number, y: number) => send([{ type: 'abs', data: { axis: 'x', value: x } }, { type: 'abs', data: { axis: 'y', value: y } }]);
    await at(x0, y0);
    await sleep(100);
    await button(which, true);
    await sleep(150);
    for (let i = 1; i <= 20; i++) {
      await at(Math.round(x0 + ((x1 - x0) * i) / 20), Math.round(y0 + ((y1 - y0) * i) / 20));
      await sleep(20);
    }
    await sleep(150);
    await button(which, false);
  } else if (a.kind === 'scroll') {
    const amount = typeof a.amount === 'number' && Number.isInteger(a.amount) ? Math.max(-100, Math.min(100, a.amount)) : 0;
    if (!amount) throw new Error('Say how far to scroll.');
    await to(a.x, a.y);
    for (let i = 0; i < Math.abs(amount); i++) {
      await button(amount > 0 ? 'wheel-down' : 'wheel-up', true);
      await button(amount > 0 ? 'wheel-down' : 'wheel-up', false);
      await sleep(30);
    }
  } else {
    throw new Error('Say whether to move, click, drag or scroll.');
  }
}

const finishing = new Set<string>();

// While an installer runs, how far along it is (its disk filling) changes by
// itself; and Windows Setup may have said it's done, or macOS's script that
// it couldn't go on.
setInterval(() => {
  let busy = false;
  for (const [id, m] of machines) {
    const install = m.config.install;
    if (!install || install.step === 'download' || m.state !== 'running') continue;
    busy = true;
    if (install.step === 'apple' || install.boot?.kernel || finishing.has(id)) continue;
    void fsp.readFile(path.join(m.rundir, 'serial.log'), 'utf8').then(
      (text) => {
        if (finishing.has(id)) return;
        const failed = new RegExp(`^${MACOS_FAILED} (.*)$`, 'm').exec(text);
        if (failed && install.installer === 'macos' && !install.error) {
          install.error = failed[1].trim();
          void writeInstall(id, { error: install.error }).catch(() => {});
        }
        if (install.installer === 'macos' || install.step !== 'install' || !text.includes(WINDOWS_READY)) return;
        finishing.add(id);
        void finishSaidInstall(id, m).finally(() => finishing.delete(id));
      },
      () => {},
    );
  }
  if (busy) changed();
}, 3000).unref();

/**
 * An installer that's stopped getting anywhere: nothing written to the disk
 * to speak of, nothing new on the screen and nothing on the serial port for
 * this long. Apple's installer goes quiet for minutes at a time, never half
 * an hour.
 */
const INSTALL_STALL_MS = 30 * 60_000;
/** Less than this written is a system idling (logs, caches), not installing. */
const INSTALL_STALL_WRITES = 256 * 1024 ** 2;

interface InstallWatch {
  step: StoredInstall['step'];
  /** When it last got somewhere, and how things stood then. */
  since: number;
  written: number;
  serial: number;
  /**
   * The screens seen since: a screen that's only one of these isn't
   * anything new (Din's own pointer nudges, a blinking cursor).
   */
  screens: Set<string>;
  /** It's been restarted once for this step already. */
  restarted: boolean;
}

const installWatches = new Map<string, InstallWatch>();

async function bytesWritten(m: Machine): Promise<number> {
  const stats = (await m.qmp!.execute('query-blockstats').catch(() => [])) as { device?: string; stats?: { wr_bytes?: number } }[];
  return stats.find((s) => s.device === 'disk0')?.stats?.wr_bytes ?? 0;
}

/**
 * Din can't always tell where an installer has got to (its screen may be
 * one Din doesn't know), so an install that's stopped getting anywhere is
 * restarted once, which gets most of them going again (Recovery runs Din's
 * script again; macOS starts from its disk; Linux's installer begins
 * again), and if it's stuck after that too, it's failed, with Try Again,
 * rather than looking busy for hours.
 */
async function watchInstall(id: string, m: Machine): Promise<void> {
  const install = m.config.install;
  if (!install || install.step === 'download' || install.error || m.state !== 'running' || !m.qmp || finishing.has(id)) return;
  const now = Date.now();
  const written = await bytesWritten(m);
  const serial = await fsp.stat(path.join(m.rundir, 'serial.log')).then((s) => s.size, () => 0);
  const screen = await screenshot(m, path.join(m.rundir, 'watch.ppm'));
  const look = screen ? createHash('sha1').update(screen.pixels).digest('hex') : '';
  const watch = installWatches.get(id);
  // A new step, or Din's own restart: QEMU's counters start again.
  if (!watch || watch.step !== install.step || written < watch.written) {
    installWatches.set(id, { step: install.step, since: now, written, serial, screens: new Set([look]), restarted: watch?.step === install.step && watch.restarted });
    return;
  }
  if (written - watch.written > INSTALL_STALL_WRITES || serial !== watch.serial || !watch.screens.has(look)) {
    Object.assign(watch, { since: now, written, serial, screens: new Set([look]) });
    return;
  }
  if (now - watch.since < INSTALL_STALL_MS || finishing.has(id)) return;
  const minutes = Math.round(INSTALL_STALL_MS / 60_000);
  finishing.add(id);
  try {
    if (!watch.restarted) {
      console.warn(`vms: ${id} installing: nothing's changed at ${install.step} for ${minutes} minutes; restarting it`);
      watch.restarted = true;
      watch.since = now;
      await forceStop(id);
      await start(id);
    } else {
      const error = `It stopped getting anywhere: nothing on its screen or disk changed for ${minutes} minutes, even after it was restarted.`;
      install.error = error;
      await writeInstall(id, { error });
      installWatches.delete(id);
      await forceStop(id);
    }
  } catch (error) {
    console.error(`vms: ${id} installing: restarting it failed`, error);
  } finally {
    finishing.delete(id);
  }
}

setInterval(() => {
  for (const [id, m] of machines) void watchInstall(id, m).catch((error) => console.error(`vms: watching ${id} install failed`, error));
}, 60_000).unref();

/** Downloads cut off by Din stopping carry on. */
async function resumeInstalls(): Promise<void> {
  for (const id of await ids()) {
    const config = await readConfig(id).catch(() => null);
    if (config?.install?.step === 'download' && !config.install.error) void runInstall(id);
  }
}

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

interface ImageSnapshot {
  name: string;
  'date-sec': number;
  'date-nsec': number;
  'vm-state-size': number;
}

async function imageSnapshots(file: string): Promise<ImageSnapshot[]> {
  if (!fs.existsSync(file)) return [];
  const json = JSON.parse(await qemuImg('info', '-U', '--output=json', file)) as { snapshots?: ImageSnapshot[] };
  return json.snapshots ?? [];
}

/** Snapshots on the disk, with the memory QEMU saved in whichever image it chose (often the firmware's variables). */
async function snapshots(id: string): Promise<VmSnapshot[]> {
  const [disk, vars] = await Promise.all([imageSnapshots(diskPath(id)), imageSnapshots(varsPath(id))]);
  const varsState = new Map(vars.map((s) => [s.name, s['vm-state-size']]));
  return disk
    .map((s) => ({
      name: s.name,
      date: s['date-sec'] * 1000 + Math.floor(s['date-nsec'] / 1e6),
      stateBytes: Math.max(s['vm-state-size'], varsState.get(s.name) ?? 0),
    }))
    .sort((a, b) => a.date - b.date);
}

function requireSnapshotName(name: unknown): string {
  if (typeof name !== 'string' || !SNAPSHOT_NAME.test(name)) throw new Error('Give the snapshot a name (without quotes or backslashes).');
  return name;
}

/** The images a snapshot lives in, while the machine's off. */
async function snapshotImages(id: string): Promise<string[]> {
  return fs.existsSync(varsPath(id)) ? [diskPath(id), varsPath(id)] : [diskPath(id)];
}

async function takeSnapshot(id: string, name: unknown): Promise<void> {
  const tag = requireSnapshotName(name);
  if ((await snapshots(id)).some((s) => s.name === tag)) throw new Error(`There’s already a snapshot called “${tag}”.`);
  const m = machines.get(id);
  if (m) {
    if (!m.qmp || m.state === 'starting' || m.state === 'stopping') throw new Error('Wait until it’s running.');
    // reims-vgpu's device holds the GPU's state, which QEMU can't save.
    if (m.graphics === 'gpu') throw new Error('A Mac on this computer’s GPU can’t be saved while it runs: turn it off to take a snapshot.');
    await m.qmp.human(`savevm "${tag}"`);
  } else {
    for (const image of await snapshotImages(id)) await qemuImg('snapshot', '-c', tag, image);
  }
  changed();
}

async function restoreSnapshot(id: string, name: unknown): Promise<void> {
  const tag = requireSnapshotName(name);
  const snapshot = (await snapshots(id)).find((s) => s.name === tag);
  if (!snapshot) throw new Error('No such snapshot.');
  const m = machines.get(id);
  if (snapshot.stateBytes > 0) {
    // Taken running: it comes back running, on QEMU's VGA, where it was
    // saved (start), so one on the GPU starts again for it.
    if (m?.qmp && m.state !== 'starting' && m.graphics === 'vga') await m.qmp.human(`loadvm "${tag}"`);
    else {
      if (m) await forceStop(id);
      await start(id, tag);
    }
  } else {
    // Taken off: it's turned off, and its disks go back.
    if (m) await forceStop(id);
    for (const image of await snapshotImages(id)) {
      if ((await imageSnapshots(image)).some((s) => s.name === tag)) await qemuImg('snapshot', '-a', tag, image);
    }
  }
  changed();
}

async function deleteSnapshot(id: string, name: unknown): Promise<void> {
  const tag = requireSnapshotName(name);
  const m = machines.get(id);
  if (m?.qmp) {
    await m.qmp.human(`delvm "${tag}"`);
  } else {
    for (const image of await snapshotImages(id)) {
      if ((await imageSnapshots(image)).some((s) => s.name === tag)) await qemuImg('snapshot', '-d', tag, image);
    }
  }
  changed();
}

// ---------------------------------------------------------------------------
// The screen
// ---------------------------------------------------------------------------

interface Display {
  id: string;
  socket: net.Socket;
  /** The bridge sender that opened it: only it may write, and it hears the bytes. */
  owner: Electron.WebContents;
}

const displays = new Map<number, Display>();
let nextDisplay = 1;
const MAX_DISPLAY_WRITE = 1024 * 1024;

async function openDisplay(id: string, owner: Electron.WebContents): Promise<number> {
  const m = machine(id);
  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.createConnection(path.join(m.rundir, 'vnc.sock'));
    s.once('connect', () => resolve(s));
    s.once('error', reject);
  });
  socket.setNoDelay(true);
  const conn = nextDisplay++;
  displays.set(conn, { id, socket, owner });
  socket.on('data', (chunk) => {
    if (owner.isDestroyed()) closeDisplay(conn);
    else owner.send('vms:display', conn, chunk);
  });
  socket.on('close', () => {
    if (!displays.has(conn)) return;
    displays.delete(conn);
    if (!owner.isDestroyed()) owner.send('vms:displayClosed', conn);
  });
  socket.on('error', () => {});
  return conn;
}

function closeDisplay(conn: number): void {
  const d = displays.get(conn);
  if (!d) return;
  displays.delete(conn);
  d.socket.destroy();
  if (!d.owner.isDestroyed()) d.owner.send('vms:displayClosed', conn);
}

// Screens whose windows went away without saying so.
setInterval(() => {
  for (const [conn, d] of displays) if (d.owner.isDestroyed()) closeDisplay(conn);
}, 10_000).unref();

// ---------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------

export function registerVmsHandlers(options: Deps): void {
  deps = options;
  const { assertShellSender } = options;

  const handle = (channel: string, fn: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      assertShellSender(event);
      return fn(...args);
    });
  };
  /** A channel acting on one machine, named by its first argument. */
  const handleVm = (channel: string, fn: (id: string, ...args: unknown[]) => unknown) =>
    handle(channel, async (id, ...args) => {
      await rediscover();
      return fn(requireId(id), ...args);
    });

  handle('vms:status', () => status());
  handle('vms:list', () => list());
  handle('vms:create', (input) => create(input));
  handle('vms:install', (which, options) => install(which, options));
  handleVm('vms:retryInstall', (id, options) => retryInstall(id, options));
  handleVm('vms:cancelInstall', (id) => cancelInstall(id));
  handleVm('vms:update', (id, patch) => update(id, patch));
  handleVm('vms:remove', (id) => remove(id));
  handleVm('vms:start', (id) => start(id));
  handleVm('vms:shutdown', (id) => shutdown(id));
  handleVm('vms:forceStop', (id) => forceStop(id));
  handleVm('vms:pause', (id) => machine(id).qmp!.execute('stop').then(() => undefined));
  handleVm('vms:resume', (id) => machine(id).qmp!.execute('cont').then(() => undefined));
  handleVm('vms:reset', (id) => machine(id).qmp!.execute('system_reset').then(() => undefined));
  handleVm('vms:setCdrom', (id, file) => setCdrom(id, file));
  handleVm('vms:resizeDisk', (id, gib) => resizeDisk(id, gib));
  handleVm('vms:snapshots', (id) => snapshots(id));
  handleVm('vms:takeSnapshot', (id, name) => takeSnapshot(id, name));
  handleVm('vms:restoreSnapshot', (id, name) => restoreSnapshot(id, name));
  handleVm('vms:deleteSnapshot', (id, name) => deleteSnapshot(id, name));
  // For `din vms`, the desktop's alone: not in the app's bridge (din-apps.mts).
  handleVm('vms:screenshot', (id, file) => screenshotPng(id, file));
  handleVm('vms:pressKeys', (id, combos) => pressKeys(id, combos));
  handleVm('vms:typeText', (id, text) => typeInto(id, text));
  handleVm('vms:pointer', (id, input) => pointer(id, input));
  handleVm('vms:ssh', (id) => sshInfo(id));

  ipcMain.handle('vms:openDisplay', async (event, id: unknown) => {
    assertShellSender(event);
    await rediscover();
    return openDisplay(requireId(id), event.sender);
  });
  ipcMain.on('vms:displayWrite', (event, conn: unknown, data: unknown) => {
    assertShellSender(event);
    const d = typeof conn === 'number' ? displays.get(conn) : undefined;
    if (!d || d.owner.id !== event.sender.id || !(data instanceof Uint8Array) || data.byteLength > MAX_DISPLAY_WRITE) return;
    d.socket.write(data);
  });
  ipcMain.on('vms:closeDisplay', (event, conn: unknown) => {
    assertShellSender(event);
    const d = typeof conn === 'number' ? displays.get(conn) : undefined;
    if (d && d.owner.id === event.sender.id) closeDisplay(conn as number);
  });

  void rediscover().then(() => {
    if (machines.size) changed();
    return resumeInstalls();
  });
}

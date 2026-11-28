// What closing the lid does (window.dinos.power.lid, for Settings → Battery &
// Power and `din power lid`).
//
// logind does it: by default the computer sleeps (os/configuration.nix's
// dinos-hibernation makes that sleep-then-hibernate on an encrypted disk),
// and docked, to an external screen, it does nothing. DinOS's din-lid
// (os/din-lid.sh, DIN_LID, through sudo) can tell it to keep running
// instead, always or only while a charger is plugged in, so servers, the
// Assistant, downloads and virtual machines carry on with the lid shut.
// What was chosen is in MODE_FILE, which anyone may read.
//
// Asleep, the lock screen comes up as the computer goes down (din-lock on
// sleep.target); kept running, it wouldn't, so main's lid watcher locks the
// screen itself when lid closes and this says logind leaves it running.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { ipcMain } from 'electron';
import { runCommand } from './system.mts';

export type LidMode = 'sleep' | 'plugged-in' | 'keep-running';

export interface LidStatus {
  /** Whether it can be chosen here: DinOS, on a computer with a lid. */
  available: boolean;
  mode: LidMode;
}

const HELPER = process.env.DIN_LID;
const MODE_FILE = '/var/lib/din/lid';
const LID_DIR = '/proc/acpi/button/lid';
const POWER_SUPPLY_DIR = '/sys/class/power_supply';
const MODES: readonly LidMode[] = ['sleep', 'plugged-in', 'keep-running'];

function isLidMode(value: unknown): value is LidMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

async function hasLid(): Promise<boolean> {
  try {
    return (await fsp.readdir(LID_DIR)).length > 0;
  } catch {
    return false;
  }
}

/** What was chosen, as din-lid saved it; sleep, as logind does, until then. */
async function readLidMode(): Promise<LidMode> {
  try {
    const value = (await fsp.readFile(MODE_FILE, 'utf8')).trim().replace(/^LID=/, '');
    return isLidMode(value) ? value : 'sleep';
  } catch {
    return 'sleep';
  }
}

async function readLidStatus(): Promise<LidStatus> {
  const [lid, mode] = await Promise.all([hasLid(), readLidMode()]);
  return { available: !!HELPER && lid, mode };
}

/**
 * Whether a charger is plugged in, as logind decides it for
 * HandleLidSwitchExternalPower: a supply other than a battery that's online
 * (a device's own, a Bluetooth mouse's, doesn't count).
 */
async function onExternalPower(): Promise<boolean> {
  let names: string[];
  try {
    names = await fsp.readdir(POWER_SUPPLY_DIR);
  } catch {
    return false;
  }
  const read = (dir: string, name: string) => fsp.readFile(path.join(dir, name), 'utf8').then((s) => s.trim(), () => null);
  for (const name of names) {
    const dir = path.join(POWER_SUPPLY_DIR, name);
    const [type, scope, online] = await Promise.all([read(dir, 'type'), read(dir, 'scope'), read(dir, 'online')]);
    if (type && type !== 'Battery' && scope !== 'Device' && online === '1') return true;
  }
  return false;
}

/**
 * Whether logind leaves the computer running with its lid closed (undocked),
 * so the screen has to be locked by Din rather than by going to sleep.
 */
export async function lidKeepsRunning(): Promise<boolean> {
  if (!HELPER) return false;
  const mode = await readLidMode();
  if (mode === 'keep-running') return true;
  if (mode === 'plugged-in') return onExternalPower();
  return false;
}

export function registerLidHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
}): void {
  const { assertShellSender } = options;

  ipcMain.handle('power:lid', async (event) => {
    assertShellSender(event);
    return readLidStatus();
  });

  ipcMain.handle('power:setLid', async (event, mode: unknown) => {
    assertShellSender(event);
    if (!isLidMode(mode)) throw new Error('Choose sleep, plugged-in or keep-running');
    if (!HELPER) throw new Error('What closing the lid does can only be chosen on DinOS');
    if (!(await hasLid())) throw new Error('This computer has no lid');
    await runCommand('sudo', ['-n', HELPER, 'set', mode], { timeout: 30_000 });
    return readLidStatus();
  });
}

// The computer's name, which Settings → About shows and changes: what nearby
// devices are shown (Quick Share, Bluetooth login) and what the network
// knows the computer as (DHCP, and <name>.local over mDNS).
//
// It's systemd-hostnamed's: the name as the user wrote it ("Din's Laptop",
// the pretty hostname in /etc/machine-info) and the network name made from it
// (dins-laptop, the hostname). Reading them needs no privileges. Changing
// them does: on DinOS that's os/din-hostname.sh, which DinOS's launcher names
// in DIN_HOSTNAME and the shell's user runs through sudo without a password,
// like the time zone's helper; it tells Avahi the new name too. Elsewhere Din
// runs hostnamectl as the user, and hostnamed asks polkit, which asks for the
// administrator's password in Din (electron/polkit-agent.mts) or in the
// desktop's own agent.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { ipcMain } from 'electron';
import { CommandError, runCommand } from './system.mts';

const HELPER = process.env.DIN_HOSTNAME;

/** The most characters a name may have, as a network name may. */
const MAX_NAME = 63;

/** Long enough to type a password into polkit's prompt. */
const POLKIT_TIMEOUT_MS = 10 * 60_000;

interface HostnameStatus {
  /** The name as written, e.g. "Din's Laptop". */
  name: string;
  /** The network's name for the computer, e.g. "dins-laptop". */
  hostname: string;
  /** Whether Din can rename the computer here. */
  canChange: boolean;
}

/** The network name for a name: "Din's Laptop" is dins-laptop. */
function networkName(name: string): string {
  const label = name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, MAX_NAME)
    .replace(/^-+|-+$/g, '');
  return label || 'dinos';
}

/** The name as written, from /etc/machine-info (an env file), or null. */
function prettyName(): string | null {
  let text: string;
  try {
    text = readFileSync('/etc/machine-info', 'utf8');
  } catch {
    return null;
  }
  const value = /^PRETTY_HOSTNAME=(.*)$/m.exec(text)?.[1]?.trim();
  if (!value) return null;
  const quoted = /^(["'])(.*)\1$/.exec(value);
  const name = !quoted ? value : quoted[1] === '"' ? quoted[2].replace(/\\(.)/g, '$1') : quoted[2];
  return name.trim() || null;
}

/** What nearby devices are shown: the name as written, or else the hostname. */
export function computerName(): string {
  return prettyName() ?? os.hostname();
}

let hostnamectl: Promise<boolean> | null = null;

/**
 * Whether hostnamed can rename the computer, off DinOS: there's hostnamectl,
 * and /etc/hostname isn't in the Nix store (NixOS's own, read-only).
 */
function canRename(): Promise<boolean> {
  hostnamectl ??= (async () => {
    try {
      if (realpathSync('/etc/hostname').startsWith('/nix/store/')) return false;
    } catch {
      // No /etc/hostname yet: hostnamed writes one.
    }
    try {
      await runCommand('hostnamectl', ['--version'], { timeout: 5_000 });
      return true;
    } catch {
      return false;
    }
  })();
  return hostnamectl;
}

async function status(): Promise<HostnameStatus> {
  return { name: computerName(), hostname: os.hostname(), canChange: HELPER ? true : await canRename() };
}

async function setName(name: string): Promise<void> {
  const hostname = networkName(name);
  try {
    if (HELPER) {
      await runCommand('sudo', ['-n', HELPER, 'set', hostname, name], { timeout: 15_000 });
    } else {
      await runCommand('hostnamectl', ['hostname', '--static', '--', hostname], { timeout: POLKIT_TIMEOUT_MS });
      await runCommand('hostnamectl', ['hostname', '--pretty', '--', name], { timeout: POLKIT_TIMEOUT_MS });
    }
  } catch (error) {
    // The helper, and hostnamectl, say what went wrong on its last line.
    const reason = error instanceof CommandError ? error.stderr.trim().split('\n').pop() : '';
    throw reason ? new Error(reason) : error;
  }
}

export function registerHostnameHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
}): void {
  const { assertShellSender } = options;

  ipcMain.handle('hostname:status', async (event) => {
    assertShellSender(event);
    return status();
  });

  ipcMain.handle('hostname:set-name', async (event, name: unknown) => {
    assertShellSender(event);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || [...trimmed].length > MAX_NAME || /\p{Cc}/u.test(trimmed)) {
      throw new Error(`A name is 1 to ${MAX_NAME} characters, on one line`);
    }
    await setName(trimmed);
  });
}

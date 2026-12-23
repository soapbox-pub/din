// Din's embedded display: a private, headless X server for native Linux apps.
//
// Native apps used to be left to the host window manager, stacked above the
// shell, which made them strangers on the desktop: no Din chrome, no Dock
// grouping, no Alt+Tab, and nothing at all under DinOS's din-shell, which has no
// window manager. Instead, Din now runs its own X server (Xvfb) that only it
// can see, launches apps against it, and composites their windows into its
// own (native-display-worker.mts does the window management and compositing;
// src/lib/nativeDisplay.ts draws them).
//
// Apps that speak Wayland run on a Wayland compositor instead
// (native/din-compositor, started by the worker beside the X server; see
// wayland-bridge.mts), which renders on the GPU when there is one (frames
// reach this process as shared buffers; see native-gpu.mts) and paces apps
// by what Din actually shows. Xvfb stays for X-only apps, and for everything when
// the compositor isn't built.
//
// Why Xvfb for X apps rather than XEmbed into the host: it ships everywhere
// Xorg does, needs no GPU, supports every extension the compositor uses
// (Composite, DAMAGE, XTEST, XFIXES), and keeps apps entirely out of the
// host session - their windows can't escape Din's, and a misbehaving app
// can't touch the shell's own window tree. Audio needs nothing special: the
// apps are ordinary processes of this user and talk to PipeWire/PulseAudio
// directly, exactly as they would on any desktop.
//
// The server is private by construction: a fresh MIT-MAGIC-COOKIE-1 in a
// 0600 Xauthority file, no TCP listener. Anything that can read the cookie
// already runs as this user.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { app, ipcMain, MessageChannelMain, screen, utilityProcess } from 'electron';
import { chromiumRenderNode, connectGpuBuffers, dinFd } from './native-gpu.mts';
import { keyboardKeymap, onKeymapChange } from './keyboard.mts';
import { settingsOwner } from './desktop-settings.mts';
import { startXSettings } from './xsettings.mts';

// .mts in development, the compiled .mjs in a build (scripts/build-electron.mjs).
const WORKER = path.join(import.meta.dirname, `native-display-worker${path.extname(import.meta.filename)}`);

/** The embedded display's servers and how to reach them. */
export interface EmbeddedDisplay {
  /** "$DISPLAY" value, e.g. ":100". */
  display: string;
  /** Path of the Xauthority file holding the server's cookie. */
  xauthority: string;
  /** "$WAYLAND_DISPLAY" of the Wayland compositor, when it runs. */
  wayland: string | null;
  /**
   * "$DISPLAY" of the compositor's Xwayland, when it runs: X11 apps go there
   * instead, onto the compositor's GPU path. No cookie; see embeddedDisplayEnv.
   */
  xwayland: string | null;
}

/**
 * The Wayland compositor binary (native/din-compositor), or null to run X
 * alone: when it isn't built, or DIN_NATIVE_DISPLAY=x11 asks for X only
 * (handy for comparing the two).
 */
function compositorBinary(): string | null {
  if (process.env.DIN_NATIVE_DISPLAY === 'x11') return null;
  const candidates = [
    process.env.DIN_COMPOSITOR,
    path.join(import.meta.dirname, '..', 'native/din-compositor/target/release/din-compositor'),
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // try the next
    }
  }
  return null;
}

let server: ChildProcess | null = null;
let worker: Electron.UtilityProcess | null = null;
let starting: Promise<EmbeddedDisplay | null> | null = null;
let current: EmbeddedDisplay | null = null;
/** The shell's WebContents, for GPU frames (set at registration). */
let shellContents: () => Electron.WebContents | null = () => null;
/** The shell asked to be connected, and is told whenever the display starts. */
let shellWantsPort = false;

/** Resolve a binary against PATH. */
function which(command: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

/** The first display number with neither a lock file nor a socket. */
function freeDisplayNumber(): number {
  for (let n = 100; n < 400; n += 1) {
    if (!fs.existsSync(`/tmp/.X${n}-lock`) && !fs.existsSync(`/tmp/.X11-unix/X${n}`)) {
      return n;
    }
  }
  throw new Error('No free X display number');
}

/** Write an Xauthority file with one wildcard-address cookie entry. */
function writeXauthority(file: string, displayNumber: number, cookie: Buffer): void {
  const field = (value: Buffer) => {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(value.length, 0);
    return Buffer.concat([length, value]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(0xffff, 0); // FamilyWild: any address
  const entry = Buffer.concat([
    family,
    field(Buffer.alloc(0)),
    field(Buffer.from(String(displayNumber), 'latin1')),
    field(Buffer.from('MIT-MAGIC-COOKIE-1', 'latin1')),
    field(cookie),
  ]);
  fs.writeFileSync(file, entry, { mode: 0o600 });
}

/** Spawn Xvfb and resolve once it accepts connections. */
async function startServer(): Promise<EmbeddedDisplay | null> {
  const xvfb = which('Xvfb');
  if (!xvfb) return null;

  const displayNumber = freeDisplayNumber();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'din-display-'));
  const xauthority = path.join(dir, 'Xauthority');
  writeXauthority(xauthority, displayNumber, crypto.randomBytes(16));

  // The X screen is the shell's viewport (see the worker's coordinate notes):
  // a popup an app clamps to the screen then stays inside Din's. The shell
  // spans every display, so that's their union, in the viewport's CSS pixels
  // (the displays' over the interface zoom).
  const displays = screen.getAllDisplays().map((d) => d.bounds);
  const shell = shellContents();
  const zoom = shell && !shell.isDestroyed() ? shell.getZoomFactor() : 1;
  const width = Math.round((Math.max(...displays.map((b) => b.x + b.width)) - Math.min(...displays.map((b) => b.x))) / zoom);
  const height = Math.round((Math.max(...displays.map((b) => b.y + b.height)) - Math.min(...displays.map((b) => b.y))) / zoom);
  const child = spawn(
    xvfb,
    [
      `:${displayNumber}`,
      '-screen', '0', `${width}x${height}x24`,
      '-auth', xauthority,
      '-nolisten', 'tcp',
      '-noreset',
      '-dpi', '96',
      '+extension', 'Composite',
      '+extension', 'DAMAGE',
      '+extension', 'XFIXES',
      '+extension', 'XTEST',
      '-displayfd', '3',
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] },
  );

  // Xvfb writes its display number to fd 3 once it's accepting clients.
  const up = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 10_000);
    child.stdio[3]?.once('data', () => {
      clearTimeout(timer);
      resolve(true);
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (!up) {
    child.kill();
    return null;
  }
  child.stderr?.resume();
  child.on('exit', () => {
    if (server === child) {
      server = null;
      current = null;
    }
  });
  server = child;
  return { display: `:${displayNumber}`, xauthority, wayland: null, xwayland: null };
}

/** What the compositor's X tray says (native/din-compositor/src/tray.rs). */
export type XTrayMessage =
  | { type: 'tray-icon'; tray: number; width: number; height: number; bgra: string; class: string }
  | { type: 'tray-gone'; tray: number }
  /** The display went away, and every icon with it. */
  | { type: 'tray-reset' };

let xTrayListener: ((message: XTrayMessage) => void) | null = null;

/** Hear of the X tray's icons (tray.mts). */
export function onXTray(listener: (message: XTrayMessage) => void): void {
  xTrayListener = listener;
}

/** Click an X tray icon, at a point on the screen, with button 1, 2 or 3. */
export function clickXTray(tray: number, button: number, x: number, y: number): void {
  worker?.postMessage({ type: 'tray-click', tray, button, x, y });
}

/** Fork the window manager / compositor against the server. */
async function startWorker(display: EmbeddedDisplay): Promise<boolean> {
  const keymap = await keyboardKeymap();
  // The compositor draws on the GPU Chromium does, where that's known
  // (native/din-compositor/src/gpu.rs).
  const renderNode = chromiumRenderNode();
  const child = utilityProcess.fork(WORKER, [], {
    serviceName: 'Din native display',
    stdio: 'inherit',
    env: { ...process.env, ...(renderNode && { DIN_CHROMIUM_RENDER_NODE: renderNode }) },
  });
  const ok = await new Promise<boolean>((resolve) => {
    child.on('message', (message: {
      type?: string;
      message?: string;
      wayland?: string | null;
      buffers?: string | null;
      xwayland?: string | null;
    }) => {
      if (message?.type === 'ready') {
        display.wayland = message.wayland ?? null;
        display.xwayland = message.xwayland ?? null;
        // Wayland windows rendered on the GPU come to this process as
        // buffers (native-gpu.mts), not through the worker.
        if (message.buffers && !connectGpuBuffers(message.buffers, shellContents)) {
          console.error('native-display: could not connect to the GPU buffer socket');
        }
        resolve(true);
      }
      if (message?.type === 'error') {
        console.error('native-display:', message.message);
        resolve(false);
      }
      if (message?.type === 'tray-icon' || message?.type === 'tray-gone') xTrayListener?.(message as XTrayMessage);
    });
    child.once('exit', () => resolve(false));
    // The compositor renders on the GPU only if this process can receive
    // its buffers, which takes the din-fd addon.
    child.postMessage({
      type: 'start',
      ...display,
      compositor: compositorBinary(),
      gpu: dinFd() !== null,
      keymap,
    });
  });
  if (!ok) return false;
  child.once('exit', () => {
    if (worker === child) worker = null;
    xTrayListener?.({ type: 'tray-reset' });
  });
  worker = child;
  return true;
}

/**
 * Whether the embedded display can run here, without starting it: Xvfb is
 * installed. (It can still fail to start; launching then reports that.)
 */
export function embeddedDisplayAvailable(): boolean {
  return current !== null || which('Xvfb') !== null;
}

/**
 * The embedded display, started on first use - the first native app
 * launched, or the first Terminal shell (programs started there open in
 * Din) - so a session that never uses one never pays for Xvfb, the worker
 * and the compositor. Null when it can't run here (no Xvfb installed, or it
 * failed to start).
 */
export function embeddedDisplay(): Promise<EmbeddedDisplay | null> {
  if (starting) return starting;
  if (current && server && worker) return Promise.resolve(current);
  starting = (async () => {
    try {
      const display = await startServer();
      if (!display) return null;
      if (!(await startWorker(display))) {
        server?.kill();
        server = null;
        return null;
      }
      current = display;
      // The shell connected before there was a display: hand it the port.
      if (shellWantsPort) sendPortToShell();
      // X apps' theme, icons, pointer and fonts (xsettings.mts), where
      // GSettings holds the desktop's: not under KDE and the like, whose
      // own settings these would contradict.
      if (settingsOwner() !== 'other') {
        void startXSettings(display.xwayland ?? display.display, display.xwayland ? null : display.xauthority);
      }
      await publishToSession(display);
      return display;
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/** The user's session environment, read once (see sessionEnvironment). */
let sessionEnv: Promise<Record<string, string>> | null = null;

/**
 * The login session's environment, as the systemd user manager holds it -
 * which is where GNOME, KDE and friends publish it for the apps they start.
 *
 * Din's own environment can't be trusted to be a full session's: it may be
 * started from a shell that dropped variables, a script, or a display
 * manager's minimal environment. Apps notice. Without
 * DBUS_SESSION_BUS_ADDRESS, Chromium-based apps (Signal, Element, Brave)
 * can't find the keyring and fall back to a different password store, so
 * they can't decrypt their own data - and Chromium answers a failed keyring
 * lookup by storing a fresh key, which risks replacing the real one.
 */
function sessionEnvironment(): Promise<Record<string, string>> {
  sessionEnv ??= new Promise((resolve) => {
    execFile('systemctl', ['--user', 'show-environment'], { timeout: 3_000 }, (error, stdout) => {
      const env: Record<string, string> = {};
      if (!error) {
        for (const line of stdout.split('\n')) {
          const eq = line.indexOf('=');
          // $'...' values are C-escaped (control characters, newlines);
          // nothing an app needs from the session looks like that.
          if (eq <= 0 || line.startsWith("$'", eq + 1)) continue;
          env[line.slice(0, eq)] = line.slice(eq + 1);
        }
      }
      // The bus is at a well-known path even where systemd isn't asked.
      const runtimeDir = env.XDG_RUNTIME_DIR ?? process.env.XDG_RUNTIME_DIR;
      if (!env.DBUS_SESSION_BUS_ADDRESS && runtimeDir) {
        const bus = path.join(runtimeDir, 'bus');
        if (fs.existsSync(bus)) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`;
      }
      resolve(env);
    });
  });
  return sessionEnv;
}

/**
 * The environment Din was started with, before Chromium edited it.
 *
 * Chromium rewrites its own process environment at startup, and every edit
 * would otherwise reach the apps Din launches: NO_AT_BRIDGE=1 switches their
 * accessibility off, CHROME_DESKTOP and GDK_BACKEND are Chromium's own, and
 * a missing bus address becomes DBUS_SESSION_BUS_ADDRESS=disabled:, which
 * leaves Chromium-based apps without their keyring. /proc keeps the original.
 */
function launchEnvironment(): NodeJS.ProcessEnv {
  try {
    const env: NodeJS.ProcessEnv = {};
    for (const entry of fs.readFileSync('/proc/self/environ', 'utf8').split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return env;
  } catch {
    return { ...process.env };
  }
}

/**
 * The session bus the apps Din launches are on (see embeddedDisplayEnv), or
 * undefined where there is none.
 */
export async function sessionBusAddress(): Promise<string | undefined> {
  const address = { ...(await sessionEnvironment()), ...launchEnvironment() }.DBUS_SESSION_BUS_ADDRESS;
  return address && !address.startsWith('disabled:') ? address : undefined;
}

/**
 * Environment for a process that should appear inside Din: the one Din was
 * started with, with the user's session environment filling in whatever
 * that lacks, pointed at the embedded display.
 *
 * With the Wayland compositor running, toolkits are steered to it first and
 * to X second (GTK, Qt and SDL take a fallback list; Firefox and Electron go
 * by XDG_SESSION_TYPE), and X-only apps find DISPLAY. That's the compositor's
 * Xwayland when it has one, else the Xvfb server.
 * Without it, everything is pinned to X - including off any Wayland desktop
 * Din itself may be running on, which those apps would otherwise escape to.
 */
export async function embeddedDisplayEnv(display: EmbeddedDisplay): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    ...(await sessionEnvironment()),
    ...launchEnvironment(),
    DISPLAY: display.xwayland ?? display.display,
    XAUTHORITY: display.xauthority,
  };
  // Xwayland has no cookie (it admits only this user; see the compositor's
  // xwayland.rs), and a stale XAUTHORITY would only send clients looking.
  if (display.xwayland) delete env.XAUTHORITY;
  // Din's embedded compositor's alone (session/direct.rs).
  delete env.DIN_DIRECT_SOCKET;
  if (display.wayland) {
    Object.assign(env, {
      WAYLAND_DISPLAY: display.wayland,
      XDG_SESSION_TYPE: 'wayland',
      GDK_BACKEND: 'wayland,x11',
      QT_QPA_PLATFORM: 'wayland;xcb',
      SDL_VIDEODRIVER: 'wayland,x11',
      MOZ_ENABLE_WAYLAND: '1',
      ELECTRON_OZONE_PLATFORM_HINT: 'auto',
    });
  } else {
    Object.assign(env, {
      XDG_SESSION_TYPE: 'x11',
      GDK_BACKEND: 'x11',
      QT_QPA_PLATFORM: 'xcb',
      SDL_VIDEODRIVER: 'x11',
    });
    delete env.WAYLAND_DISPLAY;
  }
  // Qt apps look like GTK ones, so like Din (gtk-theme.mts): Qt's own GTK 3
  // platform theme, in every qtbase, takes GTK's colors, font, icons and
  // light/dark mode, where GSettings holds the desktop's. Qt picks it by
  // desktop name, which Din's isn't one of. A theme the user set is theirs.
  if (!env.QT_QPA_PLATFORMTHEME && settingsOwner() !== 'other') env.QT_QPA_PLATFORMTHEME = 'gtk3';
  return env;
}

/**
 * Give the shell a fresh MessagePort to the worker, replacing whichever port
 * it had: there is only ever one shell to draw.
 */
function sendPortToShell(): void {
  const shell = shellContents();
  if (!worker || !shell || shell.isDestroyed()) return;
  const { port1, port2 } = new MessageChannelMain();
  worker.postMessage({ type: 'port' }, [port1]);
  shell.postMessage('native-display:port', null, [port2]);
}

/**
 * Register the shell-facing IPC: the renderer asks for a MessagePort to the
 * worker (again after every reload), and frames and input then flow on it
 * without touching this process. Asking doesn't start the display: the
 * port comes now if it's running, else when it starts.
 */
export function registerNativeDisplayHandlers(options: {
  assertShellSender: (event: Electron.IpcMainEvent) => void;
  shell: () => Electron.WebContents | null;
}): void {
  shellContents = options.shell;
  // Apps type with the user's layout (see keyboard.mts), and switch with it.
  onKeymapChange((keymap) => worker?.postMessage({ type: 'keymap', keymap }));
  ipcMain.on('native-display:connect', (event) => {
    try {
      options.assertShellSender(event);
    } catch {
      return;
    }
    shellWantsPort = true;
    if (current && worker) sendPortToShell();
  });

  app.on('will-quit', stopEmbeddedDisplay);
}

/**
 * What the session's own services need to open windows inside Din (see
 * publishToSession).
 */
const SESSION_DISPLAY_VARIABLES = ['WAYLAND_DISPLAY', 'DISPLAY', 'XAUTHORITY', 'GDK_BACKEND'];

/** The session services that draw windows, restarted onto a new display. */
const SESSION_DISPLAY_UNITS = ['xdg-desktop-portal-gtk.service'];

/** Whether the user manager holds the embedded display's variables. */
let published = false;

function systemctlUser(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile('systemctl', ['--user', ...args], { timeout: 5_000 }, (error) => {
      if (error) console.error(`native-display: systemctl --user ${args[0]}:`, error.message);
      resolve();
    });
  });
}

/**
 * Point the session's services at the embedded display, where Din is the
 * whole desktop (DinOS's launcher sets DIN_DESKTOP_SESSION).
 *
 * The user manager starts services like the desktop portal, which draws the
 * file chooser Flatpak apps (and Chromium, for Din's own) ask it for. They
 * start with its environment, and without a display there GTK falls back to
 * wayland-0, which under din-shell is Din's own compositor: a Save dialog took
 * Din's place, fullscreen and with all the input, and couldn't be left.
 * Here they open as Din windows instead. A portal already running is
 * restarted onto it, and one that failed is started: the portal asks for
 * its GTK backend at login, before this display exists, so it usually dies
 * with "cannot open display" and hits its start limit. Without it, apps
 * get no answer for the light/dark setting and Signal and friends stay
 * light, so the first app's launch waits for this.
 *
 * Never elsewhere: on another desktop the user manager's display is that
 * desktop's, and everything it starts would land in Din.
 */
async function publishToSession(display: EmbeddedDisplay): Promise<void> {
  if (!process.env.DIN_DESKTOP_SESSION) return;
  const env = await embeddedDisplayEnv(display);
  const set = SESSION_DISPLAY_VARIABLES.filter((name) => env[name]);
  const unset = SESSION_DISPLAY_VARIABLES.filter((name) => !env[name]);
  await systemctlUser(['set-environment', ...set.map((name) => `${name}=${env[name]}`)]);
  if (unset.length > 0) await systemctlUser(['unset-environment', ...unset]);
  published = true;
  await systemctlUser(['reset-failed', ...SESSION_DISPLAY_UNITS]);
  await systemctlUser(['restart', ...SESSION_DISPLAY_UNITS]);
}

/** Tear down the worker and the server (apps on it exit with it). */
export function stopEmbeddedDisplay(): void {
  // The user manager outlives Din; nothing should look for this display
  // once it's gone.
  if (published) {
    spawnSync('systemctl', ['--user', 'unset-environment', ...SESSION_DISPLAY_VARIABLES], { timeout: 2_000 });
    published = false;
  }
  worker?.kill();
  worker = null;
  server?.kill();
  server = null;
  current = null;
}

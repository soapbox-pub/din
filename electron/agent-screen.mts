// The Assistant's screen (window.dinos.agentScreen, for `din screen`): a
// display of the Assistant's own, out of the user's sight and hearing, for
// the programs it runs to test (a game it's making, an app it's building),
// so they don't pop up in front of what the user is doing.
//
// It's a headless sway (DIN_SWAY): a Wayland compositor with an Xwayland for
// X11 programs, drawing to no screen, its own clock pacing what's on it at
// 60 Hz with nobody watching and with the lid closed. Windows float, each at
// the size it asks for. Sway runs in a transient unit of the user's systemd
// in din-agent.slice, so it takes from the Assistant's share of the computer
// (os/din-agent-cpu.sh), inherits none of Electron's descriptors, and goes
// on through a restart of Din, as the programs on it do; this module finds
// it again by its folder, $XDG_RUNTIME_DIR/din-assistant-screen/.
//
// Its sound goes to a PipeWire sink of its own, "Assistant's screen", that
// plays nowhere: a null sink, which `din screen record-audio` records the
// monitor of.
//
// `din screen run --hidden` runs a program there, and `--visible` on the
// user's screen (Din's embedded display, native-display.mts) with their
// speakers: the din client runs it itself, with the environment this gives
// (electron/din-cli.mts). Programs the Assistant starts any other way can't
// open windows on the user's screen (native/din-compositor/src/agent.rs).
//
// The Assistant sees and drives the screen as a person would: screenshots
// (grim), keys and text (virtual-keyboard.py, through the virtual keyboard
// protocol with an ordinary US keymap), and a pointer (virtual-pointer.mts:
// a headless sway has no mouse).
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { embeddedDisplay, embeddedDisplayAvailable, embeddedDisplayEnv } from './native-display.mts';
import { BUTTONS, VirtualPointer } from './virtual-pointer.mts';

const UNIT = 'din-assistant-screen';
const SLICE = 'din-agent.slice';
const SINK = 'din-assistant-screen';
/** Its sound's PipeWire sink, by node name, which Din's sound settings leave out. */
export const AGENT_SCREEN_SINK = SINK;
const SINK_DESCRIPTION = 'Assistant’s screen';
const OUTPUT = 'HEADLESS-1';
const DEFAULT_SIZE = { width: 1920, height: 1080 };
const COMMAND_TIMEOUT_MS = 15_000;

const RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), `din-${process.getuid?.() ?? 0}`);
const DIR = path.join(RUNTIME_DIR, UNIT);
const READY = path.join(DIR, 'ready');
const CONFIG = path.join(DIR, 'config');
const SWAYSOCK = path.join(DIR, 'sway.sock');
/** The screen's one keyboard takes what to press here (virtual-keyboard.py --hold). */
const KEYBOARD_SOCKET = path.join(DIR, 'keyboard.sock');
const SIZE_FILE = path.join(DIR, 'size');

/** The variables a program's display and sound come from, which `run` sets or clears. */
const DISPLAY_VARIABLES = [
  'WAYLAND_DISPLAY',
  'DISPLAY',
  'XAUTHORITY',
  'XDG_SESSION_TYPE',
  'GDK_BACKEND',
  'QT_QPA_PLATFORM',
  'QT_QPA_PLATFORMTHEME',
  'SDL_VIDEODRIVER',
  'MOZ_ENABLE_WAYLAND',
  'ELECTRON_OZONE_PLATFORM_HINT',
  'PULSE_SINK',
  'PIPEWIRE_NODE',
  'DIN_SCREEN',
];

export type ScreenChoice = 'hidden' | 'visible';

export interface ScreenWindow {
  id: number;
  /** Its Wayland app id, or X11 class. */
  app: string;
  title: string;
  pid: number | null;
  /** On the screen, in its pixels, with its title bar. */
  x: number;
  y: number;
  width: number;
  height: number;
  focused: boolean;
  /** Wayland, or X11 through Xwayland. */
  shell: 'wayland' | 'x11';
}

export interface ScreenStatus {
  running: boolean;
  width: number;
  height: number;
  windows: ScreenWindow[];
  /** Its WAYLAND_DISPLAY and DISPLAY while it runs. */
  wayland: string | null;
  display: string | null;
  sink: string;
}

export interface ScreenEnvironment {
  where: ScreenChoice;
  /** Set for the program. */
  env: Record<string, string>;
  /** Cleared for it. */
  unset: string[];
  /** Run it in din-agent-visible.slice when it's one of the Assistant's (din-cli.mts). */
  visible: boolean;
}

interface Screen {
  wayland: string;
  display: string | null;
}

function binary(variable: string, name: string): string {
  const named = process.env[variable];
  if (named) return named;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return name;
}

const sway = () => binary('DIN_SWAY', 'sway');
const swaymsg = () => {
  const named = process.env.DIN_SWAY;
  return named ? path.join(path.dirname(named), 'swaymsg') : binary('', 'swaymsg');
};
const wtype = () => binary('DIN_WTYPE', 'wtype');
const grim = () => binary('DIN_GRIM', 'grim');

function run(file: string, args: string[], options: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { env: options.env ?? process.env, timeout: options.timeout ?? COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
          reject(new Error(missing ? `${path.basename(file)} isn’t installed` : stderr.trim().split('\n').pop() || error.message));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args]);

function size(): { width: number; height: number } {
  try {
    const [width, height] = fs.readFileSync(SIZE_FILE, 'utf8').trim().split('x').map(Number);
    if (width > 0 && height > 0) return { width, height };
  } catch {
    // the default
  }
  return DEFAULT_SIZE;
}

async function unitActive(): Promise<boolean> {
  try {
    return (await systemctl('is-active', `${UNIT}.service`)).trim() === 'active';
  } catch {
    return false;
  }
}

/** The screen as its folder says, if its unit runs. */
async function current(): Promise<Screen | null> {
  if (!(await unitActive())) return null;
  try {
    const [wayland, display] = (await fsp.readFile(READY, 'utf8')).split('\n');
    if (!wayland || !fs.existsSync(path.join(RUNTIME_DIR, wayland))) return null;
    return { wayland, display: display || null };
  } catch {
    return null;
  }
}

function config(): string {
  const { width, height } = size();
  // The ready file says where programs find it; sway sets both variables
  // for what it starts.
  const ready = `printf '%s\\n%s\\n' "$WAYLAND_DISPLAY" "$DISPLAY" > ${READY}.tmp && mv ${READY}.tmp ${READY}`;
  return [
    '# The Assistant’s screen (electron/agent-screen.mts).',
    `output ${OUTPUT} resolution ${width}x${height} position 0 0`,
    // Windows at the size they ask for, as on a desktop, not tiled.
    'for_window [all] floating enable',
    'focus_on_window_activation focus',
    'default_floating_border normal 2',
    'xwayland enable',
    // Its one keyboard for as long as it runs (virtual-keyboard.py --hold),
    // there before any program's window, which every key and text goes
    // through: Electron's crashed on a seat with no keyboard of its own.
    `exec python3 -I '${KEYBOARD_HELPER.replaceAll("'", `'\\''`)}' "$WAYLAND_DISPLAY" --hold '${KEYBOARD_SOCKET.replaceAll("'", `'\\''`)}'`,
    `exec sh -c '${ready.replaceAll("'", `'\\''`)}'`,
    '',
  ].join('\n');
}

let starting: Promise<Screen> | null = null;

/** The screen, started if it isn't running. */
async function ensureScreen(): Promise<Screen> {
  const running = await current();
  if (running) return running;
  starting ??= (async () => {
    try {
      await fsp.mkdir(DIR, { recursive: true, mode: 0o700 });
      await fsp.rm(READY, { force: true });
      await fsp.rm(KEYBOARD_SOCKET, { force: true });
      await fsp.writeFile(CONFIG, config());
      // A unit that failed before is in the way of a new one by its name.
      await systemctl('reset-failed', `${UNIT}.service`).catch(() => undefined);
      await run('systemd-run', [
        '--user',
        `--unit=${UNIT}`,
        `--slice=${SLICE}`,
        '--collect',
        '--quiet',
        `--description=${SINK_DESCRIPTION}`,
        '--setenv=WLR_BACKENDS=headless',
        '--setenv=WLR_LIBINPUT_NO_DEVICES=1',
        `--setenv=SWAYSOCK=${SWAYSOCK}`,
        // Not the user manager's: those are Din's embedded display's.
        '--setenv=WAYLAND_DISPLAY=',
        '--setenv=DISPLAY=',
        // Xwayland, from Din's own PATH.
        `--setenv=PATH=${process.env.PATH ?? ''}`,
        sway(),
        '-c',
        CONFIG,
      ]);
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const screen = await current();
        if (screen) return screen;
        if (!(await unitActive())) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await systemctl('stop', `${UNIT}.service`).catch(() => undefined);
      throw new Error('The Assistant’s screen didn’t start');
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/** Sway's IPC, as JSON. */
async function swayCommand(args: string[]): Promise<unknown> {
  const out = await run(swaymsg(), ['-s', SWAYSOCK, '-r', ...args]);
  const result: unknown = JSON.parse(out || 'null');
  if (Array.isArray(result)) {
    const failed = result.find((r) => r && typeof r === 'object' && (r as { success?: boolean }).success === false) as { error?: string } | undefined;
    if (failed) throw new Error(failed.error ?? 'sway refused');
  }
  return result;
}

interface SwayNode {
  id: number;
  type: string;
  name: string | null;
  app_id?: string | null;
  pid?: number;
  focused: boolean;
  shell?: string;
  rect: { x: number; y: number; width: number; height: number };
  window_properties?: { class?: string };
  nodes?: SwayNode[];
  floating_nodes?: SwayNode[];
}

async function windows(): Promise<ScreenWindow[]> {
  const tree = (await swayCommand(['-t', 'get_tree'])) as SwayNode;
  const found: ScreenWindow[] = [];
  const walk = (node: SwayNode) => {
    if ((node.type === 'con' || node.type === 'floating_con') && node.pid !== undefined) {
      found.push({
        id: node.id,
        app: node.app_id ?? node.window_properties?.class ?? '',
        title: node.name ?? '',
        pid: node.pid ?? null,
        x: node.rect.x,
        y: node.rect.y,
        width: node.rect.width,
        height: node.rect.height,
        focused: node.focused,
        shell: node.shell === 'xwayland' ? 'x11' : 'wayland',
      });
    }
    for (const child of [...(node.nodes ?? []), ...(node.floating_nodes ?? [])]) walk(child);
  };
  walk(tree);
  return found;
}

/** A window by its id, or by a name that matches only it. */
async function findWindow(query: string): Promise<ScreenWindow> {
  const all = await windows();
  const id = Number(query);
  const byId = all.find((w) => Number.isInteger(id) && w.id === id);
  if (byId) return byId;
  const q = query.toLowerCase();
  const matches = all.filter((w) => w.app.toLowerCase().includes(q) || w.title.toLowerCase().includes(q));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`No window on the Assistant’s screen matches “${query}”`);
  throw new Error(`“${query}” matches more than one window; use its id (din screen windows)`);
}

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

interface PwObject {
  id: number;
  type: string;
  info?: { props?: Record<string, unknown> };
}

async function sinkId(): Promise<number | null> {
  try {
    const objects = JSON.parse(await run('pw-dump', [])) as PwObject[];
    const sink = objects.find((o) => o.type === 'PipeWire:Interface:Node' && o.info?.props?.['node.name'] === SINK);
    return sink?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * The screen's sink, made if it isn't there: a null sink, lingering when
 * pw-cli goes, at the lowest priority so it never becomes the default.
 */
async function ensureSink(): Promise<void> {
  if ((await sinkId()) !== null) return;
  await run('pw-cli', [
    'create-node',
    'adapter',
    `{ factory.name=support.null-audio-sink node.name=${SINK} node.description="${SINK_DESCRIPTION}" ` +
      'media.class=Audio/Sink object.linger=true audio.position=[FL FR] priority.session=0 priority.driver=0 node.virtual=true }',
  ]);
}

async function removeSink(): Promise<void> {
  const id = await sinkId();
  if (id !== null) await run('pw-cli', ['destroy', String(id)]).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// What the commands do
// ---------------------------------------------------------------------------

/**
 * Where a program goes, as the variables to set and clear for it: the
 * Assistant's screen, or the user's (the embedded display, as the
 * Terminal's programs get it) with their speakers.
 */
async function environment(where: ScreenChoice): Promise<ScreenEnvironment> {
  if (where === 'hidden') {
    const [screen] = await Promise.all([ensureScreen(), ensureSink().catch((error: unknown) => {
      console.error('agent-screen: its sound:', error);
    })]);
    const env: Record<string, string> = {
      WAYLAND_DISPLAY: screen.wayland,
      XDG_SESSION_TYPE: 'wayland',
      GDK_BACKEND: 'wayland,x11',
      QT_QPA_PLATFORM: 'wayland;xcb',
      SDL_VIDEODRIVER: 'wayland,x11',
      MOZ_ENABLE_WAYLAND: '1',
      ELECTRON_OZONE_PLATFORM_HINT: 'auto',
      // PulseAudio's clients (most, and Godot's), and PipeWire's own and
      // ALSA's through it.
      PULSE_SINK: SINK,
      PIPEWIRE_NODE: SINK,
      DIN_SCREEN: 'hidden',
    };
    if (screen.display) env.DISPLAY = screen.display;
    return { where, env, unset: DISPLAY_VARIABLES.filter((name) => !(name in env)), visible: false };
  }
  if (!embeddedDisplayAvailable()) throw new Error('Din’s display for Linux apps can’t run here');
  const display = await embeddedDisplay();
  if (!display) throw new Error('Din’s display for Linux apps didn’t start');
  const full = await embeddedDisplayEnv(display);
  const env: Record<string, string> = { DIN_SCREEN: 'visible' };
  for (const name of DISPLAY_VARIABLES) {
    const value = full[name];
    if (typeof value === 'string' && value && name !== 'DIN_SCREEN') env[name] = value;
  }
  return { where, env, unset: DISPLAY_VARIABLES.filter((name) => !(name in env)), visible: true };
}

async function status(): Promise<ScreenStatus> {
  const screen = await current();
  return {
    running: screen !== null,
    ...size(),
    windows: screen ? await windows().catch(() => []) : [],
    wayland: screen?.wayland ?? null,
    display: screen?.display ?? null,
    sink: SINK_DESCRIPTION,
  };
}

async function requireScreen(): Promise<Screen> {
  const screen = await current();
  if (!screen) throw new Error('The Assistant’s screen isn’t running; din screen run --hidden starts it');
  return screen;
}

function defaultShotPath(): string {
  return path.join(os.tmpdir(), `din-screen-${Date.now()}.png`);
}

async function screenshot(file?: string, window?: string): Promise<{ path: string; width: number; height: number; x: number; y: number }> {
  const screen = await requireScreen();
  const out = file ? path.resolve(file) : defaultShotPath();
  await fsp.mkdir(path.dirname(out), { recursive: true });
  const args: string[] = [];
  let area = { x: 0, y: 0, ...size() };
  if (window) {
    const w = await findWindow(window);
    area = { x: w.x, y: w.y, width: w.width, height: w.height };
    args.push('-g', `${w.x},${w.y} ${w.width}x${w.height}`);
  }
  await run(grim(), [...args, out], { env: { ...process.env, WAYLAND_DISPLAY: screen.wayland } });
  return { path: out, ...area };
}

// .py beside this module, in development and in a build alike.
const KEYBOARD_HELPER = path.join(import.meta.dirname, 'virtual-keyboard.py');

/**
 * Keys and text through virtual-keyboard.py: an ordinary US keymap and its
 * usual keycodes, which X11 programs read right too. Text that isn't ASCII
 * goes through wtype, whose keymap of its own Wayland programs follow; an
 * X11 program misreads it, and loses the click after it.
 */
async function keyboard(actions: ['key' | 'text' | 'refresh', string][]): Promise<void> {
  const screen = await requireScreen();
  if (fs.existsSync(KEYBOARD_SOCKET)) return heldKeyboard(actions);
  // A screen started before it had a keyboard of its own: one for this.
  await run('python3', ['-I', KEYBOARD_HELPER, screen.wayland, JSON.stringify(actions)], { timeout: 60_000 });
}

/** Press keys and type with the screen's own keyboard (virtual-keyboard.py --hold). */
function heldKeyboard(actions: ['key' | 'text' | 'refresh', string][]): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(KEYBOARD_SOCKET);
    let answer = '';
    socket.setEncoding('utf8');
    socket.setTimeout(60_000, () => socket.destroy(new Error('The Assistant’s screen’s keyboard didn’t answer')));
    socket.on('data', (chunk) => {
      answer += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      const line = answer.trim();
      if (line === 'ok') resolve();
      else reject(new Error(line.replace(/^error: /, '') || 'The Assistant’s screen’s keyboard went away'));
    });
    socket.on('connect', () => socket.write(JSON.stringify(actions) + '\n'));
  });
}

async function pressKeys(keys: string[]): Promise<void> {
  await keyboard(keys.map((combo) => ['key', combo]));
}

async function typeText(text: string): Promise<void> {
  if (/^[\x20-\x7e\n\t]*$/.test(text)) return keyboard([['text', text]]);
  const screen = await requireScreen();
  if ((await windows()).find((w) => w.focused)?.shell === 'x11') {
    throw new Error('An X11 program on the Assistant’s screen takes only ASCII text');
  }
  await run(wtype(), ['--', text], { env: { ...process.env, WAYLAND_DISPLAY: screen.wayland } });
  // wtype's keyboard is gone, and the seat's with it: the screen's own takes it back.
  if (fs.existsSync(KEYBOARD_SOCKET)) await heldKeyboard([['refresh', '']]).catch(() => undefined);
}

let pointer: { display: string; client: VirtualPointer } | null = null;

/** The screen's pointer, made when first used and kept while it runs. */
async function screenPointer(): Promise<VirtualPointer> {
  const screen = await requireScreen();
  if (pointer && pointer.display === screen.wayland && pointer.client.alive) return pointer.client;
  pointer?.client.close();
  const client = await VirtualPointer.connect(screen.wayland);
  client.onClose = () => {
    if (pointer?.client === client) pointer = null;
  };
  pointer = { display: screen.wayland, client };
  return client;
}

export interface ScreenPointerAction {
  kind: 'move' | 'click' | 'drag' | 'scroll';
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle';
  count?: number;
  toX?: number;
  toY?: number;
  amount?: number;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function act(action: ScreenPointerAction): Promise<void> {
  const p = await screenPointer();
  const { width, height } = size();
  p.moveTo(action.x, action.y, width, height);
  if (action.kind === 'click') {
    const button = BUTTONS[action.button ?? 'left'];
    for (let i = 0; i < Math.max(1, action.count ?? 1); i += 1) {
      p.button(button, true);
      p.button(button, false);
      if (i + 1 < (action.count ?? 1)) await pause(60);
    }
  } else if (action.kind === 'drag') {
    const toX = action.toX ?? action.x;
    const toY = action.toY ?? action.y;
    p.button(BUTTONS.left, true);
    await pause(50);
    // In steps, as a hand moves, so what's dragged follows.
    const steps = 12;
    for (let i = 1; i <= steps; i += 1) {
      p.moveTo(action.x + ((toX - action.x) * i) / steps, action.y + ((toY - action.y) * i) / steps, width, height);
      await pause(16);
    }
    p.button(BUTTONS.left, false);
  } else if (action.kind === 'scroll') {
    p.scroll(action.amount ?? 1);
  }
  await p.roundtrip();
}

async function focus(window: string): Promise<ScreenWindow> {
  await requireScreen();
  const w = await findWindow(window);
  await swayCommand([`[con_id=${w.id}]`, 'focus']);
  return w;
}

async function closeWindow(window: string): Promise<ScreenWindow> {
  await requireScreen();
  const w = await findWindow(window);
  await swayCommand([`[con_id=${w.id}]`, 'kill']);
  return w;
}

async function resize(width: number, height: number): Promise<{ width: number; height: number }> {
  if (!(width >= 320 && height >= 240 && width <= 7680 && height <= 4320)) throw new Error('From 320×240 to 7680×4320');
  await fsp.mkdir(DIR, { recursive: true, mode: 0o700 });
  await fsp.writeFile(SIZE_FILE, `${width}x${height}\n`);
  if (await current()) await swayCommand(['output', OUTPUT, 'resolution', `${width}x${height}`]);
  return { width, height };
}

/** Record what plays on the screen's sink, for a while, to a WAV file. */
async function recordAudio(file: string | undefined, seconds: number): Promise<{ path: string; seconds: number }> {
  if (!(seconds > 0 && seconds <= 300)) throw new Error('From a moment to 300 seconds');
  if ((await sinkId()) === null) throw new Error('The Assistant’s screen has no sound yet; din screen run --hidden makes it');
  const out = file ? path.resolve(file) : path.join(os.tmpdir(), `din-screen-${Date.now()}.wav`);
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = execFile('pw-record', ['--target', SINK, '-P', '{ stream.capture.sink=true }', out], (error) => {
      // Stopped by the timer below: that's how it ends.
      if (error && !child.killed) reject(new Error(error.message));
      else resolve();
    });
    setTimeout(() => child.kill('SIGINT'), seconds * 1000);
  });
  return { path: out, seconds };
}

async function stop(): Promise<boolean> {
  pointer?.client.close();
  pointer = null;
  const was = await unitActive();
  if (was) await systemctl('stop', `${UNIT}.service`).catch(() => undefined);
  await removeSink();
  await fsp.rm(READY, { force: true });
  await fsp.rm(KEYBOARD_SOCKET, { force: true });
  return was;
}

export function registerAgentScreenHandlers(options: { assertShellSender: (event: Electron.IpcMainInvokeEvent) => void }): void {
  const handle = (channel: string, fn: (...args: unknown[]) => unknown) =>
    ipcMain.handle(`agent-screen:${channel}`, (event, ...args: unknown[]) => {
      options.assertShellSender(event);
      return fn(...args);
    });
  const text = (value: unknown, what: string) => {
    if (typeof value !== 'string') throw new Error(`${what} must be text`);
    return value;
  };
  const optText = (value: unknown, what: string) => (value === undefined || value === null ? undefined : text(value, what));

  handle('status', () => status());
  handle('environment', (where) => {
    if (where !== 'hidden' && where !== 'visible') throw new Error('Say where: hidden or visible');
    return environment(where);
  });
  handle('windows', async () => ((await current()) ? windows() : []));
  handle('screenshot', (file, window) => screenshot(optText(file, 'The file'), optText(window, 'The window')));
  handle('pressKeys', (keys) => {
    if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string')) throw new Error('Keys must be text');
    return pressKeys(keys);
  });
  handle('typeText', (value) => typeText(text(value, 'The text')));
  handle('pointer', (action) => {
    const a = action as ScreenPointerAction;
    if (!a || !['move', 'click', 'drag', 'scroll'].includes(a.kind) || !Number.isFinite(a.x) || !Number.isFinite(a.y)) {
      throw new Error('Not a pointer action');
    }
    return act(a);
  });
  handle('focus', (window) => focus(text(window, 'The window')));
  handle('close', (window) => closeWindow(text(window, 'The window')));
  handle('resize', (width, height) => resize(Number(width), Number(height)));
  handle('recordAudio', (file, seconds) => recordAudio(optText(file, 'The file'), Number(seconds ?? 5)));
  handle('stop', () => stop());
}

import { getAgentScreenBridge, type ScreenPointerAction, type ScreenWindow } from '@/lib/agentScreen';
import { CommandError, type Area, type Args, type Param } from './types';
import { call, command, need } from './util';

/**
 * `din screen`: the Assistant's own screen (electron/agent-screen.mts), out
 * of the user's sight and hearing, where the programs it tests run, and
 * `run`, which puts a program there or on the user's screen: always one or
 * the other, said each time. The din client runs the program itself, with
 * the environment `run` answers (electron/din-cli.mts), as it runs ssh for
 * `din vms ssh`. The rest see and drive the screen as `din vms` does a
 * machine's: its pixels are the points click, drag and scroll take.
 */

const screen = () => need(getAgentScreenBridge(), 'The Assistant’s screen');
const X: Param = { name: 'x', type: 'integer', positional: true, min: 0, help: 'Pixels from the left of the screen (din screen shot)' };
const Y: Param = { name: 'y', type: 'integer', positional: true, min: 0, help: 'Pixels from the top of the screen' };
const WINDOW: Param = { name: 'window', type: 'string', positional: true, help: 'The window, by id (din screen windows) or name' };

/** Why the choice matters, for whoever left it out. */
const CHOOSE = [
  'Say where it goes: --hidden or --visible.',
  '  --hidden   the Assistant’s own screen, out of the user’s sight and hearing: for testing',
  '             and anything the user needn’t interact with, so their work isn’t disturbed',
  '             (din screen shot, click, type and key see and drive it)',
  '  --visible  the user’s screen and speakers: only when they asked to see or use it, or',
  '             it’s made for them to',
].join('\n');

function windowLine(w: ScreenWindow): string {
  const flags = [w.focused ? 'focused' : '', w.shell === 'x11' ? 'X11' : ''].filter(Boolean).join(', ');
  return `${w.id}\t${w.app || '?'}\t${w.title || '(untitled)'}\t${w.width}×${w.height} at ${w.x},${w.y}${flags ? `\t(${flags})` : ''}`;
}

async function act(action: ScreenPointerAction): Promise<void> {
  await call(screen().pointer(action));
}

export const screenArea: Area = {
  name: 'screen',
  summary: 'The Assistant’s own screen, out of your sight and hearing, for the programs it tests; and running a program there or on yours',
  commands: [
    command(
      'screen',
      'run',
      'Run a program on the Assistant’s screen (--hidden: for testing, out of the user’s sight and hearing) or on the user’s (--visible: when they asked to see or use it); one or the other is required. From a terminal it runs the program there, its output and exit code its own',
      [
        { name: 'hidden', type: 'boolean', optional: true, help: 'On the Assistant’s screen, silent: testing, and anything the user needn’t interact with' },
        { name: 'visible', type: 'boolean', optional: true, help: 'On the user’s screen, through their speakers: only when they asked to see or use it' },
        { name: 'command', type: 'string', positional: true, rest: true, help: 'The program and its arguments (after --)' },
      ],
      async (args) => {
        const hidden = args.optBool('hidden') === true;
        const visible = args.optBool('visible') === true;
        if (hidden === visible) throw new CommandError(hidden ? 'Choose one: --hidden or --visible, not both' : CHOOSE, 'usage');
        const argv = args.list('command');
        if (argv.length === 0) throw new CommandError('Say what to run, after --', 'usage');
        const environment = await call(screen().environment(hidden ? 'hidden' : 'visible'));
        const where = hidden ? 'the Assistant’s screen' : 'the user’s screen';
        return { data: { ...environment, argv }, text: `Run from a terminal, din screen run puts ${argv[0]} on ${where}` };
      },
    ),
    command('screen', 'status', 'Whether the Assistant’s screen is running, its size, and its windows', [], async () => {
      const status = await call(screen().status());
      if (!status.running) return { data: status, text: `Not running (${status.width}×${status.height} when it is); din screen run --hidden starts it` };
      const lines = [`Running, ${status.width}×${status.height}, sound to “${status.sink}”, nowhere you hear`];
      lines.push(status.windows.length ? status.windows.map(windowLine).join('\n') : 'No windows');
      return { data: status, text: lines.join('\n') };
    }),
    command('screen', 'windows', 'The windows on the Assistant’s screen: id, app, title, size and place', [], async () => {
      const windows = await call(screen().windows());
      return { data: windows, text: windows.length ? windows.map(windowLine).join('\n') : 'No windows' };
    }),
    command(
      'screen',
      'shot',
      'Save the Assistant’s screen, or one window of it, as a PNG, and print where; the screen’s pixels are the points click, drag and scroll take',
      [
        { name: 'file', type: 'path', positional: true, optional: true, help: 'Where to save it (default: a file in the temporary folder)' },
        { name: 'window', type: 'string', optional: true, help: 'Only this window, by id or name' },
      ],
      async (args) => {
        const shot = await call(screen().screenshot(args.optString('file'), args.optString('window')));
        const at = shot.x || shot.y ? ` at ${shot.x},${shot.y}` : '';
        return { data: shot, text: `${shot.path}\t${shot.width}×${shot.height}${at}` };
      },
    ),
    command(
      'screen',
      'key',
      'Press keys on the Assistant’s screen, a combination at a time, in the focused window: ctrl+s, return, esc, tab, f5, up, shift+tab, super+space',
      [{ name: 'keys', type: 'string', positional: true, rest: true, help: 'The combinations, in turn' }],
      async (args) => {
        const keys = args.list('keys');
        if (keys.length === 0) throw new CommandError('Say which keys to press', 'usage');
        await call(screen().pressKeys(keys));
      },
    ),
    command(
      'screen',
      'type',
      'Type text into the focused window on the Assistant’s screen (\\n is return)',
      [{ name: 'text', type: 'string', positional: true, rest: true, help: 'What to type (words are joined with spaces)' }],
      async (args) => {
        const text = args.list('text').join(' ').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
        if (!text) throw new CommandError('Say what to type', 'usage');
        await call(screen().typeText(text));
      },
    ),
    command(
      'screen',
      'click',
      'Click at a point of the Assistant’s screen',
      [
        X, Y,
        { name: 'button', type: 'string', optional: true, choices: ['left', 'right', 'middle'], help: 'Which button (default: left)' },
        { name: 'double', type: 'boolean', optional: true, help: 'A double click' },
      ],
      async (args) => {
        await act({
          kind: 'click',
          x: args.number('x'),
          y: args.number('y'),
          button: (args.optString('button') ?? 'left') as ScreenPointerAction['button'],
          count: args.optBool('double') ? 2 : 1,
        });
      },
    ),
    command('screen', 'move', 'Move the Assistant’s screen’s pointer to a point, as hovering does', [X, Y], async (args) => {
      await act({ kind: 'move', x: args.number('x'), y: args.number('y') });
    }),
    command(
      'screen',
      'drag',
      'Drag with the Assistant’s screen’s pointer, from one point to another',
      [
        X, Y,
        { name: 'to-x', type: 'integer', positional: true, min: 0, help: 'Where to let go, from the left' },
        { name: 'to-y', type: 'integer', positional: true, min: 0, help: 'Where to let go, from the top' },
      ],
      async (args) => {
        await act({ kind: 'drag', x: args.number('x'), y: args.number('y'), toX: args.number('to-x'), toY: args.number('to-y') });
      },
    ),
    command(
      'screen',
      'scroll',
      'Scroll at a point of the Assistant’s screen',
      [X, Y, { name: 'amount', type: 'integer', positional: true, min: -100, max: 100, help: 'Notches of the wheel: down when positive, up when negative' }],
      async (args) => {
        await act({ kind: 'scroll', x: args.number('x'), y: args.number('y'), amount: args.number('amount') });
      },
    ),
    command('screen', 'focus', 'Bring a window on the Assistant’s screen to the front, for keys and typing', [WINDOW], async (args: Args) => {
      const w = await call(screen().focus(args.string('window')));
      return { data: w, text: `Focused ${w.title || w.app}` };
    }),
    command('screen', 'close', 'Ask a window on the Assistant’s screen to close, as its close button would', [WINDOW], async (args: Args) => {
      const w = await call(screen().close(args.string('window')));
      return { data: w, text: `Asked ${w.title || w.app} to close` };
    }),
    command(
      'screen',
      'size',
      'Set the Assistant’s screen’s size, in pixels (1920×1080 to begin with); it stays for the next time',
      [{ name: 'size', type: 'string', positional: true, help: 'WIDTHxHEIGHT, like 1280x720' }],
      async (args) => {
        const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(args.string('size'));
        if (!match) throw new CommandError('Give it as WIDTHxHEIGHT, like 1280x720', 'usage');
        const size = await call(screen().resize(Number(match[1]), Number(match[2])));
        return { data: size, text: `${size.width}×${size.height}` };
      },
    ),
    command(
      'screen',
      'record-audio',
      'Record what plays on the Assistant’s screen, which nobody hears, to a WAV file, and print where',
      [
        { name: 'file', type: 'path', positional: true, optional: true, help: 'Where to save it (default: a file in the temporary folder)' },
        { name: 'seconds', type: 'number', optional: true, min: 0.1, max: 300, help: 'How long (default: 5)' },
      ],
      async (args) => {
        const recording = await call(screen().recordAudio(args.optString('file'), args.optNumber('seconds') ?? 5));
        return { data: recording, text: recording.path };
      },
    ),
    command('screen', 'stop', 'Turn the Assistant’s screen off; the programs on it lose their display and usually quit', [], async () => {
      const was = await call(screen().stop());
      return { data: { stopped: was }, text: was ? 'Stopped' : 'It wasn’t running' };
    }),
  ],
};

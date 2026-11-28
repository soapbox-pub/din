// How much of the computer the Assistant's commands get
// (window.dinos.assistant.cpu, for Settings → Assistant and `din assistant
// cpu`).
//
// DinOS's din-agent-cpu (os/din-agent-cpu.sh, DIN_AGENT_CPU) does it: Din's
// OpenCode plugin runs every command the agent runs in one slice of the
// user's systemd, on a third of the threads (light), half of them, or all,
// always giving way to everything else. It's the user's own systemd, so no
// sudo.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { ipcMain } from 'electron';
import { runCommand } from './system.mts';

export type AgentCpuLevel = 'light' | 'half' | 'all';

export interface AgentCpuStatus {
  /** Whether it can be chosen here: DinOS. */
  available: boolean;
  level: AgentCpuLevel;
  /** The threads the commands may use, of `total`. */
  threads: number;
  total: number;
}

const HELPER = process.env.DIN_AGENT_CPU;
const LEVELS: readonly AgentCpuLevel[] = ['light', 'half', 'all'];

function isLevel(value: unknown): value is AgentCpuLevel {
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value);
}

function parse(stdout: string): AgentCpuStatus {
  const data = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
  return {
    available: true,
    level: isLevel(data.level) ? data.level : 'light',
    threads: typeof data.threads === 'number' ? data.threads : 0,
    total: typeof data.total === 'number' ? data.total : 0,
  };
}

async function readStatus(): Promise<AgentCpuStatus> {
  if (!HELPER) return { available: false, level: 'light', threads: 0, total: 0 };
  const { stdout } = await runCommand(HELPER, ['get', '--json'], { timeout: 10_000 });
  return parse(stdout);
}

export function registerAgentCpuHandlers(options: {
  assertShellSender: (event: Electron.IpcMainInvokeEvent) => void;
}): void {
  const { assertShellSender } = options;

  ipcMain.handle('assistant:cpu', async (event) => {
    assertShellSender(event);
    return readStatus();
  });

  ipcMain.handle('assistant:setCpu', async (event, level: unknown) => {
    assertShellSender(event);
    if (!isLevel(level)) throw new Error('Choose light, half or all');
    if (!HELPER) throw new Error('How much of the computer the assistant’s commands get can only be chosen on DinOS');
    const { stdout } = await runCommand(HELPER, ['set', level], { timeout: 30_000 });
    return parse(stdout);
  });
}

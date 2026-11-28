/*
 * The agent's commands, at a share of the computer: each shell command
 * starts in DinOS's din-agent.slice, through `din-agent-cpu run`
 * (os/din-agent-cpu.sh), on the cores Settings → Assistant gives it, at low
 * priority, with whatever else wants the CPU, the disk or memory winning.
 * The model needn't remember to ask for it, and can't forget.
 *
 * `shell.create.before` comes after OpenCode's permission rules, which see
 * the command as the agent wrote it. The command is run by the same shell,
 * with the arguments OpenCode gives it, inside the helper, which `exec`s into
 * it: the process OpenCode waits on, times out and stops is the command's
 * own. Where the helper isn't installed (Din on another system), commands
 * run as they are.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { PluginContext, ShellCreateBefore } from './types.ts';

/** The running system's: an update brings a new one without restarting the server. */
const HELPER = '/run/current-system/sw/bin/din-agent-cpu';

/** Shells whose `-c` takes the command the way this quotes it. */
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh']);

/** secrets.ts's tag line, which must stay first for it to find. */
const SECRETS_TAG_LINE = /^#din-secrets:[0-9a-f-]{36}\n/;

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function setupAgentCpu(ctx: PluginContext): Promise<void> {
  await ctx.shell.hook('create.before', (event: ShellCreateBefore) => {
    const name = path.basename(event.shell);
    if (!POSIX_SHELLS.has(name) || !existsSync(HELPER)) return;
    const tag = SECRETS_TAG_LINE.exec(event.command)?.[0] ?? '';
    const command = event.command.slice(tag.length);
    // As OpenCode runs zsh: without failing a command on a glob that
    // matches nothing.
    const args = name === 'zsh' ? ['+o', 'nomatch', '-c'] : ['-c'];
    event.command = `${tag}exec ${quote(HELPER)} run ${[event.shell, ...args, command].map(quote).join(' ')}`;
  });
}

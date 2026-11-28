/**
 * How much of the computer the Assistant's commands get, on DinOS: every
 * command the agent runs shares one slice of the system, on a third of the
 * threads, half of them or all, giving way to everything else whichever it
 * is (electron/agent-cpu.mts, os/din-agent-cpu.sh). Settings → Assistant
 * and `din assistant cpu` choose it through `setAgentCpu`.
 */
import { getAssistantBridge } from '@/lib/assistant';

export type AgentCpuLevel = 'light' | 'half' | 'all';

export interface AgentCpuStatus {
  /** Whether it can be chosen here: DinOS. */
  available: boolean;
  level: AgentCpuLevel;
  /** The threads the commands may use, of `total`. */
  threads: number;
  total: number;
}

export const AGENT_CPU_LEVELS: readonly AgentCpuLevel[] = ['light', 'half', 'all'];

/** How Settings and `din assistant cpu` name each. */
export const AGENT_CPU_META: Record<AgentCpuLevel, { label: string; description: string }> = {
  light: {
    label: 'A third',
    description: 'Builds and tests run on a third of the processor, leaving the rest to you.',
  },
  half: {
    label: 'Half',
    description: 'Faster builds, on half of the processor.',
  },
  all: {
    label: 'All of it',
    description: 'As fast as the computer goes, still giving way whenever you need it.',
  },
};

/** "8 of 24 threads", or nothing when it isn't known. */
export function describeAgentCpu(status: AgentCpuStatus): string {
  return status.total > 0 ? `${status.threads} of ${status.total} threads` : '';
}

/** Choose it: Settings' choice and `din assistant cpu` alike. */
export async function setAgentCpu(level: AgentCpuLevel): Promise<AgentCpuStatus> {
  const bridge = getAssistantBridge();
  if (!bridge) throw new Error('Assistant bridge unavailable');
  if (!AGENT_CPU_LEVELS.includes(level)) throw new Error(`Choose ${AGENT_CPU_LEVELS.join(', ')}`);
  const status = await bridge.cpu();
  if (!status.available) throw new Error('How much of the computer the assistant’s commands get can only be chosen on DinOS');
  return bridge.setCpu(level);
}

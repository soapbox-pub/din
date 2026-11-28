import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AGENT_CPU_LEVELS, AGENT_CPU_META, describeAgentCpu, setAgentCpu, type AgentCpuLevel, type AgentCpuStatus } from '@/lib/agentCpu';
import { cleanAssistantError, getAssistantBridge } from '@/lib/assistant';
import { cn } from '@/lib/utils';
import { RadioMark } from '@/shared/settingsChrome';
import { SettingsSubHeading } from '@/shared/settingsSection';
import { settingsGroup, settingsRowButton } from '@/shared/settingsChromeStyles';

const QUERY_KEY = ['assistant', 'cpu'];

/**
 * Settings → Assistant's "Commands may use": how much of the processor the
 * agent's builds, tests and encodes get, on DinOS (src/lib/agentCpu.ts).
 * `din assistant cpu` does the same.
 */
export function AgentCpuSetting() {
  const queryClient = useQueryClient();
  const status = useQuery<AgentCpuStatus>({
    queryKey: QUERY_KEY,
    queryFn: () => {
      const bridge = getAssistantBridge();
      if (!bridge) throw new Error('Assistant bridge unavailable');
      return bridge.cpu();
    },
    enabled: getAssistantBridge() !== undefined,
    // Only Settings or `din` changes it.
    refetchInterval: 30_000,
    retry: false,
  });
  const change = useMutation<AgentCpuStatus, Error, AgentCpuLevel>({
    mutationFn: setAgentCpu,
    onSuccess: (next) => queryClient.setQueryData(QUERY_KEY, next),
  });

  if (!status.data?.available) return null;
  const selected = change.isPending ? change.variables : status.data.level;
  const threads = describeAgentCpu(status.data);

  return (
    <div className="space-y-3">
      <SettingsSubHeading>Commands may use</SettingsSubHeading>
      <div role="radiogroup" aria-label="Commands may use" className={settingsGroup}>
        {AGENT_CPU_LEVELS.map((level) => {
          const meta = AGENT_CPU_META[level];
          const active = selected === level;
          return (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={change.isPending}
              onClick={() => {
                if (level !== status.data?.level) change.mutate(level);
              }}
              className={cn(settingsRowButton, 'items-start py-3 disabled:opacity-60')}
            >
              <RadioMark checked={active} className="mt-0.5" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{meta.label}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{meta.description}</span>
              </span>
            </button>
          );
        })}
      </div>
      <p className="text-xs text-muted-foreground">
        Every command the agent runs shares this{threads ? ` (now ${threads})` : ''}, and gives way to your apps whenever
        they need the processor, the disk or memory.
      </p>
      {change.isError && <p className="text-sm text-destructive">{cleanAssistantError(change.error)}</p>}
    </div>
  );
}

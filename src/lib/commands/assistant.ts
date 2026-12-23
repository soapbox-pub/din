import {
  formatCost,
  formatCount,
  getAssistantBridge,
  modelKey,
  projectStats,
  totalTokens,
  worktreeMainCheckout,
  type SkillInfo,
  type SkillSettings,
  type StatsSpan,
} from '@/lib/assistant';
import { AGENT_CPU_LEVELS, AGENT_CPU_META, describeAgentCpu, setAgentCpu, type AgentCpuLevel } from '@/lib/agentCpu';
import { isRemovableSource, removeSourceWording, skillSourceDetail, skillSourceName } from '@/lib/assistantSkills';
import { connectClaudeProvider } from '@/lib/claudeProvider';
import { connectShakespeareProvider, SHAKESPEARE_MONTHLY_LIMIT } from '@/lib/shakespeareProvider';
import { getFsBridge } from '@/lib/fs';
import { CATALOG, catalogEntry, describeHardware, describePull, describeSpeed, fitLocalModel, formatModelSize, getLocalModelsBridge, localModelTitle, pullProgress, rankLocalModels } from '@/lib/localModels';
import { usageText } from '@/shared/assistant/claudeUsage';
import { CommandError, type Area } from './types';
import { call, command, need, pick } from './util';

/** `din assistant`: OpenCode, the agent behind the Assistant, as Settings → Assistant shows it. */

const assistant = () => need(getAssistantBridge(), 'The assistant');
const localModels = () => need(getLocalModelsBridge(), 'Local models');

/** Ollama's state, once it's known to be running. */
async function ollama() {
  const state = await call(localModels().state());
  if (!state.available) throw new CommandError('Ollama isn’t installed (din features install local-ai)');
  if (!state.running) throw new CommandError(state.error ?? 'Ollama isn’t running');
  return state;
}

/** A model's name as typed, or a catalog model's by its title ("Qwen3.6 35B-A3B"). */
function modelName(query: string): string {
  const q = query.trim();
  const byTitle = CATALOG.find((m) => m.title.toLowerCase() === q.toLowerCase());
  return byTitle?.name ?? q;
}

/** The skills named, each by its id or a name that's only its. */
function pickSkills(settings: SkillSettings, names: string[]): SkillInfo[] {
  if (names.length === 0) throw new CommandError('Missing skill', 'usage');
  const all = settings.sources.flatMap((source) => source.skills);
  return names.map((name) => pick(all, name, (skill) => [skill.id, skill.name], 'skill'));
}

const skillProjectArg = { name: 'project', type: 'path', optional: true, help: 'Use this project folder instead of global skill settings' } as const;

async function setSkillsEnabled(names: string[], enabled: boolean, project?: string) {
  const bridge = assistant();
  const skills = pickSkills(await call(bridge.skills(project)), names);
  const settings = await call(bridge.changeSkills({ op: 'setEnabled', ids: skills.map((skill) => skill.id), enabled }, project));
  return {
    data: settings,
    text: `${skills.map((skill) => skill.id).join(', ')}: ${enabled ? 'on' : 'off'}${project ? ` in ${project}` : ''}`,
  };
}

export const assistantArea: Area = {
  name: 'assistant',
  summary: 'OpenCode, the agent behind the Assistant: its status, updating it, restarting it, Claude and Shakespeare AI for it, models on this computer (Ollama), its skills and their folders, and how much of the processor its commands may use',
  commands: [
    command('assistant', 'status', 'OpenCode’s version, whether its server runs, and any newer release', [], async () => {
      const status = await call(assistant().status());
      return {
        data: status,
        text: [
          status.binary ? `opencode: ${status.version ?? '?'} (${status.binary})` : `opencode: ${status.version ? `${status.version}, too old` : 'not installed'}`,
          `server: ${status.updating ? 'updating' : status.running ? (status.connected ? 'running' : 'running, connecting') : 'not running'}`,
          status.update ? `update: ${status.update} is out` : '',
          status.error ? `error: ${status.error}` : '',
        ].filter(Boolean).join('\n'),
      };
    }),
    command('assistant', 'check', 'Ask OpenCode’s update service for a newer release now', [], async () => {
      const update = await call(assistant().checkUpdate());
      return { data: { update }, text: update ? `OpenCode ${update} is out (din assistant update)` : 'OpenCode is up to date' };
    }),
    command(
      'assistant',
      'update',
      'Update OpenCode to its newest release, as Update does in Settings → Assistant; restarting its server stops whatever the agent is doing, this command’s caller included',
      [],
      async (_args, ctx) => {
        const bridge = assistant();
        const { update } = await call(bridge.status());
        ctx.progress?.({ text: update ? `Updating OpenCode to ${update}` : 'Updating OpenCode' });
        await call(bridge.upgrade());
        const status = await call(bridge.status());
        return { data: status, text: `OpenCode is ${status.version ?? 'updated'}` };
      },
    ),
    command('assistant', 'cpu', 'How much of the processor the agent’s commands may use, all of them together: light (a third, the default), half, or all; always giving way to the user’s apps (DinOS)', [
      { name: 'level', type: 'string', positional: true, optional: true, choices: AGENT_CPU_LEVELS, help: 'light, half or all; without it, what’s chosen' },
    ], async (args) => {
      const next = args.has('level')
        ? await call(setAgentCpu(args.string('level') as AgentCpuLevel))
        : await call(assistant().cpu());
      if (!next.available) throw new CommandError('How much of the processor the agent’s commands get can only be chosen on DinOS');
      const threads = describeAgentCpu(next);
      return { data: next, text: `Commands may use: ${AGENT_CPU_META[next.level].label.toLowerCase()}${threads ? ` (${threads})` : ''}` };
    }),
    command('assistant', 'claude', 'Claude Code, behind the assistant’s Claude provider: whether it’s installed and signed in', [], async () => {
      const claude = await call(assistant().claude());
      return {
        data: claude,
        text: [
          claude.binary ? `claude: ${claude.version ?? '?'} (${claude.binary})` : 'claude: not installed',
          `signed in: ${claude.loggedIn ? (claude.account ?? 'yes') : 'no'}`,
          claude.error ? `error: ${claude.error}` : '',
        ].filter(Boolean).join('\n'),
      };
    }),
    command(
      'assistant',
      'claude-usage',
      'How much of the Claude plan is used, as Settings → Assistant shows under Claude: its session and weekly limits and when each resets',
      [],
      async () => {
        const usage = await call(assistant().claudeUsage(true));
        return { data: usage, text: usageText(usage) };
      },
    ),
    command(
      'assistant',
      'connect-claude',
      'Set up Claude for the assistant, as Add provider → Claude does: install Claude Code (asking on screen first), sign it in to a Claude plan in the browser, and connect OpenCode to it',
      [],
      async (_args, ctx) => {
        const bridge = assistant();
        let claude = await call(bridge.claude());
        if (!claude.binary) {
          const ok = await ctx.confirm({
            title: 'Install Claude Code?',
            description: 'The assistant’s Claude provider runs Claude Code, Anthropic’s agent, with your Claude plan. Din downloads it from Anthropic into ~/.local/bin.',
            action: 'Install',
          });
          if (!ok) throw new CommandError('You didn’t allow it');
          ctx.progress?.({ text: 'Installing Claude Code' });
          await call(bridge.claudeInstall());
          claude = await call(bridge.claude());
        }
        if (!claude.loggedIn) {
          const login = await call(bridge.claudeLogin());
          const page = login.url ?? login.codeUrl;
          if (page) ctx.openUrl(page);
          ctx.progress?.({ text: 'Waiting for you to sign in to Claude in the browser' });
          for (;;) {
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            claude = await call(bridge.claude());
            if (claude.loggedIn) break;
            if (!claude.login || claude.login.state === 'failed') {
              throw new CommandError(claude.login?.message ?? 'The sign-in was stopped');
            }
          }
        }
        await call(
          connectClaudeProvider(bridge, (step) =>
            ctx.progress?.({ text: step === 'restarting' ? 'Restarting OpenCode to find Claude Code' : 'Connecting the assistant to Claude' }),
          ),
        );
        return { data: { connected: true, account: claude.account }, text: `Claude is connected${claude.account ? ` (${claude.account})` : ''}` };
      },
    ),
    command(
      'assistant',
      'connect-shakespeare',
      `Connect the assistant to Shakespeare AI, as Add provider → Shakespeare AI does: make an API key for the signed-in Nostr account (asking on screen first), which may spend up to $${SHAKESPEARE_MONTHLY_LIMIT} of its credits a month, and give it to OpenCode in place of any it had`,
      [],
      async (_args, ctx) => {
        const signer = ctx.signer;
        if (!signer) throw new CommandError('Sign in to Din with your Nostr account first');
        const ok = await ctx.confirm({
          title: 'Connect Shakespeare AI?',
          description: `Din makes a Shakespeare AI key for your account, which may spend up to $${SHAKESPEARE_MONTHLY_LIMIT} of your credits a month, and the assistant uses it. Change its limit or revoke it on Shakespeare’s dashboard.`,
          action: 'Connect',
        });
        if (!ok) throw new CommandError('You didn’t allow it');
        ctx.progress?.({ text: 'Connecting the assistant to Shakespeare AI' });
        await call(connectShakespeareProvider({ signer }));
        return { data: { connected: true }, text: 'Shakespeare AI is connected' };
      },
    ),
    command('assistant', 'skills', 'List OpenCode skills by folder, including which are off', [skillProjectArg], async (args) => {
      const project = args.optString('project');
      const settings = await call(assistant().skills(project));
      const home = await getFsBridge()?.homedir().catch(() => undefined);
      return {
        data: settings,
        text: [
          project ? `Project: ${project}` : '',
          settings.error ? `error: ${settings.error}` : '',
          ...settings.sources.flatMap((source) => [
            `${skillSourceName(source, home)}${isRemovableSource(source) ? '' : ' (always there)'}: ${skillSourceDetail(source)}`,
            ...source.skills.map((skill) => `  ${skill.enabled ? 'on ' : 'off'}  ${skill.id}`),
          ]),
        ].filter(Boolean).join('\n'),
      };
    }),
    command(
      'assistant',
      'add-skill-folder',
      'Have OpenCode look for skills in a folder too, as Add folder does in Settings → Assistant (it’s added to “skills” in OpenCode’s config)',
      [{ name: 'folder', type: 'path', positional: true, help: 'The folder, which holds a folder with a SKILL.md for each skill' }],
      async (args, ctx) => {
        const path = args.string('folder');
        const ok = await ctx.confirm({
          title: 'Add this skills folder?',
          description: `OpenCode can load instructions from ${path}. Only add folders you trust.`,
          action: 'Add folder',
        });
        if (!ok) throw new CommandError('You didn’t allow it');
        const settings = await call(assistant().changeSkills({ op: 'addFolder', path }));
        return { data: settings };
      },
    ),
    command(
      'assistant',
      'remove-skill-folder',
      'Stop OpenCode looking for skills in a folder that was added, as Stop Using This Folder does in Settings → Assistant (asks on screen first); the folder and its skills stay where they are',
      [{ name: 'folder', type: 'string', positional: true, help: 'The folder, as din assistant skills names it or by its path' }],
      async (args, ctx) => {
        const bridge = assistant();
        const home = await getFsBridge()?.homedir().catch(() => undefined);
        const sources = (await call(bridge.skills())).sources.filter(isRemovableSource);
        const query = args.string('folder').replace(/(.)\/+$/, '$1');
        const source = pick(sources, query, (s) => [s.entry, s.path, skillSourceName(s, home)], 'added folder');
        const wording = removeSourceWording(source, home);
        const ok = await ctx.confirm({ title: wording.title, description: wording.description, action: wording.action, destructive: true });
        if (!ok) throw new CommandError('You didn’t allow it');
        const settings = await call(bridge.changeSkills({ op: 'removeFolder', entry: source.entry! }));
        return { data: settings };
      },
    ),
    command(
      'assistant',
      'enable-skill',
      'Turn skills back on, as their switches do in Settings → Assistant',
      [{ name: 'skill', type: 'string', positional: true, rest: true, help: 'Their ids (din assistant skills)' }, skillProjectArg],
      (args) => setSkillsEnabled(args.list('skill'), true, args.optString('project')),
    ),
    command(
      'assistant',
      'disable-skill',
      'Turn skills off: hidden from the agent, which can’t load them, in Din and in a Terminal’s opencode alike (a rule in OpenCode’s config; the files stay)',
      [{ name: 'skill', type: 'string', positional: true, rest: true, help: 'Their ids (din assistant skills)' }, skillProjectArg],
      (args) => setSkillsEnabled(args.list('skill'), false, args.optString('project')),
    ),
    command(
      'assistant',
      'terminal',
      'Show the terminal under a conversation in the Assistant, a shell in its folder, as Ctrl+`, Ctrl+Shift+I and the folder under its composer do (the conversation that runs it, else the one shown); --hide hides it, its shell still running',
      [
        { name: 'session', type: 'string', help: 'The conversation’s id (ses_…)' },
        { name: 'hide', type: 'boolean', help: 'Hide it instead' },
      ],
      (args, ctx) => {
        const sessionID = args.optString('session') ?? ctx.session ?? null;
        const terminal = args.optBool('hide') ? 'hide' : 'show';
        const nonce = Date.now();
        // Launches are merged into the window's last, so both are named (Assistant.tsx).
        ctx.actions.open('assistant', { sessionID, directory: null, terminal, terminalAt: nonce, nonce });
        return { data: { sessionID, terminal }, text: `The terminal is ${terminal === 'show' ? 'shown' : 'hidden'}` };
      },
    ),
    command(
      'assistant',
      'project',
      'Show a project’s page in the Assistant, as its heading in the conversation list and its name under a new tab’s composer do, and print what the agent has done in it there: conversations, messages, steps, tokens, cost, days active and models (a worktree counts as its repository)',
      [
        { name: 'folder', type: 'path', positional: true, optional: true, help: 'The project’s folder (the current one if left out)' },
        { name: 'days', type: 'string', choices: ['30', '90', 'all'], help: 'How far back the statistics go: 30 (the default) or 90 days, or all' },
        { name: 'open', type: 'boolean', help: 'Show its page (the default); --no-open only prints the statistics' },
      ],
      async (args, ctx) => {
        const given = (args.optString('folder') ?? ctx.cwd).replace(/(.)\/+$/, '$1');
        if (!given) throw new CommandError('Missing folder', 'usage');
        // A worktree's page is its main checkout's, as the conversation list has it.
        const gitFile = await getFsBridge()?.readFile(`${given}/.git`, 4096).catch(() => null);
        const folder = (gitFile && worktreeMainCheckout(new TextDecoder().decode(gitFile.data))) || given;
        const span = (args.optString('days') ?? '30') as StatsSpan;
        const stats = await projectStats(folder, span);
        if (args.optBool('open') !== false) {
          const nonce = Date.now();
          // Launches are merged into the window's last, so both are named (Assistant.tsx).
          ctx.actions.open('assistant', { sessionID: null, directory: null, project: folder, projectAt: nonce, nonce });
        }
        const tokens = totalTokens(stats.tokens);
        return {
          data: { folder, ...stats },
          text: [
            `${folder}, ${span === 'all' ? 'all time' : `the last ${span} days`}:`,
            `conversations: ${stats.sessions}${stats.subagents ? ` (and ${stats.subagents} subagents)` : ''}`,
            `messages sent: ${stats.prompts}`,
            `steps: ${stats.steps}`,
            `tokens: ${formatCount(tokens)} (${formatCount(stats.tokens.output + stats.tokens.reasoning)} written)`,
            `cost: ${formatCost(stats.cost) || '$0'}`,
            `days active: ${stats.activeDays}${stats.streak > 1 ? `, ${stats.streak} in a row` : ''}`,
            ...stats.models.map((m) => `model: ${modelKey(m.model)}${m.model.variant && m.model.variant !== 'default' ? ` (${m.model.variant})` : ''}, ${m.steps} steps${m.cost > 0 ? `, ${formatCost(m.cost)}` : ''}`),
          ].join('\n'),
        };
      },
    ),
    command('assistant', 'models', 'The AI models on this computer (Ollama’s), the best one for it, and the others Settings → Assistant offers', [], async () => {
      const state = await ollama();
      const { best, others } = rankLocalModels(state);
      const installed = new Set(state.models.map((m) => m.name));
      const line = (m: (typeof others)[number]) =>
        `${m.name}\t${m.title}\t${formatModelSize(m.size)}\t${m.fit.fit === 'good' ? describeSpeed(m.fit.speed) : m.fit.reason}${m.best ? '\tbest' : ''}${installed.has(m.name) ? '\tdownloaded' : ''}`;
      return {
        data: { ...state, best, others },
        text: [
          describeHardware(state),
          '',
          'Downloaded (the assistant lists them as ollama/<name>):',
          ...(state.models.length
            ? state.models.map((m) => `${m.name}\t${formatModelSize(m.size)}${m.loaded ? '\tin memory' : ''}${m.tools === false ? '\tno tools' : ''}`)
            : ['none']),
          ...state.pulls.map((p) => `${p.model}\t${describePull(p)}`),
          '',
          'Best for this computer:',
          ...(best ? [line(best)] : ['none runs well here']),
          '',
          'Others:',
          ...others.map(line),
        ].join('\n'),
      };
    }),
    command(
      'assistant',
      'download-model',
      'Download a model for the assistant to run on this computer, as Download does in Settings → Assistant: one Din offers (din assistant models) or any in Ollama’s library',
      [{ name: 'model', type: 'string', positional: true, help: 'Its name and tag ("qwen3.6:35b-a3b")' }],
      async (args, ctx) => {
        const name = modelName(args.string('model'));
        const state = await ollama();
        const entry = catalogEntry(name);
        const fit = entry ? fitLocalModel(entry, state) : undefined;
        if (fit?.fit === 'unsupported') throw new CommandError(`${entry?.title ?? name} can’t run here: ${fit.reason}`);
        const bridge = localModels();
        const stop = bridge.onChanged((next) => {
          const pull = next.pulls.find((p) => p.model === name);
          if (!pull) return;
          const progress = pullProgress(pull);
          const percent = progress !== null ? Math.floor(progress * 100) : undefined;
          ctx.progress?.(percent !== undefined ? { text: `${localModelTitle(name)}: ${describePull(pull)}`, percent } : { text: `${localModelTitle(name)}: ${describePull(pull)}` });
        });
        try {
          await call(bridge.pull(name));
        } finally {
          stop();
        }
        const note = fit && fit.fit !== 'good' ? ` (${fit.reason})` : '';
        return { text: `${localModelTitle(name)} is downloaded: the assistant lists it as ollama/${name}${note}` };
      },
    ),
    command(
      'assistant',
      'stop-model-download',
      'Stop downloading a model; downloading it again picks up where it stopped',
      [{ name: 'model', type: 'string', positional: true, help: 'Its name and tag' }],
      async (args) => {
        const name = modelName(args.string('model'));
        await call(localModels().cancel(name));
        return { text: `Stopped downloading ${localModelTitle(name)}` };
      },
    ),
    command(
      'assistant',
      'remove-model',
      'Delete a downloaded model from this computer, as Remove does in Settings → Assistant',
      [{ name: 'model', type: 'string', positional: true, help: 'Its name and tag (din assistant models)' }],
      async (args, ctx) => {
        const state = await ollama();
        const query = modelName(args.string('model'));
        const model = pick(state.models, query, (m) => [m.name, m.name.replace(/:latest$/, ''), localModelTitle(m.name)], 'model');
        const ok = await ctx.confirm({
          title: `Remove ${localModelTitle(model.name)}?`,
          description: `A command asked to delete it from this computer (${formatModelSize(model.size)}). The assistant can’t use it until it’s downloaded again.`,
          action: 'Remove',
          destructive: true,
        });
        if (!ok) throw new CommandError('You didn’t allow it');
        await call(localModels().remove(model.name));
        return { text: `${localModelTitle(model.name)} is removed` };
      },
    ),
    command('assistant', 'restart', 'Restart OpenCode’s server, as Restart does in Settings → Assistant, stopping whatever the agent is doing', [], async () => {
      await call(assistant().restart());
    }),
  ],
};

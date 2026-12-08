/**
 * Typed access to the assistant bridge exposed by the Electron preload
 * (`window.dinos.assistant`, see electron/preload.cjs + electron/assistant.mts),
 * and the slice of OpenCode's v2 server API that Din uses.
 *
 * OpenCode is the agent: it keeps sessions, runs their tools, and asks
 * before doing what its rules say to ask about. Its background server is
 * shared with the TUI in a Terminal, so sessions started in either show up
 * in both. The main process holds the server's credentials and passes
 * requests through (`request`) along with its events (`onEvent`). Absent
 * outside the Electron shell.
 */
import type { AgentCpuLevel, AgentCpuStatus } from '@/lib/agentCpu';

export interface AssistantStatus {
  enabled: boolean;
  binary: string | null;
  version: string | null;
  running: boolean;
  connected: boolean;
  installing: boolean;
  /** A newer OpenCode release than the one installed, or null. */
  update: string | null;
  /** OpenCode is updating to it, and its server restarting. */
  updating: boolean;
  error: string | null;
}

/** A `claude auth login` under way, or the last one (electron/claude-code.mts). */
export interface ClaudeLogin {
  state: 'starting' | 'waiting' | 'done' | 'failed';
  /** The sign-in page, which comes back to this computer by itself. */
  url: string | null;
  /** The page for signing in elsewhere, which shows a code to paste. */
  codeUrl: string | null;
  message: string | null;
}

/** Claude Code on this computer, for the Claude provider. */
export interface ClaudeCodeStatus {
  binary: string | null;
  version: string | null;
  loggedIn: boolean;
  /** Who it's signed in as, when it says. */
  account: string | null;
  installing: boolean;
  login: ClaudeLogin | null;
  error: string | null;
}

/** One of the Claude plan's limits (electron/claude-code.mts). */
export interface ClaudeUsageLimit {
  /** "Current session", "This week", "This week, Opus"… */
  label: string;
  /** 0 to 100. */
  percent: number;
  /** When it resets, as an ISO time. */
  resetsAt: string | null;
  /** Anthropic's say on how close it is: "normal", "warning", "critical"… */
  severity: string | null;
  /** Anthropic's headline pick: the one limit to show where there's room for one. */
  active: boolean;
}

/** The Claude plan's usage, as Claude Code's /usage shows it. */
export interface ClaudeUsage {
  /** "pro", "max"…, when the sign-in says. */
  plan: string | null;
  limits: ClaudeUsageLimit[];
  /** Pay-as-you-go usage past the plan's limits, where it's turned on. */
  extra: { used: number; limit: number | null; currency: string } | null;
  checkedAt: string;
}

/** A skill: instructions the agent loads when a task calls for them. */
export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  /** Its SKILL.md, or `skill://…` for one built into OpenCode. */
  path: string;
  /** Off, it's hidden from the agent and can't be loaded. */
  enabled: boolean;
}

/** Somewhere skills come from, and the ones found there. */
export interface SkillSource {
  /**
   * `folder` and `catalog` (a URL) are the user's, from OpenCode's config;
   * `default` is a folder OpenCode looks in anyway; `din` and `opencode`
   * come with them; `other` is anything found elsewhere.
   */
  kind: 'folder' | 'catalog' | 'default' | 'din' | 'opencode' | 'other';
  /** As the config has it ("~/Documents/skills"), for the user's. */
  entry: string | null;
  /** The folder, where it is one. */
  path: string | null;
  /** The folder isn't there. */
  missing: boolean;
  skills: SkillInfo[];
}

/** The assistant's skills, as OpenCode's config and server have them (electron/assistant-skills.mts). */
export interface SkillSettings {
  /** The config file changes are written to. */
  file: string;
  /** Why the config can't be read, when it can't; nothing can be changed until it's mended. */
  error: string | null;
  sources: SkillSource[];
}

export type SkillChange =
  | { op: 'addFolder'; path: string }
  | { op: 'removeFolder'; entry: string }
  | { op: 'setEnabled'; ids: string[]; enabled: boolean };

/**
 * One server event, slimmed by the main process: its type, the session it's
 * about, and its data for the kinds the shell reads (permission requests,
 * forms, sessions starting and ending). `din.connected` and
 * `din.disconnected` are the stream's own, and `din.skills` says the skills
 * or their folders were changed.
 */
export interface AssistantEvent {
  type: string;
  sessionID?: string;
  data?: Record<string, unknown>;
}

/**
 * A command of the agent's run with sudo, waiting on the user's approval or
 * the computer's password (electron/askpass.mts).
 */
export interface PasswordRequest {
  requestId: number;
  sessionID: string;
  /** The sudo command line. */
  command: string;
  /** Allow or Deny, rather than the password. */
  approve: boolean;
  /** What the command does, in words ("update Din"), for one of Din's own; then shown instead of it. */
  action?: string | null;
  /** What comes of it, in a sentence, with `action`. */
  detail?: string | null;
}

/** How an approval request is answered. */
export type ApprovalDecision = 'once' | 'conversation' | 'reject';

type Reply = { ok: true; status: number; data: unknown } | { ok: false; status: number; message: string };

export interface AssistantBridge {
  status(): Promise<AssistantStatus>;
  setEnabled(enabled: boolean): Promise<AssistantStatus>;
  install(): Promise<void>;
  restart(): Promise<void>;
  /** Ask OpenCode's update service now: the newer version, or null. */
  checkUpdate(): Promise<string | null>;
  /** Update OpenCode to its newest release, restarting its server (and stopping what the agent is doing). */
  upgrade(): Promise<void>;
  recentModels(): Promise<{ providerID: string; modelID: string }[]>;
  /** Claude Code, for the Claude provider: where it is and who it's signed in as. */
  claude(): Promise<ClaudeCodeStatus>;
  /** Run Claude Code's installer, into ~/.local/bin. */
  claudeInstall(): Promise<void>;
  /** Start signing Claude Code in to a Claude plan: the page to sign in on. */
  claudeLogin(): Promise<ClaudeLogin>;
  /** The code the sign-in page for other devices showed. */
  claudeCode(code: string): Promise<void>;
  /** Stop a sign-in under way. */
  claudeCancel(): Promise<void>;
  /** How much of the Claude plan is used; `fresh` asks Anthropic now rather than within the last 30 seconds. */
  claudeUsage(fresh?: boolean): Promise<ClaudeUsage>;
  /** The folders OpenCode finds skills in, their skills, and which are on, globally or in a PROJECT folder. The desktop's only. */
  skills(project?: string): Promise<SkillSettings>;
  /** Change them, in OpenCode's config (the PROJECT's own, given one): how things stand after. The desktop's only. */
  changeSkills(change: SkillChange, project?: string): Promise<SkillSettings>;
  /** How much of the computer the agent's commands get (src/lib/agentCpu.ts). The desktop's only. */
  cpu(): Promise<AgentCpuStatus>;
  /** Choose it, where it's `available`: how things stand after. The desktop's only. */
  setCpu(level: AgentCpuLevel): Promise<AgentCpuStatus>;
  request(method: string, path: string, body?: unknown): Promise<Reply>;
  /**
   * Git for the Assistant's side panel (electron/assistant-git.mts, typed in
   * src/lib/assistantGit.ts). Only the Assistant app may call it.
   */
  git(op: string, directory: string, arg?: unknown): Promise<unknown>;
  /** sudo's password and approval requests from the agent's commands. */
  passwords(): Promise<PasswordRequest[]>;
  /**
   * The password, or null to cancel. `ok` is false when the password isn't
   * right. `remember` stops sudo asking in its conversation.
   */
  answerPassword(requestId: number, password: string | null, remember?: boolean): Promise<{ ok: boolean }>;
  /** Answer an approval request: once, for the rest of its conversation, or not. */
  approve(requestId: number, decision: ApprovalDecision): Promise<void>;
  onStatus(callback: (status: AssistantStatus) => void): () => void;
  onEvent(callback: (event: AssistantEvent) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    assistant?: AssistantBridge;
  }
}

/** The assistant bridge, or undefined outside the Electron shell. */
export function getAssistantBridge(): AssistantBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  // An app granted it has it through window.din; the desktop, through window.dinos.
  return window.din?.system.assistant ?? window.dinos?.assistant;
}

/** Strip Electron's IPC error prefix so users see just the underlying message. */
export function cleanAssistantError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
}

// ---------------------------------------------------------------------------
// The server's types, as far as Din reads them.
// ---------------------------------------------------------------------------

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/** What `opencode stats` counts (OpenCode's SessionStats.Info), tools left out. */
export interface AssistantStats {
  range: { from: number; to: number };
  /** Top-level conversations, and subagents' apart. */
  sessions: number;
  subagents: number;
  /** Messages the user sent. */
  prompts: number;
  /** The model's turns: each reply, and each call to a tool in one. */
  steps: number;
  tokens: TokenUsage;
  cost: number;
  /** Days it worked on, and how many in a row up to today. */
  activeDays: number;
  streak: number;
  /** Steps a day, on the days it worked (YYYY-MM-DD, in the local time zone). */
  activity: { date: string; steps: number }[];
  models: { model: ModelRef; steps: number; tokens: TokenUsage; cost: number }[];
}

export interface SessionInfo {
  id: string;
  parentID?: string;
  /** The same for every worktree of a repository (its root commit). */
  projectID?: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
  cost: number;
  tokens: TokenUsage;
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  time: { created: number; updated: number; idle?: number; viewed?: number; archived?: number };
  location: { directory: string };
  /**
   * Undone back to before `messageID`: that message and what came after are
   * hidden, and `files` put back as they were. Redo brings it all back; the
   * next message sent makes it final.
   */
  revert?: { messageID: string; files?: FileDiff[] };
}

/** How a turn changed a file. */
export interface FileDiff {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: 'added' | 'deleted' | 'modified';
}

/** A command the server is running for a session: a tool call's, in the foreground or the background. */
export interface ShellInfo {
  id: string;
  status: 'running' | 'exited' | 'timeout' | 'killed';
  command: string;
  cwd: string;
  /** The folder the server lists it under, which asking about it again names. */
  directory: string;
  metadata: { sessionID?: string };
  time: { started: number; completed?: number };
}

/** A failure the server reports (a provider refusing a key, a tool crashing). */
export interface StructuredError {
  type?: string;
  message?: string;
}

export interface ToolContent {
  type: 'text' | 'file';
  text?: string;
  uri?: string;
  mime?: string;
  name?: string | null;
}

export type ToolState =
  | { status: 'streaming'; input: string }
  | { status: 'running'; input: Record<string, unknown>; metadata?: Record<string, unknown> }
  | {
      status: 'completed';
      input: Record<string, unknown>;
      content: ToolContent[];
      metadata?: Record<string, unknown>;
    }
  | {
      status: 'error';
      input: Record<string, unknown>;
      error: StructuredError;
      content?: ToolContent[];
      metadata?: Record<string, unknown>;
    };

export type AssistantContent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; time?: { created: number; completed?: number } }
  | { type: 'tool'; id: string; name: string; state: ToolState; time: { created: number; ran?: number; completed?: number } };

export interface PromptFile {
  mime: string;
  name?: string;
  /** A pasted file's contents, base64. */
  data?: string;
  source?: { type: 'inline' } | { type: 'uri'; uri: string };
}

interface MessageBase {
  id: string;
  time: { created: number; completed?: number };
}

export type SessionMessage =
  | (MessageBase & { type: 'user'; text: string; files?: PromptFile[] })
  | (MessageBase & {
      type: 'assistant';
      agent: string;
      model: ModelRef;
      content: AssistantContent[];
      finish?: string;
      error?: StructuredError;
      retry?: { attempt: number; at: number; error: StructuredError };
      /** What its last step used, once that step is done. */
      tokens?: TokenUsage;
      time: { created: number; streamed?: number; completed?: number };
    })
  | (MessageBase & {
      type: 'synthetic' | 'system';
      text: string;
      description?: string;
      /**
       * Set on the notice of background work finishing: `source` is what ran it
       * (`shell`, `subagent`, a tool's name), `state` how it ended
       * (`completed`, `error`, `cancelled`).
       */
      metadata?: { source?: string; state?: string };
    })
  | (MessageBase & { type: 'skill'; name: string; text: string })
  | (MessageBase & { type: 'shell'; command: string; status: string; output?: { output: string } })
  | (MessageBase & { type: 'agent-switched'; agent: string })
  | (MessageBase & { type: 'model-switched'; model: ModelRef })
  | (MessageBase & { type: 'location-switched'; location: { directory: string } })
  | (MessageBase & {
      type: 'compaction';
      status: 'running' | 'completed' | 'failed';
      /** Streams in while it runs. */
      summary?: string;
      error?: StructuredError;
    })
  | (MessageBase & { type: 'idle'; outcome: 'succeeded' | 'failed' | 'interrupted'; error?: StructuredError });

/**
 * A message sent while the agent works, waiting in the session's inbox until
 * the agent takes it (`steer`: at its next step; `queue`: once it's done).
 * Only the user's own are typed; the inbox also holds the server's.
 */
export interface QueuedMessage {
  id: string;
  sessionID: string;
  type: 'user';
  delivery: 'steer' | 'queue';
  time: { created: number };
  payload: { text: string; files?: PromptFile[] };
}

export interface PermissionRequest {
  id: string;
  sessionID: string;
  /** What the agent wants to do: `edit`, `bash`, `external_directory`, … */
  action: string;
  /** What it wants to do it to: paths, commands, URLs. */
  resources: string[];
  /** The patterns "always" would save. */
  save?: string[];
  message?: string;
  metadata?: Record<string, unknown>;
}

export type PermissionDecision = 'once' | 'always' | 'reject';

export interface FormOption {
  value: string;
  label: string;
  description?: string;
}

interface FormFieldBase {
  key: string;
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  when?: { key: string; op: 'eq' | 'neq'; value: string | number | boolean }[];
}

export type FormField =
  | (FormFieldBase & {
      type: 'string';
      placeholder?: string;
      default?: string;
      options?: FormOption[];
      custom?: boolean;
      maxLength?: number;
    })
  | (FormFieldBase & { type: 'number' | 'integer'; default?: number; minimum?: number; maximum?: number })
  | (FormFieldBase & { type: 'boolean'; default?: boolean })
  | (FormFieldBase & {
      type: 'multiselect';
      options: FormOption[];
      default?: string[];
      custom?: boolean;
      minItems?: number;
      maxItems?: number;
    })
  | (FormFieldBase & { type: 'external'; url: string });

export interface FormInfo {
  id: string;
  sessionID: string;
  title: string;
  fields: FormField[];
}

export type FormValue = string | number | boolean | string[];

export interface ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  family?: string;
  status: 'alpha' | 'beta' | 'deprecated' | 'active';
  enabled: boolean;
  time: { released: number };
  limit: { context: number; output: number };
  /** Where requests go; the provider's icon comes from its site. */
  settings?: { baseURL?: string };
  /** US dollars per million tokens, cheapest tier first. */
  cost?: { input: number; output: number }[];
  /** How hard it can think (`low`, `high`, `max`…), for models that let it be chosen. */
  variants?: { id: string }[];
}

export interface AgentInfo {
  id: string;
  name: string;
  mode: 'primary' | 'subagent' | 'all';
  hidden?: boolean;
  description?: string;
  /** Its own color (`#rrggbb`), when its config sets one. */
  color?: string | null;
}

/** A slash command the server runs: the built-in ones and the user's own. */
export interface CommandInfo {
  name: string;
  description?: string;
}

export type IntegrationMethod =
  | { type: 'key'; label?: string }
  | { type: 'env'; names: string[] }
  | { type: 'oauth'; id: string; label: string }
  | { type: 'command'; id: string; label: string; command: string[] }
  | { type: 'external'; id: string; label: string };

/** A problem a provider reports with how it's connected: sign in again (at `url`, if given). */
export interface ConnectionProblem {
  status: 'needs_auth';
  message: string;
  url?: string;
}

export type IntegrationConnection =
  | { type: 'env'; name: string; status?: ConnectionProblem }
  | { type: 'credential'; id: string; label: string; method: string; status?: ConnectionProblem };

export interface IntegrationInfo {
  id: string;
  name: string;
  methods: IntegrationMethod[];
  connections: IntegrationConnection[];
}

/** Providers Din shows by another name than OpenCode's: Claude Agent is Claude. */
const PROVIDER_NAMES: Record<string, string> = { 'claude-agent': 'Claude' };

/** A provider's name as Din shows it. */
export function providerName(providerID: string, name: string): string {
  return PROVIDER_NAMES[providerID] ?? name;
}

/** The credential ids a provider is connected with (not environment variables). */
export function credentialIDs(integration: IntegrationInfo): string[] {
  return integration.connections.flatMap((c) => (c.type === 'credential' ? [c.id] : []));
}

export interface OAuthAttempt {
  attemptID: string;
  url: string;
  instructions: string;
  /** `auto`: the provider calls back on its own; `code`: the user pastes one. */
  mode: 'auto' | 'code';
}

export type OAuthStatus = { status: 'pending' } | { status: 'complete' } | { status: 'failed'; message: string } | { status: 'expired' };

/**
 * A file attached to a prompt: a path on this computer, or pasted data. Or
 * a secret (`secret:<NAME>`, `secretAttachment`): its `secret` value, held
 * in memory alone, goes to Din's OpenCode plugin when the message is sent,
 * not in the message (`handOverSecrets`).
 */
export interface PromptAttachment {
  uri: string;
  name?: string;
  secret?: string;
}

/** Where a secret's name goes in its attachment's `uri`. */
export const SECRET_URI = 'secret:';

/** What an environment variable's name may be, as a secret's is. */
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** A secret as an attachment: its name, and its value until it's handed over. */
export function secretAttachment(name: string, value?: string): PromptAttachment {
  return { uri: `${SECRET_URI}${name}`, name: `$${name}`, ...(value !== undefined ? { secret: value } : {}) };
}

/** The secret an attachment is, by its name, or null for a file. */
export function secretName(file: { uri?: string }): string | null {
  return file.uri?.startsWith(SECRET_URI) ? file.uri.slice(SECRET_URI.length) : null;
}

/**
 * Give a conversation the secrets among `files` (an environment variable of
 * its commands, through Din's OpenCode plugin, os/opencode/plugins/din) and
 * return the files without them. One already given (no value, as in a
 * message undone and sent again) is left out.
 */
async function handOverSecrets(sessionID: string, files: PromptAttachment[]): Promise<PromptAttachment[]> {
  for (const file of files) {
    const name = secretName(file);
    if (name && file.secret !== undefined) await assistantApi.setSecret(sessionID, name, file.secret);
  }
  return files.filter((file) => secretName(file) === null);
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export class AssistantError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'AssistantError';
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const bridge = getAssistantBridge();
  if (!bridge) throw new AssistantError('The assistant needs Din’s desktop app', 0);
  const reply = await bridge.request(method, path, body);
  if (!reply.ok) throw new AssistantError(reply.message, reply.status);
  return reply.data as T;
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

const id = (value: string) => encodeURIComponent(value);

/** A page of a list the server pages through, and where the next one starts. */
interface Paged<T> {
  data: T[];
  cursor?: { next?: string | null };
}

/** The server hands out a cursor even on the last page; a full page is what says there may be more. */
function nextCursor<T>(reply: Paged<T>, limit: number): string | null {
  return reply.data.length >= limit ? (reply.cursor?.next ?? null) : null;
}

/** The most a page of sessions or messages may hold. */
export const ASSISTANT_PAGE_MAX = 200;

/** Sessions, newest first, and the cursor to the page after them (null on the last). */
export interface SessionPage {
  sessions: SessionInfo[];
  next: string | null;
}

/** Messages, oldest first, and the cursor to the ones before them (null at the start). */
export interface MessagePage {
  messages: SessionMessage[];
  older: string | null;
}

/** How far back a project's statistics go: the last 30 or 90 days, or all time. */
export type StatsSpan = '30' | '90' | 'all';

/**
 * A folder's project's statistics over `span`, as `opencode stats --project`
 * counts them: by OpenCode's project ID, so every worktree of a repository
 * counts (and other repositories made from the same template too).
 */
export async function projectStats(directory: string, span: StatsSpan): Promise<AssistantStats> {
  const { id: project } = await assistantApi.location(directory);
  const now = new Date();
  let from: number | undefined;
  if (span !== 'all') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    start.setDate(start.getDate() - (Number(span) - 1));
    from = start.getTime();
  }
  return assistantApi.stats({ project, from, to: now.getTime() + 1 });
}

/** A count to read at a glance: 912, 12.4K, 3.1M, 8.2B. */
export function formatCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const [value, unit] = n < 1e6 ? [n / 1e3, 'K'] : n < 1e9 ? [n / 1e6, 'M'] : [n / 1e9, 'B'];
  return `${value < 10 ? value.toFixed(1).replace(/\.0$/, '') : Math.round(value)}${unit}`;
}

/** Every token a model read and wrote, cached ones included. */
export function totalTokens(tokens: TokenUsage): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

/** OpenCode's API, the requests Din makes. */
export const assistantApi = {
  /**
   * Top-level sessions (not subagents'), recently updated first: a page of
   * them, all of them or those whose title has `search`, or one project's.
   * `cursor` goes on from an earlier page, with that page's filters.
   */
  sessions: async (options: { limit?: number; cursor?: string; search?: string; project?: string } = {}): Promise<SessionPage> => {
    const { limit = 100, cursor, search, project } = options;
    const reply = await call<Paged<SessionInfo>>(
      'GET',
      `/api/session${query(cursor ? { limit, cursor } : { limit, parentID: 'null', order: 'desc', search, project })}`,
    );
    return { sessions: reply.data, next: nextCursor(reply, limit) };
  },

  session: async (sessionID: string) =>
    (await call<{ data: SessionInfo }>('GET', `/api/session/${id(sessionID)}`)).data,

  /** The OpenCode project a folder is in: its ID (a repository's root commit) and its folder. */
  location: async (directory: string) =>
    (await call<{ directory: string; project: { id: string; directory: string } }>('GET', `/api/location${query({ 'location[directory]': directory })}`)).project,

  /**
   * What the agent did between `from` and `to` (ms), in one project or all
   * of them, as `opencode stats` shows it: conversations, prompts, steps,
   * tokens, cost, the days it worked, and its models.
   */
  stats: (options: { project?: string; from?: number; to?: number }) =>
    call<{ data: AssistantStats }>(
      'GET',
      `/api/experimental/session/stats${query({
        project: options.project,
        from: options.from,
        to: options.to,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        tools: 'none',
      })}`,
    ).then((reply) => reply.data),

  /** The sessions working right now. */
  active: async () => Object.keys((await call<{ data: Record<string, unknown> }>('GET', '/api/session/active')).data),

  /** A session's latest messages, or with `cursor` the ones before an earlier page's. */
  messages: async (sessionID: string, options: { limit?: number; cursor?: string } = {}): Promise<MessagePage> => {
    const { limit = 150, cursor } = options;
    const reply = await call<Paged<SessionMessage>>(
      'GET',
      `/api/session/${id(sessionID)}/message${query(cursor ? { limit, cursor } : { limit, order: 'desc' })}`,
    );
    return { messages: [...reply.data].reverse(), older: nextCursor(reply, limit) };
  },

  create: async (options: { directory?: string; model?: ModelRef; agent?: string; title?: string }) =>
    (
      await call<{ data: SessionInfo }>('POST', '/api/session', {
        ...(options.title ? { title: options.title } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.directory ? { location: { directory: options.directory } } : {}),
      })
    ).data,

  prompt: async (sessionID: string, text: string, attached: PromptAttachment[] = []) => {
    const files = await handOverSecrets(sessionID, attached);
    return call<unknown>('POST', `/api/session/${id(sessionID)}/prompt`, {
      text,
      ...(files.length > 0 ? { files } : {}),
    });
  },

  /**
   * Give a conversation a secret: an environment variable of its shell
   * commands, never in the conversation (Din's OpenCode plugin).
   */
  setSecret: (sessionID: string, name: string, value: string) =>
    call<unknown>('POST', '/api/rpc/din-secrets/set', { input: { sessionID, name, value } }),

  /** Answer the agent's `ask_secret` call `callID`: with the value, or with none to decline. */
  answerSecret: async (sessionID: string, callID: string, value: string | null) =>
    (
      await call<{ output?: { ok?: boolean } }>('POST', '/api/rpc/din-secrets/answer', {
        input: { sessionID, callID, ...(value !== null ? { value } : {}) },
      })
    ).output?.ok === true,

  /**
   * Give the agent something the user didn't type, ahead of their next
   * message, without starting it: shown in the conversation as `description`.
   */
  synthetic: (sessionID: string, text: string, description: string) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/synthetic`, { text, description, resume: false }),

  /** Run a slash command (`/review branch` is `review` with `branch`). */
  command: async (sessionID: string, name: string, text: string, attached: PromptAttachment[] = []) => {
    const files = await handOverSecrets(sessionID, attached);
    return call<unknown>('POST', `/api/session/${id(sessionID)}/command`, {
      name,
      text,
      ...(files.length > 0 ? { files } : {}),
    });
  },

  /** Summarize the conversation so far, to free up the model's context. */
  compact: (sessionID: string) => call<unknown>('POST', `/api/session/${id(sessionID)}/compact`, {}),

  /** The user's messages the agent hasn't taken yet, oldest first. */
  inbox: async (sessionID: string) =>
    (await call<{ data: { type: string }[] }>('GET', `/api/session/${id(sessionID)}/inbox`)).data.filter(
      (item): item is QueuedMessage => item.type === 'user',
    ),

  /** Take back a queued message. One already taken is left alone. */
  cancelQueued: (sessionID: string, inboxID: string) =>
    call<unknown>('DELETE', `/api/session/${id(sessionID)}/inbox/${id(inboxID)}`),

  interrupt: (sessionID: string) => call<unknown>('POST', `/api/session/${id(sessionID)}/interrupt`),

  /** Resolves once the session has stopped working. */
  wait: (sessionID: string) => call<unknown>('POST', `/api/experimental/session/${id(sessionID)}/wait`),

  /**
   * Undo back to before `messageID`: hide it and what came after, and put
   * the files those turns changed back. Again with an earlier message goes
   * further back. Refused while the session works.
   */
  undo: (sessionID: string, messageID: string) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/revert/stage`, { messageID }),

  /** Bring back everything undone, files too. */
  redo: (sessionID: string) => call<unknown>('DELETE', `/api/session/${id(sessionID)}/revert`),

  /**
   * Move the commands and subagents the agent is waiting on to the
   * background, so it carries on while they run (the TUI's Ctrl+B). A no-op
   * when it isn't waiting on any.
   */
  background: (sessionID: string) => call<unknown>('POST', `/api/session/${id(sessionID)}/background`),

  /** The commands running in a folder, every session's that works there. */
  shells: async (directory: string) =>
    (await call<{ data: Omit<ShellInfo, 'directory'>[] }>('GET', `/api/shell${query({ 'location[directory]': directory })}`)).data
      .filter((shell) => shell.status === 'running')
      .map((shell): ShellInfo => ({ ...shell, directory })),

  /** Stop a command and forget its output. */
  killShell: (directory: string, shellID: string) =>
    call<unknown>('DELETE', `/api/shell/${id(shellID)}${query({ 'location[directory]': directory })}`),

  rename: (sessionID: string, title: string) => call<unknown>('PATCH', `/api/session/${id(sessionID)}`, { title }),

  /** Carry a conversation on in another folder, the agent working there from then on. */
  move: (sessionID: string, directory: string) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/move`, { directory }),

  remove: (sessionID: string) => call<unknown>('DELETE', `/api/session/${id(sessionID)}`),

  /**
   * A new conversation with this one's history: all of it, or what came
   * before the message `before`. The original carries on unchanged.
   */
  fork: async (sessionID: string, before?: string) =>
    (await call<{ data: SessionInfo }>('POST', `/api/session/${id(sessionID)}/fork`, before ? { before } : {})).data,

  switchModel: (sessionID: string, model: ModelRef) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/model`, { model }),

  switchAgent: (sessionID: string, agent: string) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/agent`, { agent }),

  permissions: async (sessionID: string) =>
    (await call<{ data: PermissionRequest[] }>('GET', `/api/session/${id(sessionID)}/permission`)).data,

  replyPermission: (sessionID: string, requestID: string, decision: PermissionDecision, message?: string) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/permission/${id(requestID)}/reply`, {
      decision,
      ...(message ? { message } : {}),
    }),

  forms: async (sessionID: string) =>
    (await call<{ data: FormInfo[] }>('GET', `/api/session/${id(sessionID)}/form`)).data,

  replyForm: (sessionID: string, formID: string, answer: Record<string, FormValue>) =>
    call<unknown>('POST', `/api/session/${id(sessionID)}/form/${id(formID)}/reply`, { answer }),

  cancelForm: (sessionID: string, formID: string) =>
    call<unknown>('DELETE', `/api/session/${id(sessionID)}/form/${id(formID)}`),

  models: async () => (await call<{ data: ModelInfo[] }>('GET', '/api/model')).data,

  defaultModel: async () => (await call<{ data: ModelInfo | null }>('GET', '/api/model/default')).data,

  agents: async () => (await call<{ data: AgentInfo[] }>('GET', '/api/agent')).data,

  /** The slash commands a folder has: the server's and its project's own. */
  commands: async (directory?: string) =>
    (await call<{ data: CommandInfo[] }>('GET', `/api/command${query({ 'location[directory]': directory })}`)).data,

  integrations: async () => (await call<{ data: IntegrationInfo[] }>('GET', '/api/integration')).data,

  integration: async (integrationID: string) =>
    (await call<{ data: IntegrationInfo }>('GET', `/api/integration/${id(integrationID)}`)).data,

  /** Connect with a credential the provider finds itself (Claude Code's own login). */
  connectExternal: (integrationID: string, methodID: string) =>
    call<unknown>('POST', `/api/integration/${id(integrationID)}/connect/external`, { methodID }),

  connectKey: (integrationID: string, key: string) =>
    call<unknown>('POST', `/api/integration/${id(integrationID)}/connect/key`, { key }),

  connectOAuth: async (integrationID: string, methodID: string) =>
    (
      await call<{ data: OAuthAttempt }>('POST', `/api/integration/${id(integrationID)}/connect/oauth`, {
        methodID,
      })
    ).data,

  oauthStatus: async (integrationID: string, attemptID: string) =>
    (
      await call<{ data: OAuthStatus }>(
        'GET',
        `/api/integration/${id(integrationID)}/connect/oauth/${id(attemptID)}`,
      )
    ).data,

  completeOAuth: (integrationID: string, attemptID: string, code: string) =>
    call<unknown>('POST', `/api/integration/${id(integrationID)}/connect/oauth/${id(attemptID)}/complete`, {
      code,
    }),

  cancelOAuth: (integrationID: string, attemptID: string) =>
    call<unknown>('DELETE', `/api/integration/${id(integrationID)}/connect/oauth/${id(attemptID)}`),

  removeCredential: (credentialID: string) => call<unknown>('DELETE', `/api/credential/${id(credentialID)}`),
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function modelKey(model: Pick<ModelRef, 'providerID' | 'id'>): string {
  return `${model.providerID}/${model.id}`;
}

/** What the server calls a model left to think as hard as it does by default. */
export const DEFAULT_VARIANT = 'default';

/** `variant` if `model` offers it, else undefined (its default). */
export function supportedVariant(model: Pick<ModelInfo, 'variants'> | null | undefined, variant: string | undefined): string | undefined {
  return variant && variant !== DEFAULT_VARIANT && model?.variants?.some((v) => v.id === variant) ? variant : undefined;
}

/** Just the reference to a model (with how hard it thinks), as the server takes it. */
export function modelRef(model: Pick<ModelRef, 'providerID' | 'id'>, variant?: string): ModelRef {
  return { id: model.id, providerID: model.providerID, ...(variant ? { variant } : {}) };
}

const VARIANT_NAMES: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
};

/** A thinking level's name for people. */
export function variantName(variant: string | undefined): string {
  if (!variant || variant === DEFAULT_VARIANT) return 'Default';
  return VARIANT_NAMES[variant] ?? variant.charAt(0).toUpperCase() + variant.slice(1);
}

/** The last folder in a path, for a session's subtitle. */
export function directoryName(directory: string, home: string | undefined): string {
  if (home && directory === home) return 'Home';
  return directory.replace(/\/+$/, '').split('/').pop() || directory;
}

/** A path with the home folder shortened to ~. */
export function tildify(directory: string, home: string | undefined): string {
  if (home && (directory === home || directory.startsWith(`${home}/`))) return `~${directory.slice(home.length)}`;
  return directory;
}

/**
 * The main checkout a git worktree belongs to, from the worktree's `.git`
 * file (`gitdir: /repo/.git/worktrees/name`), or null when it says
 * something else.
 */
export function worktreeMainCheckout(gitFile: string): string | null {
  const gitdir = /^gitdir:\s*(.+)$/m.exec(gitFile)?.[1].trim();
  const match = gitdir && /^(\/.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(gitdir);
  return match ? match[1] : null;
}

/** Where web projects usually keep a favicon, best first. */
export const PROJECT_ICON_PATHS = [
  'public/favicon.svg',
  'public/favicon.png',
  'public/favicon.ico',
  'public/favicon/favicon.ico',
  'public/icon.svg',
  'static/favicon.svg',
  'static/favicon.png',
  'static/favicon.ico',
  'src/app/favicon.ico',
  'app/favicon.ico',
  'favicon.svg',
  'favicon.ico',
];

/**
 * The local icons an `index.html` links (`<link rel="icon" href="/x.svg">`),
 * as paths relative to the project: each is looked up in `public/`, where
 * Vite serves it from, and then beside the page. Remote
 * icons are left out; the list never goes to the network.
 */
export function linkedIconPaths(html: string): string[] {
  const paths: string[] = [];
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = /\brel\s*=\s*["']?([^"'>]+)/i.exec(tag)?.[1].toLowerCase().split(/\s+/);
    if (!rel?.includes('icon')) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const url = (href?.[1] ?? href?.[2] ?? href?.[3] ?? '').trim().replace(/[?#].*$/, '');
    if (!url || /^[a-z][a-z\d+.-]*:|^\/\//i.test(url) || url.split('/').includes('..')) continue;
    const path = url.replace(/^\.?\/+/, '');
    if (path) paths.push(`public/${path}`, path);
  }
  return paths;
}

/**
 * The icon a `package.json` names in its top-level `"icon"` field (the
 * convention VS Code and Raycast extensions use), as a path relative to the
 * project, or null when there is none or it points outside the project.
 */
export function packageIconPath(json: string): string | null {
  let icon: unknown;
  try {
    icon = (JSON.parse(json) as { icon?: unknown } | null)?.icon;
  } catch {
    return null;
  }
  if (typeof icon !== 'string') return null;
  const url = icon.trim();
  if (!url || /^[a-z][a-z\d+.-]*:|^\/\//i.test(url) || url.split('/').includes('..')) return null;
  return url.replace(/^\.?\/+/, '') || null;
}

/**
 * A message that starts with a slash command, split into its name and the
 * rest (`/review  branch` is `review` and `branch`), or null when it doesn't
 * start with one. Whether the name is a command is the caller's to check:
 * `/home/din` is a path.
 */
export function parseSlashCommand(text: string): { name: string; args: string } | null {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1], args: (match[2] ?? '').trim() } : null;
}

type ToolPart = Extract<AssistantContent, { type: 'tool' }>;

const SHELL_TOOL = /^(bash|shell|exec|command)/i;
const SUBAGENT_TOOL = /^(task|subagent|agent)/i;

/**
 * What a tool call left running once it returned: the command it moved to the
 * background, or the subagent it started there (or the subagent it waited
 * for, which can go on working). Its id is the command's or the subagent
 * session's, as `useAssistantWork` names tasks.
 */
export function toolTaskID(part: ToolPart): string | undefined {
  if (part.state.status === 'streaming') return undefined;
  const metadata = part.state.metadata;
  const shellID = metadata?.shellID;
  if (typeof shellID === 'string') return shellID;
  const sessionID = metadata?.sessionID;
  if (SUBAGENT_TOOL.test(part.name) && typeof sessionID === 'string') return sessionID;
  return undefined;
}

/**
 * Of a session's tasks, the ones it isn't waiting on: a tool call still
 * running has its command or subagent in the foreground. A running call
 * names its command by its text and its subagent by its session or its
 * description, the subagent's title.
 */
export function backgroundOnly<T extends { kind: 'shell' | 'subagent'; id: string; title: string }>(
  tasks: T[],
  messages: SessionMessage[] | undefined,
): T[] {
  if (tasks.length === 0) return tasks;
  const commands = new Set<string>();
  const subagents = new Set<string>();
  for (const message of messages ?? []) {
    if (message.type !== 'assistant') continue;
    for (const part of message.content) {
      if (part.type !== 'tool' || part.state.status !== 'running') continue;
      const { input, metadata } = part.state;
      if (SHELL_TOOL.test(part.name) && typeof input.command === 'string') commands.add(input.command.trim());
      if (SUBAGENT_TOOL.test(part.name)) {
        if (typeof metadata?.sessionID === 'string') subagents.add(metadata.sessionID);
        if (typeof input.description === 'string') subagents.add(input.description.trim());
      }
    }
  }
  return tasks.filter((task) =>
    task.kind === 'shell' ? !commands.has(task.title.trim()) : !subagents.has(task.id) && !subagents.has(task.title.trim()),
  );
}

/** What a session is called before the server has titled it. */
export function sessionTitle(session: Pick<SessionInfo, 'title'>): string {
  return session.title?.trim() || 'New conversation';
}

export function formatCost(cost: number): string {
  if (cost <= 0) return '';
  return cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`;
}

/**
 * How much of its model's context window the conversation fills, as a
 * fraction, from the latest reply's token counts: everything the model read
 * and wrote on its last step. Null before the first reply, after a
 * compaction until the next one, or when the model's window isn't known.
 */
export function contextUsage(messages: SessionMessage[], models: ModelInfo[]): number | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.type === 'compaction' && message.status === 'completed') return null;
    if (message.type !== 'assistant' || !message.tokens) continue;
    const { input, output, reasoning, cache } = message.tokens;
    const used = input + output + reasoning + cache.read + cache.write;
    if (used <= 0) continue;
    const window = models.find((m) => modelKey(m) === modelKey(message.model))?.limit.context;
    return window ? used / window : null;
  }
  return null;
}

export function formatContextUsage(fraction: number): string {
  const percent = fraction * 100;
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`;
}

/** Compact relative time: "now", "5m", "3h", "2d", or a date. */
export function relativeTime(ms: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** A permission request in words, for a prompt or a notification. */
export function describePermission(request: PermissionRequest): { title: string; detail: string } {
  const what = request.resources.join(', ');
  const titles: Record<string, string> = {
    edit: 'Edit files',
    write: 'Write files',
    read: 'Read files',
    bash: 'Run a command',
    shell: 'Run a command',
    external_directory: 'Work outside its folder',
    webfetch: 'Fetch a web page',
    websearch: 'Search the web',
    task: 'Start a helper agent',
    doom_loop: 'Keep repeating itself',
  };
  const title = titles[request.action] ?? request.action.replace(/[_-]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return { title, detail: request.message?.trim() || what };
}

/** Whether a form field shows, given the answers so far. */
export function fieldVisible(field: FormField, answers: Record<string, FormValue | undefined>): boolean {
  if (field.hidden) return false;
  return (field.when ?? []).every((rule) => {
    const value = answers[rule.key];
    const equal = Array.isArray(value) ? value.includes(String(rule.value)) : value === rule.value;
    return rule.op === 'eq' ? equal : !equal;
  });
}

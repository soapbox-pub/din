import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import {
  AssistantError,
  assistantApi,
  getAssistantBridge,
  modelKey,
  modelRef,
  supportedVariant,
  DEFAULT_VARIANT,
  type AgentInfo,
  type ApprovalDecision,
  type AssistantEvent,
  type AssistantStatus,
  ASSISTANT_PAGE_MAX,
  type FormInfo,
  type MessagePage,
  type SessionMessage,
  type SessionPage,
  type FormValue,
  type ModelInfo,
  type ModelRef,
  type PermissionDecision,
  type PasswordRequest,
  type PermissionRequest,
  type PromptAttachment,
  type SessionInfo,
  type ShellInfo,
  linkedIconPaths,
  packageIconPath,
  PROJECT_ICON_PATHS,
  projectStats,
  type StatsSpan,
  sessionTitle,
  worktreeMainCheckout,
} from '@/lib/assistant';
import { decodedImageUrl, getFsBridge, isHiddenEntry, localFileUrl, type FsEntry } from '@/lib/fs';
import { agentColor } from '@/lib/agentColors';
import { useAppContext } from '@/hooks/useAppContext';
import { useIsDark } from '@/hooks/useIsDark';
import { useAssistantHost } from '@/shared/assistant/host';

const STATUS_KEY = ['assistant', 'status'] as const;
const MODEL_STORAGE_KEY = 'din.assistant.model';

export const assistantKeys = {
  all: ['assistant'] as const,
  sessions: ['assistant', 'sessions'] as const,
  sessionSearch: (search: string) => ['assistant', 'sessions', 'search', search] as const,
  projectSessions: (projectID: string) => ['assistant', 'sessions', 'project', projectID] as const,
  /** Apart from `sessions`, which every turn of an agent refetches. */
  recentProjects: ['assistant', 'recent-projects'] as const,
  active: ['assistant', 'active'] as const,
  session: (id: string) => ['assistant', 'session', id] as const,
  messages: (id: string) => ['assistant', 'messages', id] as const,
  earlierMessages: (id: string) => ['assistant', 'earlier-messages', id] as const,
  permissions: (id: string) => ['assistant', 'permissions', id] as const,
  forms: (id: string) => ['assistant', 'forms', id] as const,
  inbox: (id: string) => ['assistant', 'inbox', id] as const,
  shells: ['assistant', 'shells'] as const,
  shellsIn: (directory: string) => ['assistant', 'shells', directory] as const,
  lineage: (id: string) => ['assistant', 'lineage', id] as const,
  passwords: ['assistant', 'passwords'] as const,
  models: ['assistant', 'models'] as const,
  agents: ['assistant', 'agents'] as const,
  commands: (directory: string) => ['assistant', 'commands', directory] as const,
  integrations: ['assistant', 'integrations'] as const,
};

function requireBridge() {
  const bridge = getAssistantBridge();
  if (!bridge) throw new Error('Assistant bridge unavailable');
  return bridge;
}

const statusListeners = new Set<(status: AssistantStatus) => void>();
let unsubscribeStatus: (() => void) | null = null;

/** Hear the status as it changes. One bridge subscription feeds every listener. */
function subscribeAssistantStatus(listener: (status: AssistantStatus) => void): () => void {
  statusListeners.add(listener);
  unsubscribeStatus ??=
    getAssistantBridge()?.onStatus((status) => {
      for (const l of [...statusListeners]) l(status);
    }) ?? null;
  return () => {
    statusListeners.delete(listener);
    if (statusListeners.size === 0 && unsubscribeStatus) {
      unsubscribeStatus();
      unsubscribeStatus = null;
    }
  };
}

/** Whether OpenCode is installed, running, and connected. Pushed, never polled. */
export function useAssistantStatus() {
  const bridge = getAssistantBridge();
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!bridge) return;
    return subscribeAssistantStatus((status) => queryClient.setQueryData(STATUS_KEY, status));
  }, [bridge, queryClient]);

  return useQuery<AssistantStatus>({
    queryKey: STATUS_KEY,
    queryFn: () => requireBridge().status(),
    enabled: bridge !== undefined,
    staleTime: Infinity,
    retry: false,
  });
}

/** The server is up and the shell may talk to it. */
export function useAssistantReady(): boolean {
  const { data } = useAssistantStatus();
  return Boolean(data?.enabled && data.running);
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const eventListeners = new Set<(event: AssistantEvent) => void>();
let unsubscribeBridge: (() => void) | null = null;

/** Hear the server's events. One bridge subscription feeds every listener. */
export function subscribeAssistantEvents(listener: (event: AssistantEvent) => void): () => void {
  eventListeners.add(listener);
  if (!unsubscribeBridge) {
    unsubscribeBridge =
      getAssistantBridge()?.onEvent((event) => {
        for (const l of [...eventListeners]) l(event);
      }) ?? null;
  }
  return () => {
    eventListeners.delete(listener);
    if (eventListeners.size === 0 && unsubscribeBridge) {
      unsubscribeBridge();
      unsubscribeBridge = null;
    }
  };
}

/** How long a burst of events for one session is gathered before refetching. */
const REFRESH_DELAY_MS = 150;

const SESSION_LIST_EVENTS = /^session\.(created|deleted|updated|renamed|moved|archived|unarchived|execution\.|revert\.)/;

/** What changes a session without bringing it to the top of the list, where it'd be fetched again. */
const SESSION_PLACE_EVENTS = /^session\.(deleted|renamed|moved|archived|unarchived)/;

const SHELL_EVENTS = /^session\.(execution\.|tool\.(called|success|failed)|synthetic|background|shell\.|deleted)/;

/**
 * Keep the assistant's queries current from the server's events: a session's
 * messages refetch as it works (text arrives a sentence or so at a time, so
 * the transcript follows along), the session list as sessions start, end and
 * get titled, and the pending requests as the agent asks and is answered.
 * Mounted once, by AssistantHost.
 */
export function useAssistantEventSync() {
  const queryClient = useQueryClient();

  useEffect(() => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const later = (key: string, run: () => void) => {
      if (timers.has(key)) return;
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          run();
        }, REFRESH_DELAY_MS),
      );
    };
    const refresh = (queryKey: readonly unknown[]) =>
      later(JSON.stringify(queryKey), () => void queryClient.invalidateQueries({ queryKey }));

    const off = subscribeAssistantEvents((event) => {
      if (event.type === 'din.connected' || event.type === 'din.disconnected') {
        void queryClient.invalidateQueries({ queryKey: assistantKeys.all });
        return;
      }
      if (event.type === 'din.passwords') {
        void queryClient.invalidateQueries({ queryKey: assistantKeys.passwords });
        return;
      }
      const { sessionID } = event;
      if (event.type.startsWith('permission.') || event.type.startsWith('form.')) {
        if (sessionID) {
          refresh(assistantKeys.permissions(sessionID));
          refresh(assistantKeys.forms(sessionID));
        }
        return;
      }
      if (!event.type.startsWith('session.')) {
        if (/^(model|provider|integration|config)\./.test(event.type)) {
          refresh(assistantKeys.models);
          refresh(assistantKeys.integrations);
        }
        return;
      }
      if (sessionID) {
        refresh(assistantKeys.messages(sessionID));
        if (event.type.startsWith('session.inbox.')) refresh(assistantKeys.inbox(sessionID));
        // Undoing can take back messages from among the earlier ones, which are otherwise never refetched.
        if (event.type.startsWith('session.revert.')) queryClient.removeQueries({ queryKey: assistantKeys.earlierMessages(sessionID) });
      }
      // Commands start and stop with the tool calls that run them, and one
      // finishing in the background tells its session.
      if (SHELL_EVENTS.test(event.type)) refresh(assistantKeys.shells);
      if (SESSION_PLACE_EVENTS.test(event.type)) refresh(assistantKeys.recentProjects);
      if (SESSION_LIST_EVENTS.test(event.type)) {
        refresh(assistantKeys.sessions);
        refresh(assistantKeys.active);
        if (sessionID) {
          refresh(assistantKeys.session(sessionID));
          // A session that stops has nothing left to ask.
          if (event.type.startsWith('session.execution.')) {
            refresh(assistantKeys.permissions(sessionID));
            refresh(assistantKeys.forms(sessionID));
            refresh(assistantKeys.inbox(sessionID));
          }
        }
      }
    });
    return () => {
      off();
      for (const timer of timers.values()) clearTimeout(timer);
    };
  }, [queryClient]);
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/** Pages of sessions, as one list: a session updated between two pages' fetches is in both. */
function sessionsOf(data: InfiniteData<SessionPage>): SessionInfo[] {
  const seen = new Set<string>();
  return data.pages.flatMap((page) => page.sessions.filter((s) => !seen.has(s.id) && seen.add(s.id)));
}

/**
 * Top-level sessions, recently updated first, a page at a time:
 * `fetchNextPage` loads older ones. Refetching refetches each loaded page.
 */
function useSessionPages(queryKey: readonly unknown[], filter: { search?: string; project?: string }, enabled = true) {
  const ready = useAssistantReady();
  return useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => assistantApi.sessions({ ...filter, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next,
    select: sessionsOf,
    enabled: ready && enabled,
    staleTime: 30_000,
  });
}

/** Top-level sessions, recently updated first; `fetchNextPage` loads older ones. */
export function useAssistantSessions() {
  return useSessionPages(assistantKeys.sessions, {});
}

/** How many of its latest conversations each project shows in a list of projects. */
export const PROJECT_LIMIT = 5;

/** How many of each are kept: a project's page shows one more than the list. */
const KEPT_PER_PROJECT = 6;

/** How many more projects each page of `useRecentProjects` finds. */
const PROJECTS_PER_PAGE = 12;

/** Whether a folder is a worktree OpenCode made, which come and go while their project stays. */
export function isOwnWorktree(directory: string): boolean {
  return directory.includes('/opencode/worktree/');
}

interface ProjectsCursor {
  sessions: string | null;
  /** The projects found so far. */
  projects: string[];
  /** How many sessions were kept of each folder, or of a project's worktrees together. */
  kept: Record<string, number>;
}

/**
 * Reads back through the sessions until it has found `PROJECTS_PER_PAGE`
 * more projects, keeping only the latest few of each.
 */
async function fetchRecentProjects(from: ProjectsCursor): Promise<{ sessions: SessionInfo[]; next: ProjectsCursor | null }> {
  const projects = new Set(from.projects);
  const kept = new Map(Object.entries(from.kept));
  const sessions: SessionInfo[] = [];
  const isThere = folderCheck();
  let cursor = from.sessions;
  do {
    const page = await assistantApi.sessions({ limit: ASSISTANT_PAGE_MAX, cursor: cursor ?? undefined });
    for (const session of page.sessions) {
      if (session.time.archived) continue;
      const { directory } = session.location;
      // Outside git OpenCode calls everything "global".
      const project = session.projectID && session.projectID !== 'global' ? session.projectID : directory;
      // Repositories made from one template share a project ID, so folders
      // count apart, except OpenCode's own worktrees, which are many.
      const place = isOwnWorktree(directory) ? project : directory;
      const count = kept.get(place) ?? 0;
      // A deleted project isn't listed, so it isn't one of those found. A
      // removed worktree's repository may well be there still.
      if (isOwnWorktree(directory) || (await isThere(directory))) projects.add(project);
      if (count >= KEPT_PER_PROJECT) continue;
      kept.set(place, count + 1);
      sessions.push(session);
    }
    cursor = page.next;
  } while (cursor && projects.size < from.projects.length + PROJECTS_PER_PAGE);
  return { sessions, next: cursor ? { sessions: cursor, projects: [...projects], kept: Object.fromEntries(kept) } : null };
}

/**
 * The latest top-level sessions, and each recent project's latest few
 * however many newer ones other projects have, so one busy project can't
 * crowd the rest out of a list. `fetchNextPage` finds older projects;
 * `hasOlder` says whether there are sessions beyond these.
 */
export function useRecentProjects() {
  const ready = useAssistantReady();
  const latest = useAssistantSessions();
  const projects = useInfiniteQuery({
    queryKey: assistantKeys.recentProjects,
    queryFn: ({ pageParam }) => fetchRecentProjects(pageParam),
    initialPageParam: { sessions: null, projects: [], kept: {} } as ProjectsCursor,
    getNextPageParam: (page) => page.next,
    enabled: ready,
    staleTime: 5 * 60_000,
  });
  const data = useMemo(() => {
    if (!latest.data) return undefined;
    const sessions = new Map(latest.data.map((s) => [s.id, s]));
    // The latest are refetched as they change, so theirs are the ones to keep.
    for (const s of projects.data?.pages.flatMap((page) => page.sessions) ?? []) if (!sessions.has(s.id)) sessions.set(s.id, s);
    return [...sessions.values()];
  }, [latest.data, projects.data]);
  return {
    data,
    isLoading: latest.isLoading,
    hasOlder: latest.hasNextPage,
    hasNextPage: projects.hasNextPage,
    isFetching: projects.isFetching,
    isFetchNextPageError: projects.isFetchNextPageError,
    fetchNextPage: projects.fetchNextPage,
  };
}

/** All of the top-level sessions whose titles have `search`, a page at a time. */
export function useSessionSearch(search: string) {
  return useSessionPages(assistantKeys.sessionSearch(search), { search }, search !== '');
}

/** One project's top-level sessions, a page at a time, once `enabled`. */
export function useProjectSessions(projectID: string, enabled: boolean) {
  return useSessionPages(assistantKeys.projectSessions(projectID), { project: projectID }, enabled);
}

/** A folder's project's statistics over `span` (see projectStats). */
export function useProjectStats(directory: string | undefined, span: StatsSpan) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: ['assistant', 'project-stats', directory ?? '', span],
    queryFn: () => projectStats(directory!, span),
    enabled: ready && directory !== undefined,
    staleTime: 60_000,
    // Another span's, while this one loads; never another project's.
    placeholderData: (previous, query) => (query?.queryKey[2] === (directory ?? '') ? previous : undefined),
  });
}

export function useAssistantSession(sessionID: string | null) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.session(sessionID ?? ''),
    queryFn: () => assistantApi.session(sessionID!),
    enabled: ready && sessionID !== null,
    staleTime: 30_000,
  });
}

/** Several sessions by id, `gone` for the ones the server no longer has. */
export function useSessionsByID(sessionIDs: string[]): { session?: SessionInfo; gone: boolean }[] {
  const ready = useAssistantReady();
  return useQueries({
    queries: sessionIDs.map((sessionID) => ({
      queryKey: assistantKeys.session(sessionID),
      queryFn: () => assistantApi.session(sessionID),
      enabled: ready,
      staleTime: 30_000,
    })),
    combine: (results) =>
      results.map((r) => ({
        session: r.data,
        gone: r.error instanceof AssistantError && r.error.status === 404,
      })),
  });
}

/** The ids of the sessions working right now. */
export function useActiveSessions() {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.active,
    queryFn: () => assistantApi.active(),
    enabled: ready,
    staleTime: 30_000,
  });
}

/** Something a session started that's still running: a command, or a subagent and whatever runs under it. */
export interface BackgroundTask {
  kind: 'shell' | 'subagent';
  /** The command's id, or the subagent's session. */
  id: string;
  /** The session that started it. */
  sessionID: string;
  /** The command line, or the subagent's title. */
  title: string;
  /** Where it runs. */
  directory: string;
  started: number;
}

export interface AssistantWork {
  /**
   * Sessions with something going on in them or under them: their own turn,
   * a subagent's, or a command still running, in the foreground or not.
   */
  busy: ReadonlySet<string>;
  /**
   * Those of them where an agent is at work: their own turn, or a subagent's
   * under them. The rest are busy only with commands left running.
   */
  agents: ReadonlySet<string>;
  /** The top-level conversations among them. */
  roots: ReadonlySet<string>;
  /** What each session started that's still running, by the session. */
  tasks: ReadonlyMap<string, BackgroundTask[]>;
}

const NO_TASKS: BackgroundTask[] = [];
const NO_IDS: string[] = [];

/** A session and its parents, up to the conversation it belongs to. */
async function fetchLineage(queryClient: QueryClient, sessionID: string): Promise<SessionInfo[]> {
  const chain: SessionInfo[] = [];
  let id: string | undefined = sessionID;
  while (id && chain.length < 16) {
    const next: string = id;
    const session = await queryClient.fetchQuery({
      queryKey: assistantKeys.session(next),
      queryFn: () => assistantApi.session(next),
      staleTime: 30_000,
    });
    chain.push(session);
    id = session.parentID;
  }
  return chain;
}

function useLineages(sessionIDs: string[]): SessionInfo[][] {
  const ready = useAssistantReady();
  const queryClient = useQueryClient();
  return useQueries({
    queries: sessionIDs.map((sessionID) => ({
      queryKey: assistantKeys.lineage(sessionID),
      queryFn: () => fetchLineage(queryClient, sessionID),
      enabled: ready,
      // A session's parents never change.
      staleTime: Infinity,
    })),
    combine: lineages,
  });
}

function lineages(results: { data?: SessionInfo[] }[]): SessionInfo[][] {
  return results.flatMap((result) => (result.data?.length ? [result.data] : []));
}

/** The commands running in these folders. Their sessions' events say when to look again. */
export function useRunningShells(directories: string[]): ShellInfo[] {
  const ready = useAssistantReady();
  return useQueries({
    queries: directories.map((directory) => ({
      queryKey: assistantKeys.shellsIn(directory),
      queryFn: () => assistantApi.shells(directory),
      enabled: ready,
      staleTime: 30_000,
      // In case one ends without its session hearing (it was deleted, the server restarted).
      refetchInterval: (query: { state: { data?: ShellInfo[] } }) => (query.state.data?.length ? 15_000 : false),
    })),
    combine: flatten<ShellInfo>,
  });
}

/** How many of the most recently updated conversations' folders are looked in for commands. */
const WORK_SESSION_LIMIT = 60;

/**
 * What's running, conversation by conversation: a conversation stays busy
 * while it works, and after, while a command or subagent it started in the
 * background still runs. Commands are found in the folders the listed
 * conversations work in, those working now do, and `directories`.
 */
export function useAssistantWork(directories: string[] = []): AssistantWork {
  const { data: active = NO_IDS } = useActiveSessions();
  const { data: sessions } = useAssistantSessions();
  const activeLineages = useLineages(active);
  const folders = [
    ...new Set([
      ...directories,
      // The recent ones', not every older one scrolled to.
      ...(sessions ?? [])
        .slice(0, WORK_SESSION_LIMIT)
        .filter((s) => !s.time.archived)
        .map((s) => s.location.directory),
      ...activeLineages.flatMap((chain) => chain.map((s) => s.location.directory)),
    ]),
  ].sort();
  const shells = useRunningShells(folders);
  const owners = [...new Set(shells.flatMap((shell) => (shell.metadata.sessionID ? [shell.metadata.sessionID] : [])))]
    .filter((id) => !active.includes(id))
    .sort();
  const ownerLineages = useLineages(owners);

  return useMemo(() => {
    const chains = new Map([...activeLineages, ...ownerLineages].map((chain) => [chain[0].id, chain]));
    const busy = new Set<string>();
    const agents = new Set<string>();
    const roots = new Set<string>();
    const tasks = new Map<string, BackgroundTask[]>();
    const markBusy = (sessionID: string, into: Set<string> = busy) => {
      const chain = chains.get(sessionID);
      for (const session of chain ?? []) into.add(session.id);
      into.add(sessionID);
      roots.add(chain?.at(-1)?.id ?? sessionID);
    };
    const add = (sessionID: string, task: BackgroundTask) => {
      const list = tasks.get(sessionID) ?? [];
      if (!list.some((t) => t.id === task.id)) list.push(task);
      tasks.set(sessionID, list);
    };

    for (const sessionID of active) {
      markBusy(sessionID);
      markBusy(sessionID, agents);
    }
    const seen = new Set<string>();
    for (const shell of shells) {
      const owner = shell.metadata.sessionID;
      if (!owner || seen.has(shell.id)) continue;
      seen.add(shell.id);
      markBusy(owner);
      add(owner, {
        kind: 'shell',
        id: shell.id,
        sessionID: owner,
        title: shell.command,
        directory: shell.directory,
        started: shell.time.started,
      });
    }
    // A subagent with something going on under it is its parent's task.
    for (const chain of chains.values()) {
      for (let i = 0; i < chain.length - 1; i++) {
        const child = chain[i];
        if (!busy.has(child.id)) continue;
        add(chain[i + 1].id, {
          kind: 'subagent',
          id: child.id,
          sessionID: chain[i + 1].id,
          title: sessionTitle(child),
          directory: child.location.directory,
          started: child.time.created,
        });
      }
    }
    for (const list of tasks.values()) list.sort((a, b) => a.started - b.started);
    return { busy, agents, roots, tasks };
  }, [active, shells, activeLineages, ownerLineages]);
}

/** What a session started that's still running, from `useAssistantWork`. */
export function tasksOf(work: AssistantWork, sessionID: string): BackgroundTask[] {
  return work.tasks.get(sessionID) ?? NO_TASKS;
}

/**
 * What a conversation is busy with: an agent at work (its own turn, or a
 * subagent's), only commands it left running in the background, or nothing.
 */
export type WorkKind = 'agent' | 'commands' | null;

export function workKind(work: Pick<AssistantWork, 'busy' | 'agents'>, sessionID: string): WorkKind {
  return work.agents.has(sessionID) ? 'agent' : work.busy.has(sessionID) ? 'commands' : null;
}

/** The commands running under a conversation, subagents' included, from `useAssistantWork`. */
export function commandsUnder(work: AssistantWork, sessionID: string): BackgroundTask[] {
  const out: BackgroundTask[] = [];
  const visit = (id: string, depth: number) => {
    for (const task of tasksOf(work, id)) {
      if (task.kind === 'shell') out.push(task);
      else if (depth < 16) visit(task.id, depth + 1);
    }
  };
  visit(sessionID, 0);
  return out;
}

/** A page of a session's earlier messages; the first also says where the latest ones started then. */
interface EarlierPage extends MessagePage {
  floor?: { id: string; created: number };
}

/**
 * A session's latest messages, and back to `floor` when earlier ones are
 * loaded: however many came in since, the two meet with nothing between.
 */
async function fetchLatestMessages(queryClient: QueryClient, sessionID: string): Promise<MessagePage> {
  const floor = queryClient.getQueryData<InfiniteData<EarlierPage>>(assistantKeys.earlierMessages(sessionID))?.pages[0]?.floor;
  let page = await assistantApi.messages(sessionID);
  const messages = page.messages;
  while (floor && page.older && messages.length > 0 && messages[0].time.created > floor.created) {
    page = await assistantApi.messages(sessionID, { cursor: page.older, limit: ASSISTANT_PAGE_MAX });
    messages.unshift(...page.messages);
  }
  return { messages, older: page.older };
}

/**
 * A session's messages, oldest first. The latest refetch as it works; earlier
 * ones load on request (`loadEarlier`), a page at a time or, with `all`, back
 * to the start, and since they don't change they're fetched once.
 */
export function useSessionMessages(sessionID: string | null) {
  const ready = useAssistantReady();
  const queryClient = useQueryClient();
  const latest = useQuery({
    queryKey: assistantKeys.messages(sessionID ?? ''),
    queryFn: () => fetchLatestMessages(queryClient, sessionID!),
    enabled: ready && sessionID !== null,
    staleTime: 30_000,
    placeholderData: (previous, previousQuery) =>
      // Keep the transcript up while it refetches, but never show another
      // session's.
      previousQuery?.queryKey[2] === sessionID ? previous : undefined,
  });
  const earlier = useInfiniteQuery({
    queryKey: assistantKeys.earlierMessages(sessionID ?? ''),
    queryFn: async ({ pageParam }): Promise<EarlierPage> => {
      if (pageParam) return assistantApi.messages(sessionID!, { cursor: pageParam, limit: ASSISTANT_PAGE_MAX });
      // The first page goes on from the latest messages as they are now.
      const now = queryClient.getQueryData<MessagePage>(assistantKeys.messages(sessionID!));
      const first = now?.messages[0];
      if (!now?.older || !first) return { messages: [], older: null };
      const page = await assistantApi.messages(sessionID!, { cursor: now.older, limit: ASSISTANT_PAGE_MAX });
      return { ...page, floor: { id: first.id, created: first.time.created } };
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.older,
    // Only loadEarlier fetches them.
    enabled: false,
    staleTime: Infinity,
  });

  const { refetch, fetchNextPage } = earlier;
  // One load at a time, since a second would cancel the first; asking for
  // all of them during one makes it go on to the start.
  const loading = useRef<{ sessionID: string; all: boolean; done: Promise<void> } | null>(null);
  const loadEarlier = useCallback(
    (all = false): Promise<void> => {
      if (!sessionID) return Promise.resolve();
      const current = loading.current;
      if (current?.sessionID === sessionID) {
        current.all ||= all;
        return current.done;
      }
      const load = { sessionID, all, done: Promise.resolve() };
      load.done = (async () => {
        try {
          let result = queryClient.getQueryData(assistantKeys.earlierMessages(sessionID))
            ? await fetchNextPage()
            : await refetch();
          while (load.all && !result.isError && result.data?.pages.at(-1)?.older) result = await fetchNextPage();
          if (result.isError) throw result.error;
        } finally {
          if (loading.current === load) loading.current = null;
        }
      })();
      loading.current = load;
      return load.done;
    },
    [queryClient, sessionID, fetchNextPage, refetch],
  );

  const data = useMemo(() => {
    if (!latest.data) return undefined;
    const pages = earlier.data?.pages ?? [];
    const seen = new Set(latest.data.messages.map((m) => m.id));
    const before: SessionMessage[] = [];
    for (const page of [...pages].reverse()) before.push(...page.messages.filter((m) => !seen.has(m.id) && seen.add(m.id)));
    const more = pages.length > 0 ? pages[pages.length - 1].older !== null : latest.data.older !== null;
    return { messages: before.length ? [...before, ...latest.data.messages] : latest.data.messages, more };
  }, [latest.data, earlier.data]);

  return { data, isLoading: latest.isLoading, loadEarlier, loadingEarlier: earlier.isFetching, earlierFailed: earlier.isError };
}

export function useSessionPermissions(sessionID: string | null) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.permissions(sessionID ?? ''),
    queryFn: () => assistantApi.permissions(sessionID!),
    enabled: ready && sessionID !== null,
    staleTime: 30_000,
  });
}

export function useSessionForms(sessionID: string | null) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.forms(sessionID ?? ''),
    queryFn: () => assistantApi.forms(sessionID!),
    enabled: ready && sessionID !== null,
    staleTime: 30_000,
  });
}

/** Messages sent while the agent works that it hasn't taken yet. */
export function useSessionInbox(sessionID: string | null) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.inbox(sessionID ?? ''),
    queryFn: () => assistantApi.inbox(sessionID!),
    enabled: ready && sessionID !== null,
    staleTime: 30_000,
  });
}

/** sudo's password and approval requests from the agent's commands, in every conversation. */
export function usePasswordRequests() {
  return useQuery({
    queryKey: assistantKeys.passwords,
    queryFn: () => requireBridge().passwords(),
    enabled: !!getAssistantBridge(),
    staleTime: Infinity,
  });
}

/** One conversation's password requests. */
export function useSessionPasswords(sessionID: string | null): PasswordRequest[] {
  const { data } = usePasswordRequests();
  return useMemo(() => (data ?? []).filter((p) => p.sessionID === sessionID), [data, sessionID]);
}

/**
 * Everything the agent is waiting on the user for, across the sessions
 * working now: permission requests, questions (forms) and sudo's passwords.
 */
export function usePendingRequests(): {
  permissions: PermissionRequest[];
  forms: FormInfo[];
  passwords: PasswordRequest[];
} {
  const ready = useAssistantReady();
  const { data: active = [] } = useActiveSessions();
  const permissions = useQueries({
    queries: active.map((id) => ({
      queryKey: assistantKeys.permissions(id),
      queryFn: () => assistantApi.permissions(id),
      enabled: ready,
      staleTime: 30_000,
    })),
    combine: flatten<PermissionRequest>,
  });
  const forms = useQueries({
    queries: active.map((id) => ({
      queryKey: assistantKeys.forms(id),
      queryFn: () => assistantApi.forms(id),
      enabled: ready,
      staleTime: 30_000,
    })),
    combine: flatten<FormInfo>,
  });
  const { data: passwords = NO_PASSWORDS } = usePasswordRequests();
  return useMemo(() => ({ permissions, forms, passwords }), [permissions, forms, passwords]);
}

const NO_PASSWORDS: PasswordRequest[] = [];

/** One list from many queries' (structurally shared, so stable while unchanged). */
function flatten<T>(results: { data?: T[] }[]): T[] {
  return results.flatMap((result) => result.data ?? []);
}

export function useAssistantModels() {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.models,
    queryFn: async () => {
      const [models, fallback, recent] = await Promise.all([
        assistantApi.models(),
        assistantApi.defaultModel().catch(() => null),
        requireBridge()
          .recentModels()
          .catch(() => []),
      ]);
      return { models: models.filter((m) => m.enabled && m.status !== 'deprecated'), fallback, recent };
    },
    enabled: ready,
    staleTime: 5 * 60_000,
  });
}

/** Every agent that isn't hidden, subagents too. */
function useVisibleAgents<T = AgentInfo[]>(select?: (agents: AgentInfo[]) => T) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.agents,
    queryFn: async () => {
      const agents = await assistantApi.agents();
      // A server that has just started answers with no agents for a moment
      // (it always has Build): failing lets the query try again and keeps
      // the agents it had, where taking the empty list would hide the
      // Agent menu until the window reopens.
      if (agents.length === 0) throw new Error('OpenCode hasn’t loaded its agents yet');
      return agents.filter((agent) => !agent.hidden);
    },
    select,
    enabled: ready,
    staleTime: 5 * 60_000,
  });
}

const primaryAgents = (agents: AgentInfo[]) => agents.filter((agent) => agent.mode !== 'subagent');

/** The agents a conversation can be switched to. */
export function useAssistantAgents() {
  return useVisibleAgents(primaryAgents);
}

/** An agent's color for Din's light or dark theme, as OpenCode's terminal shows it. */
export function useAgentColor(): (agent: string) => string | undefined {
  const { data: agents } = useVisibleAgents();
  const dark = useIsDark();
  return useCallback((agent: string) => (agents ? agentColor(agents, agent, dark) : undefined), [agents, dark]);
}

/** The slash commands the server offers in a folder (its project can add its own). */
export function useAssistantCommands(directory: string | undefined) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.commands(directory ?? ''),
    queryFn: () => assistantApi.commands(directory),
    enabled: ready && directory !== undefined,
    staleTime: 60_000,
  });
}

export function useAssistantIntegrations(enabled = true) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: assistantKeys.integrations,
    queryFn: () => assistantApi.integrations(),
    enabled: ready && enabled,
    staleTime: 60_000,
  });
}

/** The user's home folder, where conversations start unless Settings says otherwise. */
export function useHomeDirectory(): string | undefined {
  const fs = getFsBridge();
  const { data } = useQuery({
    queryKey: ['fs', 'homedir'],
    queryFn: () => fs!.homedir(),
    enabled: fs !== undefined,
    staleTime: Infinity,
  });
  return data;
}

/**
 * For each folder that is a git worktree, the main checkout it belongs to,
 * so a project's conversations can go under one name however many
 * worktrees they ran in. Folders that aren't worktrees are left out.
 */
export function useMainCheckouts(directories: string[]): Map<string, string> {
  const fs = getFsBridge();
  return useQueries({
    queries: directories.map((directory) => ({
      queryKey: ['fs', 'git-main-checkout', directory],
      queryFn: async () => {
        const file = await fs!.readFile(`${directory.replace(/\/+$/, '')}/.git`, 4096).catch(() => null);
        return file ? worktreeMainCheckout(new TextDecoder().decode(file.data)) : null;
      },
      enabled: fs !== undefined,
      staleTime: Infinity,
    })),
    combine: (results) =>
      new Map(directories.flatMap((directory, i) => (results[i].data ? [[directory, results[i].data] as const] : []))),
  });
}

/**
 * Of `directories`, those that are a repository's main checkout (their
 * `.git` is a folder). Repositories made from one template share its root
 * commit, so OpenCode gives them one project ID; this tells them apart.
 */
export function useGitCheckouts(directories: string[]): Set<string> {
  const fs = getFsBridge();
  return useQueries({
    queries: directories.map((directory) => ({
      queryKey: ['fs', 'git-checkout', directory],
      queryFn: async () => {
        const stat = await fs!.stat(`${directory.replace(/\/+$/, '')}/.git`).catch(() => null);
        return stat?.kind === 'directory';
      },
      enabled: fs !== undefined,
      staleTime: Infinity,
    })),
    combine: (results) => new Set(directories.filter((_, i) => results[i].data)),
  });
}

const parentFolder = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/**
 * A check of whether folders are still there, listing each parent once. It
 * goes from the root down, so it never lists a folder that's gone: a failed
 * call logs an error in the main process, and the many gone ones (removed
 * worktrees, another computer's home) would each log theirs. What can't be
 * told (no file access, a parent that can't be listed whole) counts as there.
 */
function folderCheck(): (path: string) => Promise<boolean> {
  const fs = getFsBridge();
  const listings = new Map<string, Promise<Set<string> | null>>();
  const list = (folder: string) => {
    let listing = listings.get(folder);
    if (!listing) {
      listing = isThere(folder).then((there) =>
        there
          ? fs!.readdir(folder).then(
              (l) => (l.truncated ? null : new Set(l.entries.flatMap((e) => (e.kind === 'directory' ? [e.name] : [])))),
              () => null,
            )
          : new Set<string>(),
      );
      listings.set(folder, listing);
    }
    return listing;
  };
  const isThere = async (path: string): Promise<boolean> => {
    const folder = path.replace(/(.)\/+$/, '$1');
    if (!fs || folder === '/' || !folder.startsWith('/')) return true;
    const names = await list(parentFolder(folder));
    return names === null || names.has(folder.slice(folder.lastIndexOf('/') + 1));
  };
  return isThere;
}

/** How long checks of folders share their listings: those of one render, or one return to the window. */
const SHARED_CHECK_MS = 1000;

let sharedCheck: { at: number; isThere: (path: string) => Promise<boolean> } | null = null;

function isFolderThere(path: string): Promise<boolean> {
  const now = Date.now();
  if (!sharedCheck || now - sharedCheck.at > SHARED_CHECK_MS) sharedCheck = { at: now, isThere: folderCheck() };
  return sharedCheck.isThere(path);
}

/** Of `folders`, those known to be there: not the deleted ones, nor any still being looked for. */
export function useExistingFolders(folders: string[]): Set<string> {
  return useQueries({
    queries: folders.map((folder) => ({
      queryKey: ['fs', 'folder-there', folder],
      queryFn: () => isFolderThere(folder),
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    })),
    combine: (results) => new Set(folders.filter((_, i) => results[i].data)),
  });
}

/** How many parent folders are watched: the main process watches only so many for everyone. */
const WATCHED_PARENTS = 8;

/** Looks again for `folders` (see `useExistingFolders`) as one is deleted, renamed or put back. */
export function useWatchFolders(folders: string[]): void {
  const queryClient = useQueryClient();
  const parents = [...new Set(folders.map(parentFolder))].slice(0, WATCHED_PARENTS).sort().join('\n');
  useEffect(() => {
    const fs = getFsBridge();
    if (!fs || !parents) return;
    const watched = new Set(parents.split('\n'));
    const ids: number[] = [];
    let stopped = false;
    for (const parent of watched) {
      void fs.watch(parent).then(
        (id) => {
          if (id === null) return;
          if (stopped) void fs.unwatch(id);
          else ids.push(id);
        },
        () => {},
      );
    }
    const off = fs.onChange((changed) => {
      if (!watched.has(changed)) return;
      sharedCheck = null;
      void queryClient.invalidateQueries({
        queryKey: ['fs', 'folder-there'],
        predicate: ({ queryKey }) => typeof queryKey[2] === 'string' && parentFolder(queryKey[2]) === changed,
      });
    });
    return () => {
      stopped = true;
      off();
      for (const id of ids) void fs.unwatch(id);
    };
  }, [parents, queryClient]);
}

/**
 * Every folder a conversation has worked in that's still there, most
 * recently used first, once `enabled`: it reads through all the sessions'
 * pages.
 */
export function useSessionFolders(enabled: boolean) {
  const ready = useAssistantReady();
  return useQuery({
    queryKey: ['assistant', 'session-folders'],
    queryFn: async () => {
      const seen = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await assistantApi.sessions({ limit: ASSISTANT_PAGE_MAX, cursor });
        for (const session of page.sessions) seen.add(session.location.directory.replace(/(.)\/+$/, '$1'));
        cursor = page.next ?? undefined;
      } while (cursor);
      const folders = [...seen];
      const isThere = folderCheck();
      const there = await Promise.all(folders.map(isThere));
      return folders.filter((_, i) => there[i]);
    },
    enabled: ready && enabled,
    staleTime: 60_000,
  });
}

/**
 * Every folder in ~/Projects (hidden ones aside), by name, once `enabled`:
 * the projects a conversation could work in, whether or not one has yet.
 * Empty when there's no ~/Projects.
 */
export function useProjectFolders(enabled: boolean) {
  const fs = getFsBridge();
  const home = useHomeDirectory();
  return useQuery({
    queryKey: ['fs', 'project-folders', home],
    queryFn: async () => {
      const root = `${home!.replace(/\/+$/, '')}/Projects`;
      const listing = await fs!.readdir(root).catch(() => null);
      if (!listing) return [];
      return listing.entries
        .filter((e) => e.kind === 'directory' && !isHiddenEntry(e))
        .map((e) => `${root}/${e.name}`)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
    },
    enabled: enabled && fs !== undefined && home !== undefined,
    staleTime: 60_000,
  });
}

/** A URL to load a local file from: an app's own (it has `fs`), or the desktop's. */
function fileUrl(path: string): string {
  return window.din ? window.din.files.pathUrl(path) : localFileUrl(path);
}

/**
 * For each project folder with a favicon, a URL for it: the icon its
 * `package.json` names, else the one its `index.html` links, else the first
 * of the usual places that has one.
 * Folders without one are left out.
 *
 * It looks in folder listings rather than stat'ing each guess, since every
 * failed call logs an error in the main process.
 */
export function useProjectIcons(roots: string[]): Map<string, string> {
  const fs = getFsBridge();
  return useQueries({
    queries: roots.map((root) => ({
      queryKey: ['fs', 'project-icon', root],
      queryFn: async () => {
        const dir = root.replace(/\/+$/, '');
        const listings = new Map<string, Promise<FsEntry[]>>();
        const list = (path: string) => {
          let listing = listings.get(path);
          if (!listing) {
            listing = fs!.readdir(`${dir}${path && `/${path}`}`).then((l) => l.entries, () => []);
            listings.set(path, listing);
          }
          return listing;
        };
        // The entry at a path relative to the project, listing only folders known to exist.
        const entry = async (path: string): Promise<FsEntry | undefined> => {
          const parts = path.split('/');
          let parent = '';
          for (const [i, name] of parts.entries()) {
            const found = (await list(parent)).find((e) => e.name === name);
            if (!found || i === parts.length - 1) return found;
            if (found.kind !== 'directory') return undefined;
            parent = parent ? `${parent}/${name}` : name;
          }
        };

        const read = async (path: string) => (await entry(path))?.kind === 'file'
          ? await fs!.readFile(`${dir}/${path}`, 65536).then((f) => new TextDecoder().decode(f.data), () => null)
          : null;
        const pkg = await read('package.json');
        const named = pkg ? packageIconPath(pkg) : null;
        const page = await read('index.html');
        const linked = page ? linkedIconPaths(page) : [];
        for (const path of [...new Set([...(named ? [named] : []), ...linked, ...PROJECT_ICON_PATHS])]) {
          const found = await entry(path);
          // A cloned project's icon is a stranger's picture: decoded in main's sandbox.
          if (found?.kind === 'file' && found.size) return decodedImageUrl(fileUrl(`${dir}/${path}`), 256);
        }
        return null;
      },
      enabled: fs !== undefined,
      staleTime: Infinity,
    })),
    combine: (results) =>
      new Map(roots.flatMap((root, i) => (results[i].data ? [[root, results[i].data] as const] : []))),
  });
}

/**
 * For each folder a conversation worked in, its project's favicon: a
 * worktree's comes from its main checkout. Folders without one are left out.
 */
export function useDirectoryIcons(directories: string[]): Map<string, string> {
  const mains = useMainCheckouts(directories);
  const roots = directories.map((d) => mains.get(d) ?? d);
  const icons = useProjectIcons([...new Set(roots)]);
  return new Map(directories.flatMap((d, i) => {
    const icon = icons.get(roots[i]);
    return icon ? [[d, icon] as const] : [];
  }));
}

/** The folder new conversations work in. */
export function useAssistantDirectory(): string | undefined {
  const { directory } = useAssistantHost();
  const home = useHomeDirectory();
  return directory.trim() || home;
}

// ---------------------------------------------------------------------------
// The model new conversations use
// ---------------------------------------------------------------------------

/**
 * The chosen model is the desktop's: an app (the Assistant, CAD) reads and
 * sets it through din.assistant, so both see the same one.
 */
export function readStoredModel(): ModelRef | null {
  const din = typeof window === 'undefined' ? undefined : window.din;
  if (din) return din.assistant.settings.model;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(MODEL_STORAGE_KEY) ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { id, providerID, variant } = parsed as Record<string, unknown>;
    if (typeof id !== 'string' || typeof providerID !== 'string') return null;
    return typeof variant === 'string' && variant ? { id, providerID, variant } : { id, providerID };
  } catch {
    return null;
  }
}

const modelListeners = new Set<() => void>();

export function setStoredModel(model: ModelRef): void {
  const din = typeof window === 'undefined' ? undefined : window.din;
  const ref = modelRef(model, model.variant);
  if (din) {
    din.assistant.setSettings({ model: ref });
    return;
  }
  localStorage.setItem(MODEL_STORAGE_KEY, JSON.stringify(ref));
  for (const listener of modelListeners) listener();
}

export function subscribeStoredModel(listener: () => void): () => void {
  const din = typeof window === 'undefined' ? undefined : window.din;
  if (din) return din.assistant.onSettingsChange(listener);
  modelListeners.add(listener);
  return () => {
    modelListeners.delete(listener);
  };
}

/**
 * The model new conversations start with: the one last picked in Din, else
 * the one OpenCode's own interface used last, else the server's default.
 * Only models a connected provider offers count. `variant` is how hard it
 * thinks, as last picked for it (undefined for its default).
 */
export function usePreferredModel(): {
  model: ModelInfo | null;
  variant: string | undefined;
  setModel: (model: ModelRef) => void;
  setVariant: (variant: string | undefined) => void;
  models: ModelInfo[];
  isLoading: boolean;
} {
  const { data, isLoading } = useAssistantModels();
  const [stored, setStored] = useState(readStoredModel);

  useEffect(() => subscribeStoredModel(() => setStored(readStoredModel())), []);

  const models = useMemo(() => data?.models ?? [], [data]);
  const model = useMemo(() => {
    const byKey = new Map(models.map((m) => [modelKey(m), m]));
    const candidates: string[] = [
      ...(stored ? [modelKey(stored)] : []),
      ...(data?.recent ?? []).map((r) => `${r.providerID}/${r.modelID}`),
      ...(data?.fallback ? [modelKey(data.fallback)] : []),
    ];
    for (const key of candidates) {
      const found = byKey.get(key);
      if (found) return found;
    }
    return models[0] ?? null;
  }, [models, stored, data]);

  const variant = model && stored && modelKey(stored) === modelKey(model) ? supportedVariant(model, stored.variant) : undefined;

  // A model picked keeps the thinking level, where it has the same one.
  const setModel = useCallback(
    (next: ModelRef) => {
      const info = models.find((m) => modelKey(m) === modelKey(next));
      setStoredModel(modelRef(next, next.variant ?? supportedVariant(info, variant)));
    },
    [models, variant],
  );

  const setVariant = useCallback(
    (next: string | undefined) => {
      if (model) setStoredModel(modelRef(model, supportedVariant(model, next)));
    },
    [model],
  );

  return { model, variant, setModel, setVariant, models, isLoading };
}

// ---------------------------------------------------------------------------
// What the user is following
// ---------------------------------------------------------------------------

/**
 * Conversations Din started or wrote in this session. When one finishes Din
 * says so; the ones a Terminal's OpenCode runs have their own window to
 * watch.
 */
const dinSessions = new Set<string>();

export function isDinSession(sessionID: string): boolean {
  return dinSessions.has(sessionID);
}

/**
 * Din follows a conversation: started or written in here. In an app the
 * desktop is told, since it's the desktop that notifies.
 */
export function followDinSession(sessionID: string): void {
  dinSessions.add(sessionID);
  if (typeof window !== 'undefined') window.din?.assistant.follow(sessionID);
}

/** The conversation each window shows, by window id (the desktop's side). */
const viewedSessions = new Map<string, string>();
const viewedListeners = new Set<() => void>();

/** Whether a window shows this conversation now. */
export function isViewedIn(windowId: string, sessionID: string): boolean {
  return viewedSessions.get(windowId) === sessionID;
}

/** The desktop hears what an app window shows (DinAppFrame). */
export function setViewedSession(windowId: string, sessionID: string | null): void {
  if ((viewedSessions.get(windowId) ?? null) === sessionID) return;
  if (sessionID) viewedSessions.set(windowId, sessionID);
  else viewedSessions.delete(windowId);
  for (const listener of viewedListeners) listener();
}

/** The conversation a window shows, re-rendering as it changes (the desktop's side). */
export function useViewedSession(windowId: string | null): string | null {
  return useSyncExternalStore(
    (listener) => {
      viewedListeners.add(listener);
      return () => viewedListeners.delete(listener);
    },
    () => (windowId ? (viewedSessions.get(windowId) ?? null) : null),
  );
}

/** Called by the window showing a conversation, as it shows and stops showing it. */
export function useMarkViewedSession(sessionID: string): void {
  useEffect(() => {
    window.din?.assistant.setViewing(sessionID);
    return () => window.din?.assistant.setViewing(null);
  }, [sessionID]);
}

const NO_SESSIONS: readonly string[] = [];

/**
 * For the window showing a conversation: call what this returns as the user
 * scrolls the conversation or moves the pointer over it. While the
 * conversation is unread and its latest message is on screen in `scroller`
 * (the last item of its list), the desktop hears it's been seen, and its
 * "finished" notification goes.
 */
export function useMarkSeenSession(sessionID: string, scroller: RefObject<HTMLElement | null>): () => void {
  const unread = useUnreadSessions().has(sessionID);
  // Told once per unread spell, not on every pointer move.
  const told = useRef(false);
  useEffect(() => {
    told.current = false;
  }, [unread, sessionID]);
  return useCallback(() => {
    if (!unread || told.current) return;
    const el = scroller.current;
    const last = el?.querySelector('ol[aria-label="Conversation"] > li:last-child');
    if (!el || !last) return;
    const view = el.getBoundingClientRect();
    const box = last.getBoundingClientRect();
    if (box.bottom <= view.top || box.top >= view.bottom) return;
    told.current = true;
    window.din?.assistant.seen(sessionID);
  }, [unread, sessionID, scroller]);
}

/** The conversations with unread notifications (an app's side: din.assistant). */
export function useUnreadSessions(): ReadonlySet<string> {
  const unread = useSyncExternalStore(
    (listener) => window.din?.assistant.onUnreadChange(listener) ?? (() => {}),
    () => window.din?.assistant.unread ?? NO_SESSIONS,
  );
  return useMemo(() => new Set(unread), [unread]);
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

function invalidateSession(queryClient: QueryClient, sessionID: string) {
  void queryClient.invalidateQueries({ queryKey: assistantKeys.messages(sessionID) });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.inbox(sessionID) });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.session(sessionID) });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.sessions });
  void queryClient.invalidateQueries({ queryKey: assistantKeys.active });
}

export interface StartConversation {
  text: string;
  files?: PromptAttachment[];
  model?: ModelRef | null;
  agent?: string;
  directory?: string;
  /** Begin with this slash command, `text` being what follows it. */
  command?: string;
  /**
   * What the agent should know that the user didn't type (where an app's
   * intent came from), given ahead of the first message and shown in the
   * conversation as `description`.
   */
  context?: { text: string; description: string };
}

/**
 * The model a conversation starts with: `model` thinking as hard as asked,
 * or for the preferred model with no level given, at the one last picked
 * for it.
 */
function startingModel(model: ModelRef): ModelRef {
  if (model.variant) return modelRef(model, model.variant === DEFAULT_VARIANT ? undefined : model.variant);
  const stored = readStoredModel();
  const variant = stored && modelKey(stored) === modelKey(model) && stored.variant !== DEFAULT_VARIANT ? stored.variant : undefined;
  return modelRef(model, variant);
}

/** Start a conversation with its first message; resolves with the new session. */
export function useStartConversation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ text, files, model, agent, directory, command, context }: StartConversation) => {
      const session = await assistantApi.create({ directory, model: model ? startingModel(model) : undefined, agent });
      followDinSession(session.id);
      if (context) await assistantApi.synthetic(session.id, context.text, context.description);
      if (command) await assistantApi.command(session.id, command, text, files);
      else await assistantApi.prompt(session.id, text, files);
      return session;
    },
    onSuccess: (session) => invalidateSession(queryClient, session.id),
  });
}

/** Send a message, or with `command`, run that slash command with `text` after it. */
export function useSendPrompt(sessionID: string | null) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ text, files, command }: { text: string; files?: PromptAttachment[]; command?: string }) => {
      followDinSession(sessionID!);
      return command
        ? assistantApi.command(sessionID!, command, text, files)
        : assistantApi.prompt(sessionID!, text, files);
    },
    onSuccess: () => sessionID && invalidateSession(queryClient, sessionID),
  });
}

export function useCompactSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionID: string) => assistantApi.compact(sessionID),
    onSuccess: (_data, sessionID) => invalidateSession(queryClient, sessionID),
  });
}

export function useInterruptSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionID: string) => assistantApi.interrupt(sessionID),
    onSuccess: (_data, sessionID) => invalidateSession(queryClient, sessionID),
  });
}

/** Undo back to before the user's message `messageID`, stopping the agent first if it's working. */
export function useUndoMessage() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ sessionID, messageID, running }: { sessionID: string; messageID: string; running: boolean }) => {
      if (running) {
        await assistantApi.interrupt(sessionID);
        await assistantApi.wait(sessionID);
      }
      return assistantApi.undo(sessionID, messageID);
    },
    onSuccess: (_data, { sessionID }) => invalidateSession(queryClient, sessionID),
  });
}

export function useRedoMessages() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionID: string) => assistantApi.redo(sessionID),
    onSuccess: (_data, sessionID) => invalidateSession(queryClient, sessionID),
  });
}

export function useBackgroundSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionID: string) => assistantApi.background(sessionID),
    onSuccess: (_data, sessionID) => invalidateSession(queryClient, sessionID),
  });
}

/** Stop a command the agent left running. */
export function useKillShell() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ directory, shellID }: { directory: string; shellID: string }) =>
      assistantApi.killShell(directory, shellID),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: assistantKeys.shells }),
  });
}

export function useCancelQueued() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, id }: { sessionID: string; id: string }) => assistantApi.cancelQueued(sessionID, id),
    onSuccess: (_data, { sessionID }) => void queryClient.invalidateQueries({ queryKey: assistantKeys.inbox(sessionID) }),
  });
}

export function useRenameSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, title }: { sessionID: string; title: string }) => assistantApi.rename(sessionID, title),
    onSuccess: (_data, { sessionID }) => invalidateSession(queryClient, sessionID),
  });
}

export function useMoveSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, directory }: { sessionID: string; directory: string }) =>
      assistantApi.move(sessionID, directory),
    onSuccess: (_data, { sessionID }) => invalidateSession(queryClient, sessionID),
  });
}

export function useDeleteSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (sessionID: string) => assistantApi.remove(sessionID),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: assistantKeys.sessions });
      void queryClient.invalidateQueries({ queryKey: assistantKeys.active });
    },
  });
}

/** Fork a conversation, whole or from before the message `before`; resolves with the new one. */
export function useForkSession() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, before }: { sessionID: string; before?: string }) => assistantApi.fork(sessionID, before),
    onSuccess: (session) => {
      followDinSession(session.id);
      void queryClient.invalidateQueries({ queryKey: assistantKeys.sessions });
    },
  });
}

export function useSwitchModel() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, model }: { sessionID: string; model: ModelRef }) =>
      assistantApi.switchModel(sessionID, model),
    onSuccess: (_data, { sessionID }) => invalidateSession(queryClient, sessionID),
  });
}

export function useSwitchAgent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionID, agent }: { sessionID: string; agent: string }) =>
      assistantApi.switchAgent(sessionID, agent),
    onSuccess: (_data, { sessionID }) => invalidateSession(queryClient, sessionID),
  });
}

export function useReplyPermission() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      request,
      decision,
      message,
    }: {
      request: PermissionRequest;
      decision: PermissionDecision;
      message?: string;
    }) => assistantApi.replyPermission(request.sessionID, request.id, decision, message),
    onSuccess: (_data, { request }) => {
      void queryClient.invalidateQueries({ queryKey: assistantKeys.permissions(request.sessionID) });
      void queryClient.invalidateQueries({ queryKey: assistantKeys.messages(request.sessionID) });
    },
  });
}

/** Answer a password request: `ok` is false when the password isn't right. */
export function useAnswerPassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      request,
      password,
      remember,
    }: {
      request: PasswordRequest;
      password: string | null;
      remember?: boolean;
    }) => requireBridge().answerPassword(request.requestId, password, remember),
    onSuccess: ({ ok }) => {
      if (ok) void queryClient.invalidateQueries({ queryKey: assistantKeys.passwords });
    },
  });
}

/** Answer an approval request. */
export function useApprovePassword() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ request, decision }: { request: PasswordRequest; decision: ApprovalDecision }) =>
      requireBridge().approve(request.requestId, decision),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: assistantKeys.passwords }),
  });
}

export function useReplyForm() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ form, answer }: { form: FormInfo; answer: Record<string, FormValue> | null }) =>
      answer ? assistantApi.replyForm(form.sessionID, form.id, answer) : assistantApi.cancelForm(form.sessionID, form.id),
    onSuccess: (_data, { form }) => {
      void queryClient.invalidateQueries({ queryKey: assistantKeys.forms(form.sessionID) });
      void queryClient.invalidateQueries({ queryKey: assistantKeys.messages(form.sessionID) });
    },
  });
}

/** Turn the assistant on or off: the server starts, or Din stops following it. */
export function useSetAssistantEnabled() {
  const { updateConfig } = useAppContext();
  return useCallback(
    (enabled: boolean) => updateConfig((current) => ({ ...current, assistantEnabled: enabled })),
    [updateConfig],
  );
}

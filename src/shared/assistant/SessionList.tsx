import { useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode, type Ref } from 'react';
import {
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  GitBranch,
  LayoutDashboard,
  GitFork,
  Loader2,
  Pencil,
  Plus,
  SquarePen,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { ConversationTitleInput, DeleteConversationDialog } from '@/shared/assistant/ConversationActions';
import { LoadMore } from '@/shared/assistant/LoadMore';
import { OpenCodeUpdate } from '@/shared/assistant/OpenCodeUpdate';
import { ProjectIcon } from '@/shared/assistant/ProjectIcon';
import { useAssistantHost } from '@/shared/assistant/host';
import {
  useAssistantWork,
  useExistingFolders,
  useGitCheckouts,
  useHomeDirectory,
  useMainCheckouts,
  useMoveSession,
  usePendingRequests,
  useProjectIcons,
  useProjectSessions,
  useRecentProjects,
  useSessionSearch,
  useWatchFolders,
  isOwnWorktree,
  workKind,
  commandsUnder,
  PROJECT_LIMIT,
  type WorkKind,
} from '@/hooks/useAssistant';
import { WorkIndicator } from '@/shared/assistant/WorkIndicator';
import { useDebouncedValue } from '@/hooks/useDebouncedValue';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { cleanAssistantError, directoryName, relativeTime, sessionTitle, tildify, type SessionInfo } from '@/lib/assistant';
import { cn } from '@/lib/utils';
import { SearchField, SidebarTitle, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { focusRing, roomyMenu, searchRow, sidebarHeadingClass, sidebarRowClass, sidebarWidthClass, toolIcon } from '@/shared/appChromeStyles';
import { bundledIconProps } from '@/shared/iconSizes';


/** `older` put in among `sessions` by age, each keeping its own order (the list's may be held). */
function byAge(sessions: SessionInfo[], older: SessionInfo[]): SessionInfo[] {
  const merged: SessionInfo[] = [];
  let next = 0;
  for (const session of sessions) {
    while (next < older.length && older[next].time.updated > session.time.updated) merged.push(older[next++]);
    merged.push(session);
  }
  return [...merged, ...older.slice(next)];
}

/** What a conversation dragged out of the list carries: its ID. */
const SESSION_DRAG_TYPE = 'application/x-din-assistant-session';

interface Project {
  key: string;
  /** The main checkout, or the folder itself outside git. */
  root: string;
  /**
   * The folders it's in, for telling whether it was deleted; none when all
   * that's known of it is a worktree, which goes while its project stays.
   */
  folders: string[];
  label: string;
  sessions: SessionInfo[];
}

/** What's known of the folders conversations ran in, to tell their projects apart. */
interface Checkouts {
  /** A worktree's main checkout. */
  mains: Map<string, string>;
  /** The folders that are a repository's main checkout. */
  checkouts: Set<string>;
}

/** The main checkouts each OpenCode project ID was seen in. */
function checkoutsByProject(sessions: SessionInfo[], { mains, checkouts }: Checkouts): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const session of sessions) {
    const directory = session.location.directory;
    const root = mains.get(directory) ?? (checkouts.has(directory) ? directory : undefined);
    if (!session.projectID || !root) continue;
    found.set(session.projectID, (found.get(session.projectID) ?? new Set()).add(root));
  }
  return found;
}

/**
 * Which project a conversation goes under. Every worktree of a repository
 * counts as the repository: its `.git` file leads back to the main checkout,
 * whose folder is the project. OpenCode's project ID (the root commit) only
 * stands in for a folder that's gone, such as a removed worktree, when it
 * leads to one checkout: repositories made from one template share it.
 */
function projectKey(session: SessionInfo, { mains, checkouts }: Checkouts, byProject: Map<string, Set<string>>): string {
  const directory = session.location.directory;
  const root = mains.get(directory);
  if (root) return root;
  if (checkouts.has(directory)) return directory;
  // Outside git OpenCode calls everything "global".
  const id = session.projectID === 'global' ? undefined : session.projectID;
  const known = id ? byProject.get(id) : undefined;
  if (known?.size === 1) return [...known][0];
  if (id && !known) return id;
  return directory;
}

/**
 * Conversations by project, the project used most recently first (see
 * `projectKey`).
 */
function groupByProject(sessions: SessionInfo[], folders: Checkouts, home: string | undefined): Project[] {
  const byProject = checkoutsByProject(sessions, folders);
  const byKey = new Map<string, { roots: Set<string>; sessions: SessionInfo[] }>();
  for (const session of sessions) {
    const root = folders.mains.get(session.location.directory) ?? session.location.directory;
    const key = projectKey(session, folders, byProject);
    const group = byKey.get(key) ?? { roots: new Set<string>(), sessions: [] };
    group.roots.add(root);
    group.sessions.push(session);
    byKey.set(key, group);
  }

  const projects = [...byKey].map(([key, { roots, sessions }]) => {
    // A key that's a folder is the checkout; a bare project ID has only the folders it was seen in.
    const root = key.startsWith('/') ? key : [...roots].reduce((a, b) => (b.length < a.length ? b : a));
    return {
      key,
      root,
      folders: (key.startsWith('/') ? [key] : [...roots]).filter((folder) => !isOwnWorktree(folder)),
      label: directoryName(root, home),
      sessions: sessions.sort((a, b) => b.time.updated - a.time.updated),
    };
  });

  // Two projects called "app" are told apart by their paths.
  const counts = new Map<string, number>();
  for (const p of projects) counts.set(p.label, (counts.get(p.label) ?? 0) + 1);
  for (const p of projects) if ((counts.get(p.label) ?? 0) > 1) p.label = tildify(p.root, home);

  return projects.sort((a, b) => b.sessions[0].time.updated - a.sessions[0].time.updated);
}

/** The list's order when the pointer came in, kept until it leaves. */
interface HeldOrder {
  projects: string[];
  sessions: string[];
  needsYou: string[];
}

/** `items` in `order`, the ones it doesn't know after the rest. */
function inOrder<T>(items: T[], order: string[], id: (item: T) => string): T[] {
  const rank = new Map(order.map((key, i) => [key, i]));
  const at = (item: T) => rank.get(id(item)) ?? order.length;
  return [...items].sort((a, b) => at(a) - at(b));
}

/**
 * The conversation list: one line per conversation, under the project it
 * belongs to, with the ones waiting on the user pulled out on top so a
 * collapsed project can't hide them. Searching keeps the projects, each
 * with the conversations that match, and those whose names match with none
 * at all, so a conversation can be started in one found. A project whose
 * folder was deleted isn't listed, though searching still finds its
 * conversations. Middle-clicking
 * a conversation opens it in a new tab; right-clicking one does that too, or
 * forks, moves, renames or deletes it; right-clicking a project starts a
 * conversation there, or opens its folder in Files or the Terminal.
 * Dragging a conversation onto another project moves it to that project's folder.
 */
export function SessionList({
  selected,
  onSelect,
  onOpenInNewTab,
  onNew,
  onOpenProject,
  selectedProject,
  onFork,
  onDeleted,
  searchRef,
  unread,
  menu,
  className,
  style,
}: {
  selected: string | null;
  /** More in the list's title bar, before New conversation: the app's menu. */
  menu?: ReactNode;
  /** Conversations with unread notifications. */
  unread?: ReadonlySet<string>;
  onSelect: (id: string) => void;
  onOpenInNewTab: (id: string) => void;
  /** Start a new conversation, in `directory` when given. */
  onNew: (directory?: string) => void;
  /**
   * Show a project's page (its heading's click; `behind`, a middle-click, in
   * a tab of its own). Without it, a heading's click collapses it.
   */
  onOpenProject?: (root: string, behind?: boolean) => void;
  /** The project whose page is showing. */
  selectedProject?: string | null;
  /** Continue a conversation in a new one with its history. */
  onFork: (id: string) => void;
  /** A conversation was deleted from the list. */
  onDeleted: (id: string) => void;
  /** The search field, for Ctrl+K. */
  searchRef?: Ref<HTMLInputElement>;
  className?: string;
  style?: CSSProperties;
}) {
  const recent = useRecentProjects();
  const { data: sessions, isLoading } = recent;
  const scrollRef = useRef<HTMLDivElement>(null);
  // Working, or still running a command or subagent it started.
  const work = useAssistantWork();
  const { busy } = work;
  const pending = usePendingRequests();
  const home = useHomeDirectory();
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useLocalStorage<string[]>('din.assistant.collapsedProjects', []);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<SessionInfo | null>(null);
  // Rename puts focus in the title field; the closing menu mustn't take it back.
  const keepFocus = useRef(false);
  const move = useMoveSession();
  const { notify, openPath, openApp } = useAssistantHost();
  const [dragging, setDragging] = useState<string | null>(null);
  const draggingRef = useRef(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const listed = useMemo(() => (sessions ?? []).filter((s) => !s.time.archived), [sessions]);
  const needle = filter.trim().toLowerCase();
  // The server searches every conversation's title; the ones loaded here
  // can match by their worktree's name too.
  const search = useSessionSearch(useDebouncedValue(needle, 250));
  const found = useMemo(() => (search.data ?? []).filter((s) => !s.time.archived), [search.data]);
  // Everything the list knows of: what it's loaded, and what the search found beyond it.
  const known = useMemo(
    () => (needle ? [...new Map([...listed, ...found].map((s) => [s.id, s])).values()] : listed),
    [needle, listed, found],
  );
  const directories = useMemo(() => [...new Set(known.map((s) => s.location.directory))], [known]);
  const mains = useMainCheckouts(directories);
  const checkouts = useGitCheckouts(directories);
  const folders: Checkouts = { mains, checkouts };
  const waitingNow = useMemo(
    () => new Set([...pending.permissions, ...pending.forms, ...pending.passwords].map((request) => request.sessionID)),
    [pending],
  );

  // Running agents re-sort the list several times a second. Under the
  // pointer that moves rows between press and release, and the click is
  // lost or lands on another project, so the order holds while it's there.
  const [held, setHeld] = useState<HeldOrder | null>(null);
  const everyProject = groupByProject(listed, folders, home);
  // Searching, the projects are those of everything known.
  const searchGrouped = needle ? groupByProject(known, folders, home) : [];
  const projectFolders = [...new Set([...everyProject, ...searchGrouped].flatMap((p) => p.folders))];
  const existing = useExistingFolders(projectFolders);
  useWatchFolders(projectFolders.filter((folder) => existing.has(folder)));
  const isThere = (p: Project) => p.folders.length === 0 || p.folders.some((folder) => existing.has(folder));
  // A deleted project is listed only while an agent still works in it.
  const grouped = everyProject.filter((p) => isThere(p) || p.sessions.some((s) => work.agents.has(s.id)));
  const waiting = held ? new Set(held.needsYou) : waitingNow;
  const projects = held
    ? inOrder(grouped, held.projects, (p) => p.key).map((p) => ({
        ...p,
        sessions: inOrder(p.sessions, held.sessions, (s) => s.id),
      }))
    : grouped;
  // They're in the same order, each with the conversations that match; one
  // whose name matches is listed even when none of its conversations do,
  // unless it was deleted.
  const searchProjects = (held ? inOrder(searchGrouped, held.projects, (p) => p.key) : searchGrouped)
    .map((p) => {
      const named = isThere(p) && (p.label.toLowerCase().includes(needle) || tildify(p.root, home).toLowerCase().includes(needle));
      const sessions = p.sessions.filter((s) => {
        if (sessionTitle(s).toLowerCase().includes(needle)) return true;
        // A worktree's own name, not the project's folder every conversation shares.
        const directory = s.location.directory;
        return directory !== p.root && directoryName(directory, home).toLowerCase().includes(needle);
      });
      return { project: p, named, sessions: held ? inOrder(sessions, held.sessions, (s) => s.id) : sessions };
    })
    .filter((m) => m.named || m.sessions.length > 0);
  const icons = useProjectIcons([...new Set([...projects, ...searchGrouped].map((p) => p.root))]);
  const projectOf = new Map(
    [...searchGrouped, ...everyProject].flatMap((p) => p.sessions.map((s) => [s.id, p] as const)),
  );
  const needsYou = held
    ? inOrder(
        listed.filter((s) => waiting.has(s.id)),
        held.needsYou,
        (s) => s.id,
      )
    : listed.filter((s) => waiting.has(s.id));
  const hold = () =>
    setHeld({
      projects: grouped.map((p) => p.key),
      sessions: grouped.flatMap((p) => p.sessions.map((s) => s.id)),
      needsYou: listed.filter((s) => waitingNow.has(s.id)).map((s) => s.id),
    });

  const moveTo = (session: SessionInfo, project: Project) => {
    if (projectOf.get(session.id)?.key === project.key) return;
    // Open the project it goes to, so it doesn't vanish into a collapsed one.
    setCollapsed((prev) => prev.filter((k) => k !== project.key));
    move.mutate(
      { sessionID: session.id, directory: project.root },
      {
        onError: (error) =>
          notify({ title: 'Couldn’t move the conversation', description: cleanAssistantError(error), destructive: true }),
      },
    );
  };
  const draggedSession = dragging ? known.find((s) => s.id === dragging) : undefined;
  const endDrag = () => {
    draggingRef.current = false;
    setDragging(null);
    setDropTarget(null);
  };

  const searching = needle !== '' && (search.isFetching || search.isPending);

  const row = (session: SessionInfo, tag?: string) => (
    <li key={session.id}>
      {renaming === session.id ? (
        <ConversationTitleInput session={session} onDone={() => setRenaming(null)} className="h-8" />
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <SessionRow
              session={session}
              tag={tag}
              worktree={mains.has(session.location.directory)}
              selected={session.id === selected}
              work={workKind(work, session.id)}
              commands={commandsUnder(work, session.id).length}
              waiting={waitingNow.has(session.id)}
              unread={unread?.has(session.id) ?? false}
              home={home}
              dragged={session.id === dragging}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
                e.dataTransfer.effectAllowed = 'move';
                // The drag cancels the pointer, which then "leaves" the list;
                // the order holds until the drop all the same.
                draggingRef.current = true;
                if (!held) hold();
                setDragging(session.id);
              }}
              onDragEnd={(e) => {
                endDrag();
                const nav = e.currentTarget.closest('nav')?.getBoundingClientRect();
                const inside =
                  nav && e.clientX >= nav.left && e.clientX <= nav.right && e.clientY >= nav.top && e.clientY <= nav.bottom;
                if (!inside) setHeld(null);
              }}
              onSelect={() => onSelect(session.id)}
              onAuxClick={(e) => {
                // Middle-click opens it in a new tab, like a link.
                if (e.button === 1) onOpenInNewTab(session.id);
              }}
              onMouseDown={(e) => {
                // No autoscroll.
                if (e.button === 1) e.preventDefault();
              }}
            />
          </ContextMenuTrigger>
          <ContextMenuContent
            className={cn('w-60', roomyMenu)}
            onCloseAutoFocus={(e) => {
              if (keepFocus.current) e.preventDefault();
              keepFocus.current = false;
            }}
          >
            <ContextMenuItem onSelect={() => onFork(session.id)}>
              <GitFork aria-hidden /> Fork
            </ContextMenuItem>
            {projects.some((p) => p.key !== projectOf.get(session.id)?.key) && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>
                  <FolderInput aria-hidden /> Move to Project
                </ContextMenuSubTrigger>
                <ContextMenuSubContent className="max-h-80 overflow-y-auto">
                  {projects
                    .filter((p) => p.key !== projectOf.get(session.id)?.key)
                    .map((p) => (
                      <ContextMenuItem key={p.key} title={tildify(p.root, home)} onSelect={() => moveTo(session, p)}>
                        <ProjectIcon src={icons.get(p.root)} fallback={<Folder aria-hidden />} />
                        <span className="truncate">{p.label}</span>
                      </ContextMenuItem>
                    ))}
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              onSelect={() => {
                keepFocus.current = true;
                setRenaming(session.id);
              }}
            >
              <Pencil aria-hidden /> Rename
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onSelect={() => setDeleting(session)}>
              <Trash2 aria-hidden /> Delete
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    </li>
  );

  const toggleCollapsed = (key: string) =>
    setCollapsed((prev) => (prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]));
  const toggleExpanded = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  /**
   * A project's heading and what goes under it, taking conversations dragged
   * onto it. Searching, the heading doesn't collapse: it's there to start a
   * conversation in the project.
   */
  const projectSection = (project: Project, open: boolean | null, body: ReactNode) => {
    const accepts = draggedSession !== undefined && projectOf.get(draggedSession.id)?.key !== project.key;
    const name = (
      <>
        <ProjectIcon
          src={icons.get(project.root)}
          className="size-4 shrink-0"
          fallback={<Folder className="size-4 shrink-0" strokeWidth={1.75} aria-hidden />}
        />
        <span className="truncate">{project.label}</span>
      </>
    );
    const heading = 'flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2.5 text-left text-xs font-semibold text-muted-foreground';
    const chevron = (
      <ChevronRight
        className={cn(
          'ml-auto size-3.5 shrink-0 opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 motion-safe:transition-transform',
          open && 'rotate-90',
        )}
        aria-hidden
      />
    );
    return (
      <section
        key={project.key}
        aria-label={project.label}
        onDragOver={(e) => {
          if (!accepts || !e.dataTransfer.types.includes(SESSION_DRAG_TYPE)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          setDropTarget(project.key);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropTarget((key) => (key === project.key ? null : key));
          }
        }}
        onDrop={(e) => {
          if (!accepts) return;
          e.preventDefault();
          moveTo(draggedSession, project);
          endDrag();
        }}
        className={cn(
          'rounded-lg motion-safe:transition-colors',
          dropTarget === project.key && accepts && 'bg-selected ring-2 ring-ring/60',
        )}
      >
        <div className="group flex items-center gap-1">
          <ContextMenu>
            <ContextMenuTrigger asChild>
              {onOpenProject ? (
                <button
                  type="button"
                  onClick={() => onOpenProject(project.root)}
                  onAuxClick={(e) => e.button === 1 && onOpenProject(project.root, true)}
                  onMouseDown={(e) => e.button === 1 && e.preventDefault()}
                  aria-current={selectedProject === project.root ? 'page' : undefined}
                  title={`${tildify(project.root, home)}\nShow the project`}
                  className={cn(
                    heading,
                    'hover:bg-foreground/5 hover:text-foreground',
                    selectedProject === project.root && 'bg-selected text-foreground',
                    focusRing,
                  )}
                >
                  {name}
                </button>
              ) : open === null ? (
                <div title={tildify(project.root, home)} className={heading}>
                  {name}
                </div>
              ) : (
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggleCollapsed(project.key)}
                  title={tildify(project.root, home)}
                  // The project's icon (a folder when it has none) on the
                  // rows' line, then its name; the chevron at the end
                  // only while pointed at or reached by keyboard, not
                  // left showing by the click that collapsed it.
                  className={cn(heading, 'hover:text-foreground', focusRing)}
                >
                  {name}
                  {chevron}
                </button>
              )}
            </ContextMenuTrigger>
            <ContextMenuContent className={cn('w-60', roomyMenu)}>
              {onOpenProject && (
                <>
                  <ContextMenuItem onSelect={() => onOpenProject(project.root)}>
                    <LayoutDashboard aria-hidden /> Show Project
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => onOpenProject(project.root, true)}>Show in New Tab</ContextMenuItem>
                </>
              )}
              <ContextMenuItem onSelect={() => onNew(project.root)}>
                <SquarePen aria-hidden /> New Conversation
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem onSelect={() => openPath(project.root, 'directory')}>
                <FolderOpen aria-hidden /> Open Folder
              </ContextMenuItem>
              <ContextMenuItem onSelect={() => openApp('terminal', { cwd: project.root })}>
                <SquareTerminal aria-hidden /> Open in Terminal
              </ContextMenuItem>
              {open !== null && (
                <>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => toggleCollapsed(project.key)}>
                    {open ? 'Collapse' : 'Expand'}
                  </ContextMenuItem>
                </>
              )}
            </ContextMenuContent>
          </ContextMenu>
          {/* Its heading shows the project, so collapsing it is a button of its own. */}
          {onOpenProject && open !== null && (
            <ToolButton
              size="xs"
              label={open ? `Collapse ${project.label}` : `Expand ${project.label}`}
              aria-expanded={open}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              onClick={() => toggleCollapsed(project.key)}
            >
              <ChevronRight
                {...toolIcon}
                className={cn(toolIcon.className, 'motion-safe:transition-transform', open && 'rotate-90')}
                aria-hidden
              />
            </ToolButton>
          )}
          <ToolButton
            size="xs"
            label={`New conversation in ${project.label}`}
            // Searching, the project may be all there is to show: its + stays in sight.
            className={cn(open !== null && 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')}
            onClick={() => onNew(project.root)}
          >
            <Plus {...toolIcon} aria-hidden />
          </ToolButton>
        </div>
        {body}
      </section>
    );
  };

  return (
    <nav
      aria-label="Conversations"
      onPointerEnter={hold}
      onPointerLeave={() => !draggingRef.current && setHeld(null)}
      style={style}
      className={cn(sidebarWidthClass, 'shrink-0 flex-col', className)}>
      {/* The window's title bar runs across the list's top, so it drags the window too. */}
      <SidebarTitle icon={<SidebarTitleIcon {...bundledIconProps('/icons/apps/assistant.png')} />} title="Assistant">
        {menu}
        <ToolButton label="New conversation" onClick={() => onNew()}>
          <SquarePen className="size-4.5" strokeWidth={1.75} aria-hidden />
        </ToolButton>
      </SidebarTitle>
      <div className={searchRow}>
        <SearchField
          ref={searchRef}
          size="sm"
          value={filter}
          onValueChange={setFilter}
          placeholder="Search"
          aria-label="Search conversations"
          title="Search conversations (Ctrl+K)"
          className="flex-1"
        />
      </div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {isLoading ? (
          <div className="space-y-2 p-2" aria-label="Loading conversations">
            <Skeleton className="h-3 w-1/3" />
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-4 w-4/5" />
            ))}
          </div>
        ) : needle ? (
          searchProjects.length === 0 ? (
            searching ? (
              <p className="flex items-center justify-center gap-2 px-3 py-8 text-sm text-muted-foreground" role="status">
                <Loader2 className="size-3.5 animate-spin" aria-hidden /> Searching…
              </p>
            ) : (
              <p className="px-3 py-8 text-center text-sm text-muted-foreground">No project or conversation matches.</p>
            )
          ) : (
            <div className="space-y-3">
              {searchProjects.map(({ project, sessions }) =>
                projectSection(
                  project,
                  null,
                  sessions.length > 0 && <ul className="space-y-0.5">{sessions.map((s) => row(s))}</ul>,
                ),
              )}
              {search.hasNextPage && (
                <LoadMore
                  scrollRef={scrollRef}
                  edge="bottom"
                  loaded={found.length}
                  loading={search.isFetching}
                  failed={search.isFetchNextPageError}
                  onLoad={() => void search.fetchNextPage()}
                  label="Show more matches"
                  loadingLabel="Searching…"
                />
              )}
            </div>
          )
        ) : listed.length === 0 ? (
          <p className="px-3 py-8 text-center text-sm text-muted-foreground">Conversations you start show up here.</p>
        ) : (
          <div className="space-y-3">
            {needsYou.length > 0 && (
              <section aria-labelledby="assistant-needs-you">
                <h3 id="assistant-needs-you" className={cn(sidebarHeadingClass, 'gap-1.5 text-ink-accent')}>
                  Needs you
                  <span className="mb-1 size-1.5 rounded-full bg-primary" aria-hidden />
                </h3>
                <ul className="space-y-0.5">{needsYou.map((s) => row(s, projectOf.get(s.id)?.label))}</ul>
              </section>
            )}
            {projects.map((project) => {
              const open = !collapsed.includes(project.key);
              const all = expanded.has(project.key);
              const sessions = project.sessions.filter((s) => !waiting.has(s.id));
              const shown = all
                ? sessions
                : sessions.filter((s, i) => i < PROJECT_LIMIT || s.id === selected || busy.has(s.id));
              const hidden = sessions.length - shown.length;
              if (sessions.length === 0) return null;
              return projectSection(
                project,
                open,
                open && (
                    <ProjectSessions
                      projectID={project.sessions[0].projectID}
                      projectKey={project.key}
                      folders={folders}
                      sessions={sessions}
                      shown={shown}
                      expanded={all}
                      // The project may have older ones than the list has loaded.
                      mayHaveOlder={hidden > 0 || (sessions.length >= PROJECT_LIMIT && recent.hasOlder)}
                      waiting={waiting}
                      onToggle={() => toggleExpanded(project.key)}
                      row={row}
                    />
                  ),
              );
            })}
            {recent.hasNextPage && (
              <LoadMore
                scrollRef={scrollRef}
                edge="bottom"
                loaded={listed.length}
                loading={recent.isFetching}
                failed={recent.isFetchNextPageError}
                auto={false}
                onLoad={() => void recent.fetchNextPage()}
                label="Show older projects"
                loadingLabel="Loading older projects…"
              />
            )}
          </div>
        )}
      </div>
      <OpenCodeUpdate className="mx-2.5 mb-2.5 shrink-0" />
      <DeleteConversationDialog
        session={deleting ?? undefined}
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        onDeleted={() => deleting && onDeleted(deleting.id)}
      />
    </nav>
  );
}

/**
 * A project's conversations: the first few, or once expanded all the list
 * has loaded and then the project's older ones from the server, a page at a
 * time.
 */
function ProjectSessions({
  projectID,
  projectKey: key,
  folders,
  sessions,
  shown,
  expanded,
  mayHaveOlder,
  waiting,
  onToggle,
  row,
}: {
  projectID: string | undefined;
  /** The project's own key: other repositories can share its project ID. */
  projectKey: string;
  /** What the list knows of its conversations' folders. */
  folders: Checkouts;
  /** The ones the list has loaded. */
  sessions: SessionInfo[];
  /** Those of them shown while it's not expanded. */
  shown: SessionInfo[];
  expanded: boolean;
  mayHaveOlder: boolean;
  /** Conversations shown under "Needs you" instead. */
  waiting: ReadonlySet<string>;
  onToggle: () => void;
  row: (session: SessionInfo) => ReactNode;
}) {
  const own = useProjectSessions(projectID ?? '', expanded && projectID !== undefined);
  // Its project ID's pages hold other repositories made from the same template too.
  const ownDirectories = useMemo(() => [...new Set((own.data ?? []).map((s) => s.location.directory))], [own.data]);
  const ownMains = useMainCheckouts(ownDirectories);
  const ownCheckouts = useGitCheckouts(ownDirectories);
  const all = useMemo(() => {
    if (!expanded) return shown;
    const known = new Set(sessions.map((s) => s.id));
    const everything = { mains: new Map([...folders.mains, ...ownMains]), checkouts: new Set([...folders.checkouts, ...ownCheckouts]) };
    const byProject = checkoutsByProject([...sessions, ...(own.data ?? [])], everything);
    const older = (own.data ?? []).filter(
      (s) => !known.has(s.id) && !s.time.archived && !waiting.has(s.id) && projectKey(s, everything, byProject) === key,
    );
    return byAge(sessions, older);
  }, [expanded, shown, sessions, own.data, waiting, folders, ownMains, ownCheckouts, key]);
  const hidden = sessions.length - shown.length;
  const more = 'w-full rounded-md px-2.5 py-1 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

  return (
    <ul className="space-y-0.5">
      {all.map((s) => row(s))}
      {expanded && (own.hasNextPage || own.isFetchingNextPage) && (
        <li>
          <button type="button" disabled={own.isFetching} onClick={() => void own.fetchNextPage()} className={cn(more, 'flex items-center gap-1.5')}>
            {own.isFetchingNextPage && <Loader2 className="size-3 animate-spin" aria-hidden />}
            Show older
          </button>
        </li>
      )}
      {(expanded || mayHaveOlder) && (
        <li>
          <button type="button" onClick={onToggle} className={more}>
            {expanded ? 'Show less' : hidden > 0 ? `Show ${hidden} more` : 'Show more'}
          </button>
        </li>
      )}
    </ul>
  );
}

function SessionRow({
  session,
  tag,
  worktree,
  selected,
  work,
  commands,
  waiting,
  unread,
  home,
  dragged,
  onSelect,
  ...props
}: Omit<ComponentProps<'button'>, 'onSelect'> & {
  session: SessionInfo;
  /** The project's name, where the list doesn't already say it. */
  tag?: string;
  /** It ran in a worktree, not the project's main checkout. */
  worktree: boolean;
  selected: boolean;
  /** What it's busy with: an agent at work, or only commands left running. */
  work: WorkKind;
  /** How many commands it has running. */
  commands: number;
  waiting: boolean;
  /** It has unread notifications. */
  unread: boolean;
  home?: string;
  /** It's being dragged to another project. */
  dragged?: boolean;
  onSelect: () => void;
}) {
  const where = tildify(session.location.directory, home);
  return (
    <button
      {...props}
      type="button"
      onClick={onSelect}
      aria-current={selected ? 'page' : undefined}
      title={`${sessionTitle(session)}\n${where}`}
      className={cn(
        sidebarRowClass(selected),
        dragged && 'opacity-50',
      )}
    >
      <span className="min-w-0 flex-1 truncate text-sm text-foreground">{sessionTitle(session)}</span>
      {tag && <span className="max-w-20 shrink-0 truncate text-xs text-muted-foreground">{tag}</span>}
      {worktree && (
        <GitBranch className="size-3 shrink-0 text-muted-foreground" aria-label={`In the worktree ${directoryName(where, home)}`} />
      )}
      {waiting ? (
        <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="Waiting for you" />
      ) : work ? (
        <WorkIndicator kind={work} commands={commands} className="text-muted-foreground" />
      ) : unread ? (
        <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="Unread notification" />
      ) : (
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{relativeTime(session.time.updated)}</span>
      )}
    </button>
  );
}

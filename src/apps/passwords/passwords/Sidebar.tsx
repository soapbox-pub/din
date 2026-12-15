import type { ComponentType, ReactNode } from 'react';
import { CreditCard, Folder, FolderPlus, Key, KeyRound, Lock, Pencil, Settings, ShieldCheck, Star, StickyNote, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { cn } from '@/lib/utils';
import { SidebarHeading, SidebarTitle, SidebarTitleIcon, ToolButton } from '@/shared/appChrome';
import { sidebarRowClass, sidebarWidthClass, toolIcon } from '@/shared/appChromeStyles';
import type { PasswordList } from '@/lib/passwords';
import { itemsIn, sameSection, type Section } from './vault';
import { bundledIconProps } from '@/shared/iconSizes';

/** A section's icon, in the accent as every sidebar row's. */
function Badge({ icon: Icon }: { icon: ComponentType<{ className?: string; strokeWidth?: number }> }) {
  return <Icon aria-hidden className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} />;
}

const FIXED: { section: Section; name: string; badge: ReactNode }[] = [
  { section: { type: 'all' }, name: 'All Items', badge: <Badge icon={KeyRound} /> },
  { section: { type: 'favorites' }, name: 'Favorites', badge: <Badge icon={Star} /> },
  { section: { type: 'codes' }, name: 'Codes', badge: <Badge icon={ShieldCheck} /> },
  { section: { type: 'notes' }, name: 'Secure Notes', badge: <Badge icon={StickyNote} /> },
  { section: { type: 'cards' }, name: 'Cards', badge: <Badge icon={CreditCard} /> },
];

function Row({
  active,
  onClick,
  badge,
  name,
  count,
  depth = 0,
}: {
  active: boolean;
  onClick: () => void;
  badge: ReactNode;
  name: string;
  count: number;
  depth?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      style={depth ? { paddingLeft: 8 + depth * 16 } : undefined}
      className={cn(
        sidebarRowClass(active),
      )}
    >
      {badge}
      <span className="min-w-0 flex-1 truncate">{name}</span>
      {count > 0 && <span className={cn('text-xs tabular-nums', active ? 'font-semibold' : 'text-muted-foreground')}>{count}</span>}
    </button>
  );
}

export function Sidebar({
  list,
  section,
  onSection,
  onNewFolder,
  onRenameFolder,
  onDeleteFolder,
  onEmptyTrash,
  onSettings,
  onLock,
  keyCount,
  actions,
  className,
}: {
  list: PasswordList;
  section: Section;
  onSection: (section: Section) => void;
  onNewFolder: () => void;
  onRenameFolder: (id: string) => void;
  onDeleteFolder: (id: string) => void;
  onEmptyTrash: () => void;
  onSettings: () => void;
  onLock: () => void;
  /** How many GnuPG keys there are, or null where there's no keyring to show (no `gpg`). */
  keyCount: number | null;
  /** The app's actions, beside its name. */
  actions?: ReactNode;
  className?: string;
}) {
  const folders = list.groups.filter((g) => !g.trash);
  const trashed = itemsIn(list, { type: 'trash' }).length;
  return (
    <nav aria-label="Sections" className={cn('flex h-full shrink-0 flex-col', sidebarWidthClass, className)}>
      <SidebarTitle icon={<SidebarTitleIcon {...bundledIconProps('/icons/apps/passwords.png')} />} title="Passwords">
        {actions}
      </SidebarTitle>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 pb-2 [&>*]:shrink-0">
        <div className="space-y-0.5">
          {FIXED.map(({ section: s, name, badge }) => (
            <Row key={name} active={sameSection(s, section)} onClick={() => onSection(s)} badge={badge} name={name} count={itemsIn(list, s).length} />
          ))}
          {/* GnuPG's keys, beside the vault as Keychain Access keeps them. */}
          {keyCount !== null && (
            <Row active={section.type === 'keys'} onClick={() => onSection({ type: 'keys' })} badge={<Badge icon={Key} />} name="Keys" count={keyCount} />
          )}
        </div>

        <div className="space-y-0.5">
          <SidebarHeading className="pr-1">
            <h2 className="flex-1">Folders</h2>
            <ToolButton size="xs" label="New folder" onClick={onNewFolder}>
              <FolderPlus className="size-4.5" strokeWidth={1.75} />
            </ToolButton>
          </SidebarHeading>
          {folders.length === 0 && <p className="px-2 text-xs text-muted-foreground">Group items in folders of your own.</p>}
          {folders.map((folder) => (
            <ContextMenu key={folder.id}>
              <ContextMenuTrigger asChild>
                <div>
                  <Row
                    active={section.type === 'folder' && section.id === folder.id}
                    onClick={() => onSection({ type: 'folder', id: folder.id })}
                    badge={<Folder className="size-4.5 shrink-0 text-ink-accent" strokeWidth={1.75} aria-hidden />}
                    name={folder.name || 'Untitled'}
                    count={itemsIn(list, { type: 'folder', id: folder.id }).length}
                    depth={folder.depth}
                  />
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-48">
                <ContextMenuItem onSelect={() => onRenameFolder(folder.id)}>
                  <Pencil className="size-4.5" strokeWidth={1.75} aria-hidden />
                  Rename…
                </ContextMenuItem>
                <ContextMenuSeparator />
                <ContextMenuItem variant="destructive" onSelect={() => onDeleteFolder(folder.id)}>
                  <Trash2 className="size-4.5" strokeWidth={1.75} aria-hidden />
                  Delete Folder…
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>

        <div className="mt-auto space-y-0.5">
          <ContextMenu>
            <ContextMenuTrigger asChild>
              <div>
                <Row
                  active={section.type === 'trash'}
                  onClick={() => onSection({ type: 'trash' })}
                  badge={<Badge icon={Trash2} />}
                  name="Recently Deleted"
                  count={trashed}
                />
              </div>
            </ContextMenuTrigger>
            <ContextMenuContent className="w-48">
              <ContextMenuItem variant="destructive" disabled={trashed === 0} onSelect={onEmptyTrash}>
                <Trash2 className="size-4.5" strokeWidth={1.75} aria-hidden />
                Delete All Now…
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        </div>
      </div>
      <div className="flex items-center gap-1 p-2">
        <Button variant="ghost" size="sm" className="flex-1 justify-start" onClick={onLock}>
          <Lock className="size-4.5" strokeWidth={1.75} aria-hidden />
          Lock
        </Button>
        <ToolButton label="Passwords settings" title="Settings" onClick={onSettings}>
          <Settings {...toolIcon} />
        </ToolButton>
      </div>
    </nav>
  );
}

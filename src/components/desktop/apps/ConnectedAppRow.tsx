import { useState } from 'react';
import { ChevronDown, X } from 'lucide-react';

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import type { Decision } from '@/lib/signerPermissions';
import { cn } from '@/lib/utils';
import { settingsRowButton, settingsTokenClass } from '@/shared/settingsChromeStyles';

/** What's remembered of one site or app, forgettable. */
export interface RuleRow {
  key: string;
  label: string;
  decision: Decision;
  forget: () => void;
}

export function RuleRows({ rows }: { rows: RuleRow[] }) {
  if (rows.length === 0) return null;
  return (
    <ul className="space-y-1">
      {rows.map(({ key, label, decision, forget }) => (
        <ContextMenu key={key}>
          <ContextMenuTrigger asChild>
            <li className="flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-foreground/5">
              <span
                className={cn(
                  'shrink-0 rounded px-1.5 py-0.5 text-xs font-medium',
                  decision === 'allow'
                    ? 'bg-success/15 text-success'
                    : 'bg-destructive/15 text-destructive',
                )}
              >
                {decision === 'allow' ? 'Allow' : 'Deny'}
              </span>
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <button
                type="button"
                aria-label={`Forget: ${label}`}
                onClick={forget}
                className="grid size-6 shrink-0 place-items-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={forget}>
              <X aria-hidden />
              Forget
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ))}
    </ul>
  );
}

/** A site, app or program in Settings → Connected apps, which opens to what it may do. */
export function ConnectedAppRow({
  icon,
  title,
  subtitle,
  menu,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
  /** The row's right-click menu items. */
  menu: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              className={cn(settingsRowButton, 'py-3')}
            >
              <span aria-hidden className="shrink-0">{icon}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-foreground">{title}</span>
                <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
              </span>
              <ChevronDown className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden />
            </button>
          </CollapsibleTrigger>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => setOpen(!open)}>
            <ChevronDown className={cn(open && 'rotate-180')} aria-hidden />
            {open ? 'Hide details' : 'Show details'}
          </ContextMenuItem>
          <ContextMenuSeparator />
          {menu}
        </ContextMenuContent>
      </ContextMenu>
      <CollapsibleContent className="space-y-3 px-4 pt-1 pb-3 pl-16">{children}</CollapsibleContent>
    </Collapsible>
  );
}

export function Tile({ children }: { children: React.ReactNode }) {
  return <span className={cn(settingsTokenClass(), 'size-9')}>{children}</span>;
}

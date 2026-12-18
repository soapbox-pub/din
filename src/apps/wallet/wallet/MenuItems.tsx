import { Fragment, type ComponentType } from 'react';
import { ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';

export interface MenuAction {
  id: string;
  label: string;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  onSelect: () => void;
  disabled?: boolean;
  destructive?: boolean;
}

/** A menu's actions, in groups, for its ⋯ menu or its right-click one alike. */
export function MenuItems({ groups, kind }: { groups: MenuAction[][]; kind: 'dropdown' | 'context' }) {
  const Item = kind === 'dropdown' ? DropdownMenuItem : ContextMenuItem;
  const Separator = kind === 'dropdown' ? DropdownMenuSeparator : ContextMenuSeparator;
  return (
    <>
      {groups
        .filter((g) => g.length)
        .map((group, i) => (
          <Fragment key={i}>
            {i > 0 && <Separator />}
            {group.map(({ id, label, icon: Icon, onSelect, disabled, destructive }) => (
              <Item key={id} disabled={disabled} variant={destructive ? 'destructive' : 'default'} onSelect={onSelect}>
                <Icon className="size-4.5" strokeWidth={1.75} aria-hidden />
                {label}
              </Item>
            ))}
          </Fragment>
        ))}
    </>
  );
}

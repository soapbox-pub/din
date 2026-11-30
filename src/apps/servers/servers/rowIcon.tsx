import type { ComponentType } from 'react';
import { cn } from '@/lib/utils';
import { ServerIcon } from './ServerIcon';

const rowIcons = new Map<string, ComponentType<{ className?: string }>>();

/** An icon for a sidebar row, which takes a component: one per picture, so it isn't made again each render. */
export function rowIcon(src: string | null): ComponentType<{ className?: string }> {
  const key = src ?? '';
  let Icon = rowIcons.get(key);
  if (!Icon) {
    Icon = function RowIcon({ className }: { className?: string }) {
      return <ServerIcon src={src} rounded="rounded-[6px]" className={cn(className, 'size-5')} />;
    };
    rowIcons.set(key, Icon);
  }
  return Icon;
}

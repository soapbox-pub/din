import { Check, ChevronDown, ExternalLink, Pin } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { AppDefinition } from '@/lib/apps';
import { AppIcon } from '@/shared/AppIcon';

/**
 * The buttons that open a link in an app, on the Web Browser's page about it
 * (a nostr: or bitcoin: link's): the app chosen for its kind, or the only one
 * there is, then Open With, whose Always chooses.
 */
export function OpenInApp({
  apps,
  current,
  always,
  onOpen,
}: {
  apps: AppDefinition[];
  /** The app these links open in without asking, if one's been chosen. */
  current: AppDefinition | undefined;
  /** What Always is for ("Bitcoin Links"), or null when it can't be offered. */
  always: string | null;
  onOpen: (app: AppDefinition, always: boolean) => void;
}) {
  // The one to offer first: the default, or the only app there is.
  const primary = current ?? (apps.length === 1 ? apps[0] : undefined);
  return (
    <div className="flex flex-wrap items-center gap-2">
      {primary && (
        <Button onClick={() => onOpen(primary, false)}>
          <AppIcon icon={primary.icon} className="size-4 rounded-sm" />
          Open in {primary.name}
        </Button>
      )}
      {/* Which app, as a menu: each opens it once, or from Always for every link of its kind. */}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant={primary ? 'outline' : 'default'}>
            <ExternalLink aria-hidden />
            Open With
            <ChevronDown className="opacity-70" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-64">
          {apps.map((app) => (
            <DropdownMenuItem key={app.id} onSelect={() => onOpen(app, false)}>
              <AppIcon icon={app.icon} web={app.web} className="size-5 shrink-0 rounded" />
              <span className="min-w-0 flex-1 truncate">{app.name}</span>
              {current?.id === app.id && <Check className="text-ink-accent" aria-hidden />}
            </DropdownMenuItem>
          ))}
          {always !== null && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Pin aria-hidden />
                  Always Open {always} In
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56">
                  <DropdownMenuRadioGroup
                    value={current?.id ?? ''}
                    onValueChange={(id) => {
                      const app = apps.find((a) => a.id === id);
                      if (app) onOpen(app, true);
                    }}
                  >
                    {apps.map((app) => (
                      <DropdownMenuRadioItem key={app.id} value={app.id}>
                        {app.name}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

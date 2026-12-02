import { memo, useEffect, useState } from 'react';
import { Eye, Globe, Hand, Layers, VenetianMask, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Popover, PopoverTrigger } from '@/components/ui/popover';
import { BarPopoverContent } from '@/components/desktop/BarPopoverContent';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import {
  ASSISTANT_BROWSER_APP_ID,
  getAgentBrowserBridge,
  pageHost,
  profileLabel,
  type AgentPage,
} from '@/lib/agentBrowser';
import { cn } from '@/lib/utils';
import { trayFooter, trayFooterButton, trayHeader, trayList, trayTitle, trayTokenClass } from './trayPanel';

/** The Assistant's hidden pages, as main has them now. */
function useAgentPages(): AgentPage[] {
  const [pages, setPages] = useState<AgentPage[]>([]);
  useEffect(() => {
    const bridge = getAgentBrowserBridge();
    if (!bridge) return;
    let live = true;
    const off = bridge.onChanged((next) => live && setPages(next));
    bridge.list().then((list) => live && setPages(list), () => {});
    return () => {
      live = false;
      off();
    };
  }, []);
  return pages;
}

function ProfileIcon({ profile, className }: { profile: string; className?: string }) {
  const Icon = profile === 'you' ? Globe : profile === 'private' || profile === 'tor' ? VenetianMask : Layers;
  return <Icon className={className} aria-hidden />;
}

/**
 * The menu bar's sign that the Assistant has web pages open out of sight
 * (electron/agent-browser.mts): there whenever it has any, marked while one
 * is handed to the user, and naming each page's site and profile, so it's
 * never browsing unseen. Any page can be shown, live, or closed.
 */
export const AssistantBrowserMenuItem = memo(function AssistantBrowserMenuItem() {
  const pages = useAgentPages();
  const { open: openWindow } = useWindowActions();
  const [open, setOpen] = useState(false);

  if (pages.length === 0) return null;
  const handed = pages.filter((p) => p.handoff);
  const mine = pages.filter((p) => p.profile === 'you');
  const label =
    handed.length > 0
      ? `The Assistant handed you ${handed.length === 1 ? 'a page' : `${handed.length} pages`}`
      : mine.length > 0
        ? `The Assistant is browsing as you: ${[...new Set(mine.map((p) => pageHost(p.url)))].join(', ')}`
        : `The Assistant is browsing privately: ${pages.length === 1 ? pageHost(pages[0].url) : `${pages.length} pages`}`;

  const show = (page: AgentPage) => {
    openWindow(ASSISTANT_BROWSER_APP_ID, { page: page.id });
    setOpen(false);
  };
  const close = (page: AgentPage) => {
    void getAgentBrowserBridge()?.close(page.id).catch(() => {});
    if (pages.length === 1) setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          aria-label={label}
          title={label}
          className={cn(
            'relative size-7 rounded-md hover:bg-foreground/10 hover:text-foreground',
            handed.length > 0 || pages.some((p) => p.loading) ? 'text-ink-accent' : 'text-foreground/90',
          )}
        >
          <Globe className={cn('size-4.5', pages.some((p) => p.loading) && 'motion-safe:animate-status-pulse')} />
          {handed.length > 0 && (
            <span aria-hidden className="absolute right-1 top-1 size-1.5 rounded-full bg-primary ring-2 ring-background" />
          )}
        </Button>
      </PopoverTrigger>
      <BarPopoverContent align="end" className="w-96 p-0">
        <header className={trayHeader}>
          <h2 className={trayTitle}>Assistant’s browser</h2>
        </header>
        <ul className={cn(trayList, 'max-h-[60vh] overflow-y-auto')} aria-label="The Assistant’s pages">
          {pages.map((page) => (
            <ContextMenu key={page.id}>
              <ContextMenuTrigger asChild>
                <li className="flex items-center gap-1 rounded-lg">
                  <button
                    type="button"
                    onClick={() => show(page)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                    title={`Show ${page.url}`}
                  >
                    <span className={trayTokenClass(!!page.handoff)}>
                      {page.handoff ? <Hand className="size-4" aria-hidden /> : <ProfileIcon profile={page.profile} className="size-4" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-foreground">{page.title || pageHost(page.url)}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {page.handoff ? `Handed to you: ${page.handoff.reason}` : `${pageHost(page.url)} · ${profileLabel(page.profile)}`}
                      </span>
                    </span>
                    <Eye className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
                    aria-label={`Close ${page.title || pageHost(page.url)}`}
                    title="Close page"
                    onClick={() => close(page)}
                  >
                    <X className="size-4" aria-hidden />
                  </Button>
                </li>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem onSelect={() => show(page)}>
                  <Eye aria-hidden />
                  Show
                </ContextMenuItem>
                <ContextMenuItem onSelect={() => close(page)}>
                  <X aria-hidden />
                  Close page
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </ul>
        <footer className={trayFooter}>
          <Button
            variant="ghost"
            size="sm"
            className={trayFooterButton}
            onClick={() => {
              void getAgentBrowserBridge()?.close('all').catch(() => {});
              setOpen(false);
            }}
          >
            <X aria-hidden />
            Close all
          </Button>
        </footer>
      </BarPopoverContent>
    </Popover>
  );
});

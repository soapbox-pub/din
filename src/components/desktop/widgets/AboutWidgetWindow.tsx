import type { KeyboardEvent } from 'react';
import { nip19 } from 'nostr-tools';
import { Share } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAuthor } from '@/hooks/useAuthor';
import type { AppComponentProps } from '@/lib/apps';
import { PUBLISH_WIDGET_APP_ID, widgetWindowParams } from '@/lib/widgetWindows';
import { builtinWidget, declaredDomains, isPermissionDomain, widgetDescription, widgetTitle, type PlacedWidget } from '@/lib/widgets';
import { PanelButton, PanelGroup, PanelHero, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { BuiltinIcon, NappletIcon, PermissionRow } from './permissions';

/**
 * About This Widget, from a widget's right-click menu, in a window of its
 * own (src/lib/widgetWindows.ts), one per widget: who made it, and its
 * permissions, which can be turned off and on while it runs beside it.
 */
export function AboutWidgetWindow({ windowId, params }: AppComponentProps) {
  const { widgets } = useWidgets();
  const { close } = useWindowActions();
  const widget = widgets.find((w) => w.id === params?.widget);
  const title = widget ? `About ${widgetTitle(widget.source)}` : 'About This Widget';
  useWindowTitle(title);
  useOwnWindowHeader();

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    close(windowId);
  };

  return (
    <PanelWindow title={title} icon="/icons/apps/customize.png" region={WindowDragRegion} controls={<WindowControls />} onKeyDown={onKeyDown}>
      {widget ? <About widget={widget} windowId={windowId} /> : <PanelNote>This widget isn’t on the desktop anymore.</PanelNote>}
    </PanelWindow>
  );
}

function About({ widget, windowId }: { widget: PlacedWidget; windowId: string }) {
  const { setDenied } = useWidgets();
  const { open, close } = useWindowActions();
  const source = widget.source;
  const pubkey = source.type === 'napplet' ? source.pubkey : undefined;
  const author = useAuthor(pubkey);
  const authorName = pubkey
    ? author.data?.metadata?.display_name || author.data?.metadata?.name || `${nip19.npubEncode(pubkey).slice(0, 16)}…`
    : 'Din';
  const manifest = source.type === 'builtin' ? builtinWidget(source.id) : undefined;
  const asked = declaredDomains(source).filter(isPermissionDomain);
  const denied = widget.denied ?? [];
  const description = widgetDescription(source);

  return (
    <>
      <PanelHero
        icon={
          source.type !== 'builtin' ? (
            <NappletIcon source={source} className="size-16 text-2xl" />
          ) : (
            <span className="grid size-16 place-items-center rounded-2xl bg-pigment text-primary-foreground clay-pigment">
              <BuiltinIcon name={manifest?.icon ?? ''} className="size-8" />
            </span>
          )
        }
        title={widgetTitle(source)}
        subtitle={source.type === 'file' ? <>From <span className="break-all select-text">{source.path}</span></> : <>by {authorName}</>}
      />
      {description && <p className="px-1 text-center text-sm whitespace-pre-line text-muted-foreground">{description}</p>}
      <PanelGroup heading="Permissions">
        {asked.length === 0 ? (
          <PanelRow label="This widget uses no special permissions." />
        ) : (
          asked.map((domain) => (
            <div key={domain} className="px-4">
              <PermissionRow
                domain={domain}
                allowed={!denied.includes(domain)}
                required={source.type !== 'builtin' ? source.requires.includes(domain) : true}
                onChange={(allowed) => setDenied(widget.id, allowed ? denied.filter((d) => d !== domain) : [...denied, domain])}
              />
            </div>
          ))
        )}
      </PanelGroup>
      {source.type === 'napplet' && (
        <PanelGroup heading="Details">
          {source.source && <PanelRow label="Source" detail={<span className="break-all select-text">{source.source}</span>} />}
          <PanelRow label="Version" detail={<span className="font-mono select-text">{source.sha256.slice(0, 16)}</span>} />
        </PanelGroup>
      )}
      {source.type === 'file' && (
        <div className="flex justify-center">
          <PanelButton
            onClick={() => {
              open(PUBLISH_WIDGET_APP_ID, widgetWindowParams(widget.id));
              close(windowId);
            }}
          >
            <Share className="size-4.5" strokeWidth={1.75} aria-hidden /> Publish to Nostr…
          </PanelButton>
        </div>
      )}
    </>
  );
}

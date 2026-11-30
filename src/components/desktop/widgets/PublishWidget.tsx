import { useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { nip19 } from 'nostr-tools';
import { Check, Copy, Loader2, Share } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { Input } from '@/components/ui/input';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useNostrPublish } from '@/hooks/useNostrPublish';
import { useUploadFile } from '@/hooks/useUploadFile';
import type { AppComponentProps } from '@/lib/apps';
import { getEffectiveBlossomServers } from '@/lib/appBlossom';
import {
  defaultNappletId,
  getWidgetsBridge,
  nappletManifestTemplate,
  parseFileWidget,
  type FileSource,
} from '@/lib/widgets';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelHero, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { NappletIcon } from './permissions';

type State =
  | { state: 'idle' }
  | { state: 'publishing'; step: string }
  | { state: 'done'; naddr: string }
  | { state: 'error'; message: string };

/** A data: URL's bytes and type. */
function decodeDataUrl(url: string): { bytes: Uint8Array; type: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!match) return null;
  const binary = atob(match[2]);
  return { bytes: Uint8Array.from(binary, (c) => c.charCodeAt(0)), type: match[1] };
}

/**
 * Publish to Nostr…, from a folder's widget's right-click menu or its About
 * window, in a window of its own (src/lib/widgetWindows.ts), one per widget:
 * the widget as a napplet (NIP-5D), its page as it runs here (and its icon)
 * on the user's Blossom servers, and a kind 35129 manifest naming them,
 * signed by the user.
 */
export function PublishWidgetWindow({ windowId, params }: AppComponentProps) {
  const { widgets } = useWidgets();
  const { close } = useWindowActions();
  const source = widgets.find((w) => w.id === params?.widget)?.source;
  const title = source?.type === 'file' ? `Publish ${source.title}` : 'Publish to Nostr';
  useWindowTitle(title);
  useOwnWindowHeader();
  if (source?.type !== 'file') {
    return (
      <PanelWindow title={title} icon="/icons/apps/customize.png" region={WindowDragRegion} controls={<WindowControls />}>
        <PanelNote>This widget isn’t on the desktop anymore, or isn’t one from a folder.</PanelNote>
        <div className="flex justify-end">
          <PanelButton onClick={() => close(windowId)}>Close</PanelButton>
        </div>
      </PanelWindow>
    );
  }
  return <PublishForm key={source.path} windowId={windowId} source={source} />;
}

function PublishForm({ windowId, source }: { windowId: string; source: FileSource }) {
  const { user } = useCurrentUser();
  const { config } = useAppContext();
  const { close } = useWindowActions();
  const upload = useUploadFile();
  const publish = useNostrPublish();
  const formId = useId();
  const [dTag, setDTag] = useState(() => defaultNappletId(source));
  const [state, setState] = useState<State>({ state: 'idle' });
  const [copied, setCopied] = useState(false);
  const domains = [...source.requires, ...source.optional];
  const busy = state.state === 'publishing';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const bridge = getWidgetsBridge();
    const identifier = dTag.trim();
    if (!bridge || !user || !identifier) return;
    try {
      // The page as it is now, byte for byte what will be published.
      setState({ state: 'publishing', step: 'Reading the folder…' });
      const opened = await bridge.folder(source.path);
      const fresh = parseFileWidget(opened);
      if (!fresh.description) throw new Error('Give it a description first: <meta name="description" content="…"> in index.html.');

      setState({ state: 'publishing', step: 'Uploading the widget…' });
      const pageTags = await upload.mutateAsync(new File([opened.html], 'index.html', { type: 'text/html' }));
      const sha256 = pageTags.find(([name]) => name === 'x')?.[1];
      if (!sha256) throw new Error('The Blossom server didn\'t say what it stored.');

      let icon: { sha256: string; type: string } | undefined;
      const iconData = fresh.icon ? decodeDataUrl(fresh.icon) : null;
      if (iconData) {
        setState({ state: 'publishing', step: 'Uploading its icon…' });
        const iconTags = await upload.mutateAsync(new File([iconData.bytes as BlobPart], 'icon', { type: iconData.type }));
        const iconHash = iconTags.find(([name]) => name === 'x')?.[1];
        if (iconHash) icon = { sha256: iconHash, type: iconData.type };
      }

      setState({ state: 'publishing', step: 'Signing…' });
      const servers = [
        ...getEffectiveBlossomServers(config.blossomServerMetadata, config.useAppBlossomServers),
        ...fresh.servers,
      ];
      const event = await publish.mutateAsync(nappletManifestTemplate(fresh, { dTag: identifier, sha256, servers, icon }));
      setState({ state: 'done', naddr: nip19.naddrEncode({ kind: event.kind, pubkey: event.pubkey, identifier }) });
    } catch (error) {
      const message = error instanceof AggregateError
        ? 'None of your Blossom servers would take it.'
        : error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error);
      setState({ state: 'error', message });
    }
  };

  const copy = (naddr: string) => {
    void navigator.clipboard.writeText(naddr).then(() => setCopied(true));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || busy || e.defaultPrevented) return;
    e.preventDefault();
    close(windowId);
  };

  const frame = {
    title: `Publish ${source.title}`,
    icon: '/icons/apps/customize.png',
    region: WindowDragRegion,
    controls: <WindowControls />,
    onKeyDown,
  };

  if (state.state === 'done') {
    return (
      <PanelWindow
        {...frame}
        footer={
          <PanelButton variant="primary" onClick={() => close(windowId)}>
            Done
          </PanelButton>
        }
      >
        <PanelHero
          icon={
            <span className="grid size-14 place-items-center rounded-full bg-success/15 text-success">
              <Check className="size-7" aria-hidden />
            </span>
          }
          title={`${source.title} is on Nostr`}
          subtitle="Anyone can add it from Add Widgets → From Nostr with this address. Publishing again under the same identifier updates it."
        />
        <PanelGroup label="Widget address">
          <div className="flex items-center gap-2 px-4 py-3">
            <Input readOnly value={state.naddr} aria-label="Widget address" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
            <PanelButton size="sm" onClick={() => copy(state.naddr)}>
              {copied ? <Check className="size-4.5" strokeWidth={1.75} aria-hidden /> : <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </PanelButton>
          </div>
        </PanelGroup>
      </PanelWindow>
    );
  }

  return (
    <PanelWindow
      {...frame}
      footer={
        <>
          <PanelButton disabled={busy} onClick={() => close(windowId)}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form={formId} variant="primary" disabled={busy || !user || !dTag.trim() || !source.description}>
            {busy ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Share className="size-4.5" strokeWidth={1.75} aria-hidden />}
            {busy ? state.step : 'Publish'}
          </PanelButton>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-4">
        <PanelHero
          icon={<NappletIcon source={source} className="size-16 text-2xl" />}
          title={`Publish ${source.title} to Nostr`}
          subtitle={<span className="whitespace-pre-line">{source.description || 'It has no description yet. Add <meta name="description" content="…"> to its index.html.'}</span>}
        />
        <PanelGroup label="Identifier">
          <PanelField
            id={`${formId}-id`}
            label="Identifier"
            hint={
              source.dTag
                ? 'From its napplet-id. Publishing under the same identifier again replaces it.'
                : 'Add <meta name="napplet-id"> to its index.html to keep this with it. Publishing under the same identifier again replaces it.'
            }
          >
            <Input id={`${formId}-id`} value={dTag} onChange={(e) => setDTag(e.target.value)} spellCheck={false} disabled={busy} className="font-mono" />
          </PanelField>
        </PanelGroup>
        <PanelGroup heading="Details">
          <PanelRow label="Asks for" detail={domains.length > 0 ? domains.join(', ') : 'Nothing'} />
          {source.source && <PanelRow label="Source" detail={<span className="break-all select-text">{source.source}</span>} />}
        </PanelGroup>
        {!user && <PanelNote>Sign in to publish widgets.</PanelNote>}
        {state.state === 'error' && <PanelError>{state.message}</PanelError>}
      </form>
    </PanelWindow>
  );
}

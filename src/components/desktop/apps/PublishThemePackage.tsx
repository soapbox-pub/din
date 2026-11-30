import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Check, Copy, ImagePlus, Loader2, Share, Store, X } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { useFilePicker } from '@/contexts/FilePickerContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { usePublishDeps, useThemePackageActions } from '@/hooks/useThemePackages';
import type { AppComponentProps } from '@/lib/apps';
import { EXTENSION_CATEGORIES, extensionCatalog } from '@/lib/extensionCatalog';
import { getFsBridge } from '@/lib/fs';
import {
  publishTargetFrom,
  publishViewFrom,
  type PublishTarget,
  type PublishView,
} from '@/lib/publishPackageWindows';
import { packageNaddr, publishThemePackage, type PackageType } from '@/lib/themePackages';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelHero, PanelNote, PanelWindow } from '@/shared/panelWindow';

/** A screenshot in the form: one already published (a URL) or a picked image to upload. */
interface Shot {
  key: string;
  src: string;
  value: string | File;
}

const SHOT_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const MAX_SHOTS = 5;
const MAX_SHOT_BYTES = 10 * 1024 * 1024;
const NO_CATEGORY = 'none';

type State =
  | { state: 'idle' }
  | { state: 'publishing'; step: string; percent?: number }
  | { state: 'done'; naddr: string }
  | { state: 'error'; message: string };

const WHAT: Record<PackageType, string> = { cursor: 'this cursor', icon: 'these icons', skin: 'this skin', extension: 'this extension' };

/** Where people find each once it's published. */
const WHERE: Record<PackageType, string> = { cursor: 'the App Store', icon: 'the App Store', skin: 'the App Store', extension: 'the Web Browser’s Extensions page' };

/**
 * Publish to Nostr…: an installed cursor theme (kind 34628), icon theme
 * (kind 34642), Media Player skin (kind 34675) or browser extension (a
 * NIP-82 app with a .crx), its files on the user's Blossom servers, signed by
 * the user, for others to find in the App Store, or for an extension the Web
 * Browser's about:extensions (src/lib/themePackages.ts). A window of its own
 * (src/lib/publishPackageWindows.ts), since it's a form that takes a while.
 */
export function PublishThemePackageWindow({ windowId, params }: AppComponentProps) {
  const target = publishTargetFrom(params);
  const title = target ? `Publish ${target.name}` : 'Publish to Nostr';
  useWindowTitle(title);
  useOwnWindowHeader();
  if (!target) {
    return (
      <PanelWindow title={title} icon="/icons/apps/app-store.png" region={WindowDragRegion} controls={<WindowControls />}>
        <PanelNote>Nothing to publish.</PanelNote>
      </PanelWindow>
    );
  }
  return <PublishForm key={String(params?.at)} windowId={windowId} target={target} onView={publishViewFrom(params)} />;
}

function PublishForm({ windowId, target, onView }: { windowId: string; target: PublishTarget; onView?: PublishView }) {
  const { user } = useCurrentUser();
  const deps = usePublishDeps();
  const { refreshPublished } = useThemePackageActions();
  const { open, close } = useWindowActions();
  const { pickFiles } = useFilePicker();
  const formId = useId();
  // What the user published this extension with last time, to start from.
  const [previous] = useState(() =>
    target.type === 'extension' && user
      ? extensionCatalog([user.pubkey]).find((p) => p.identifier === target.id || p.title === target.name) ?? null
      : null,
  );
  const [title, setTitle] = useState(previous?.title ?? target.name);
  const [summary, setSummary] = useState(previous?.description || target.summary || '');
  const [category, setCategory] = useState(previous?.categories.find((c) => EXTENSION_CATEGORIES.some((k) => k.slug === c)) ?? NO_CATEGORY);
  const [shots, setShots] = useState<Shot[]>(() => (previous?.screenshots ?? []).map((url) => ({ key: url, src: url, value: url })));
  const objectUrls = useRef<string[]>([]);
  useEffect(() => () => objectUrls.current.forEach((url) => URL.revokeObjectURL(url)), []);

  const addShots = async () => {
    const fs = getFsBridge();
    const picked = await pickFiles({ title: 'Add screenshots', confirmLabel: 'Add', multiple: true, extensions: Object.keys(SHOT_MIME) }).catch(() => null);
    if (!fs || !picked) return;
    const added: Shot[] = [];
    for (const path of picked.paths.slice(0, MAX_SHOTS - shots.length)) {
      const { data, truncated } = await fs.readFile(path, MAX_SHOT_BYTES).catch(() => ({ data: null, truncated: true }));
      const name = path.split('/').pop() ?? 'screenshot.png';
      const mime = SHOT_MIME[name.split('.').pop()?.toLowerCase() ?? ''];
      if (!data || truncated || !mime) continue;
      const file = new File([data.slice().buffer as ArrayBuffer], name, { type: mime });
      const src = URL.createObjectURL(file);
      objectUrls.current.push(src);
      added.push({ key: src, src, value: file });
    }
    setShots((prev) => [...prev, ...added].slice(0, MAX_SHOTS));
  };
  const [state, setState] = useState<State>({ state: 'idle' });
  const [copied, setCopied] = useState(false);
  const busy = state.state === 'publishing';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!deps || !user || !title.trim() || busy) return;
    try {
      setState({ state: 'publishing', step: 'Starting…' });
      const identifier = await publishThemePackage(
        target.type,
        target.id,
        {
          title: title.trim(),
          summary: summary.trim() || undefined,
          ...(target.type === 'extension'
            ? { category: category === NO_CATEGORY ? undefined : category, screenshots: shots.map((s) => s.value) }
            : {}),
        },
        { ...deps, progress: (step, percent) => setState({ state: 'publishing', step, percent }) },
      );
      refreshPublished(target.type);
      setState({ state: 'done', naddr: packageNaddr({ type: target.type, pubkey: user.pubkey, identifier }) });
    } catch (error) {
      const message = error instanceof AggregateError
        ? `None of your Blossom servers would take it: ${error.errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; ')}`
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
    title: `Publish ${target.name}`,
    icon: '/icons/apps/app-store.png',
    region: WindowDragRegion,
    controls: <WindowControls />,
    onKeyDown,
  };

  if (state.state === 'done') {
    return (
      <PanelWindow
        {...frame}
        footer={
          <>
            <PanelButton
              onClick={() => {
                if (onView) onView.open(state.naddr);
                else open('app-store', { package: state.naddr });
                close(windowId);
              }}
            >
              <Store className="size-4.5" strokeWidth={1.75} aria-hidden />
              {onView?.label ?? 'View in App Store'}
            </PanelButton>
            <PanelButton variant="primary" onClick={() => close(windowId)}>
              Done
            </PanelButton>
          </>
        }
      >
        <PanelHero
          icon={
            <span className="grid size-14 place-items-center rounded-full bg-success/15 text-success">
              <Check className="size-7" aria-hidden />
            </span>
          }
          title={`${title.trim()} is on Nostr`}
          subtitle={`People who follow you find it in ${WHERE[target.type]}, and anyone can get it with this address. Publishing it again updates it.`}
        />
        <PanelGroup label="Address">
          <div className="flex items-center gap-2 px-4 py-3">
            <Input readOnly value={state.naddr} aria-label="Address" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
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
      description={`Shares ${WHAT[target.type]} with people who follow you, in ${WHERE[target.type]}.`}
      footer={
        <>
          <PanelButton disabled={busy} onClick={() => close(windowId)}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form={formId} variant="primary" disabled={busy || !user || !title.trim()}>
            {busy ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Share className="size-4.5" strokeWidth={1.75} aria-hidden />}
            {busy ? 'Publishing…' : 'Publish'}
          </PanelButton>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="flex flex-col gap-4">
        <PanelGroup label="Details">
          <PanelField id={`${formId}-title`} label="Name">
            <Input id={`${formId}-title`} value={title} onChange={(e) => setTitle(e.target.value)} disabled={busy} maxLength={80} autoFocus />
          </PanelField>
          <PanelField id={`${formId}-summary`} label="Description">
            <Textarea
              id={`${formId}-summary`}
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
              disabled={busy}
              maxLength={500}
              rows={3}
              placeholder="Optional"
            />
          </PanelField>
          {target.type === 'extension' && (
            <PanelField id={`${formId}-category`} label="Category">
              <Select value={category} onValueChange={setCategory} disabled={busy}>
                <SelectTrigger id={`${formId}-category`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NO_CATEGORY}>None</SelectItem>
                  {EXTENSION_CATEGORIES.map((c) => (
                    <SelectItem key={c.slug} value={c.slug}>{c.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </PanelField>
          )}
        </PanelGroup>
        {target.type === 'extension' && (
          <PanelGroup heading="Screenshots" note={`Up to ${MAX_SHOTS}, shown on its page. 1280×800 looks best.`}>
            <div className="flex gap-2 overflow-x-auto px-4 py-3">
              {shots.map((shot) => (
                <div key={shot.key} className="relative aspect-[16/10] w-32 shrink-0 overflow-hidden rounded-lg bg-muted">
                  <img src={shot.src} alt="" referrerPolicy="no-referrer" className="size-full object-cover" />
                  <button
                    type="button"
                    onClick={() => setShots((prev) => prev.filter((s) => s.key !== shot.key))}
                    disabled={busy}
                    aria-label="Remove screenshot"
                    className="absolute top-1 right-1 grid size-6 place-items-center rounded-full bg-background/90 text-foreground shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                  >
                    <X className="size-3.5" aria-hidden />
                  </button>
                </div>
              ))}
              {shots.length < MAX_SHOTS && (
                <button
                  type="button"
                  onClick={() => void addShots()}
                  disabled={busy}
                  className="grid aspect-[16/10] w-32 shrink-0 place-items-center rounded-lg bg-foreground/[0.04] text-muted-foreground outline-none hover:bg-foreground/[0.07] focus-visible:ring-2 focus-visible:ring-ring/60"
                >
                  <span className="flex flex-col items-center gap-1 text-xs">
                    <ImagePlus className="size-5" aria-hidden />
                    Add
                  </span>
                </button>
              )}
            </div>
          </PanelGroup>
        )}
        {busy && (
          <div className="space-y-2 px-1" aria-live="polite">
            <Progress value={state.percent ?? 0} />
            <p className="text-sm text-muted-foreground">{state.step}</p>
          </div>
        )}
        {!user && <PanelNote>Sign in to publish.</PanelNote>}
        {state.state === 'error' && <PanelError>{state.message}</PanelError>}
      </form>
    </PanelWindow>
  );
}

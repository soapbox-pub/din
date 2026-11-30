import { useEffect, useState, type KeyboardEvent } from 'react';
import { Check, Loader2, MoreHorizontal, Pencil, Plus, Radio, Trash2 } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { cleanCaptureError, type CaptureBridge, type Destination, type DestinationService } from '@/lib/capture';
import { cn } from '@/lib/utils';
import { useDin, useWindowTitle } from '@/sdk/react';
import { useParentLine } from '@/shared/childWindows';
import { windowLaunch } from '@/shared/launch';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import type { GoLiveToStudio, StudioToGoLive } from './goLiveLine';
import { Segmented } from './Segmented';

interface Service {
  name: string;
  /** Its ingest server, when it's the same for everyone. */
  server: string;
  /** Where to find the key (and the server, when it isn't fixed). */
  help: string;
  color: string;
}

const SERVICES: Record<DestinationService, Service> = {
  youtube: {
    name: 'YouTube',
    server: 'rtmp://a.rtmp.youtube.com/live2',
    help: 'In YouTube Studio, choose Create › Go live › Stream, and copy the stream key.',
    color: 'bg-red-600',
  },
  twitch: {
    name: 'Twitch',
    server: 'rtmp://live.twitch.tv/app',
    help: 'In Twitch’s Creator Dashboard, open Settings › Stream and copy the primary stream key.',
    color: 'bg-violet-600',
  },
  kick: {
    name: 'Kick',
    server: '',
    help: 'In Kick’s Dashboard, open Settings › Stream URL & Key, and copy both.',
    color: 'bg-lime-500',
  },
  custom: {
    name: 'Custom',
    server: '',
    help: 'Any service that takes RTMP: paste its server address and stream key.',
    color: 'bg-neutral-500',
  },
};

function ServiceBadge({ service }: { service: DestinationService }) {
  return (
    <span aria-hidden className={cn('grid size-8 shrink-0 place-items-center rounded-lg text-sm font-bold text-white', SERVICES[service].color)}>
      {SERVICES[service].name[0]}
    </span>
  );
}

function hostOf(server: string): string {
  try {
    return new URL(server).host;
  } catch {
    return server;
  }
}

/** Adding or changing a destination. */
function DestinationForm({
  capture,
  editing,
  onSaved,
  onCancel,
}: {
  capture: CaptureBridge;
  editing: Destination | null;
  onSaved: (destination: Destination) => void;
  onCancel: () => void;
}) {
  const [service, setService] = useState<DestinationService>(editing?.service ?? 'youtube');
  const [server, setServer] = useState(editing?.server ?? SERVICES.youtube.server);
  const [key, setKey] = useState('');
  const [name, setName] = useState(editing?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fixed = SERVICES[service].server !== '';

  const choose = (next: DestinationService) => {
    setService(next);
    setServer(SERVICES[next].server);
    setError(null);
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const saved = await capture.saveDestination({
        id: editing?.id,
        service,
        name: name.trim() || SERVICES[service].name,
        server: server.trim(),
        key: key.trim() || undefined,
      });
      onSaved(saved);
    } catch (e) {
      setError(cleanCaptureError(e));
    } finally {
      setSaving(false);
    }
  };

  const needsKey = service !== 'custom' && !editing?.hasKey;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Segmented
        label="Service"
        value={service}
        onChange={choose}
        segments={(Object.keys(SERVICES) as DestinationService[]).map((s) => ({ value: s, label: SERVICES[s].name }))}
        className="self-start"
      />
      <PanelGroup label="Place to stream" note={SERVICES[service].help}>
        {!fixed && (
          <PanelField id="studio-server" label="Server">
            <Input id="studio-server" value={server} onChange={(e) => setServer(e.target.value)} placeholder="rtmps://…" autoComplete="off" spellCheck={false} />
          </PanelField>
        )}
        <PanelField
          id="studio-key"
          label="Stream key"
          hint={`Kept on this computer in your keyring, and only ever sent to ${SERVICES[service].name === 'Custom' ? 'that server' : SERVICES[service].name}.`}
        >
          <Input
            id="studio-key"
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder={editing?.hasKey ? 'Saved; paste a new one to change it' : 'Paste the stream key'}
            autoComplete="off"
            spellCheck={false}
            autoFocus
          />
        </PanelField>
        {service === 'custom' && (
          <PanelField id="studio-name" label="Name">
            <Input id="studio-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="zap.stream, Restream…" />
          </PanelField>
        )}
      </PanelGroup>
      {error && <PanelError>{error}</PanelError>}
      <div className="flex justify-end gap-2">
        <PanelButton onClick={onCancel}>Cancel</PanelButton>
        <PanelButton type="submit" variant="primary" disabled={saving || !server.trim() || (needsKey && !key.trim())}>
          {saving && <Loader2 className="size-4.5 animate-spin" aria-hidden />}
          {editing ? 'Save' : 'Add'}
        </PanelButton>
      </div>
    </form>
  );
}

function DestinationRow({
  destination,
  selected,
  onSelect,
  onEdit,
  onRemove,
}: {
  destination: Destination;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onRemove: () => void;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="radio"
          aria-checked={selected}
          tabIndex={0}
          onClick={onSelect}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              onSelect();
            }
          }}
          className={cn(
            'group flex cursor-default items-center gap-3 rounded-xl p-3 outline-none hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/60',
            selected && 'bg-selected',
          )}
        >
          <ServiceBadge service={destination.service} />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{destination.name}</p>
            <p className="truncate text-xs text-muted-foreground">{destination.hasKey || destination.service === 'custom' ? hostOf(destination.server) : 'No stream key yet'}</p>
          </div>
          {selected && <Check className="size-4.5 text-ink-accent" strokeWidth={1.75} aria-hidden />}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`More for ${destination.name}`}
                onClick={(e) => e.stopPropagation()}
                className="grid size-7 place-items-center rounded-full text-muted-foreground opacity-0 outline-none group-hover:opacity-100 hover:bg-foreground/[0.07] focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/60 data-[state=open]:opacity-100"
              >
                <MoreHorizontal className="size-4.5" strokeWidth={1.75} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={onEdit}>
                <Pencil className="size-4.5" strokeWidth={1.75} aria-hidden />
                Edit
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={onRemove}>
                <Trash2 className="size-4.5" strokeWidth={1.75} aria-hidden />
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={onEdit}>
          <Pencil className="size-4.5" strokeWidth={1.75} aria-hidden />
          Edit
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={onRemove}>
          <Trash2 className="size-4.5" strokeWidth={1.75} aria-hidden />
          Remove
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * Go Live, in a window of its own beside Studio (`window: 'go-live'`, see
 * goLiveLine.ts): where to stream, the places to stream kept and changed
 * here, and Go Live, which Studio does with its picture and microphone and
 * which closes this once the stream's under way.
 */
export function GoLiveWindow() {
  const din = useDin();
  const capture = din.system.capture;
  const [params] = useState(() => windowLaunch().params);
  const [studio, setStudio] = useState<Extract<StudioToGoLive, { type: 'state' }> | null>(null);
  const [destinations, setDestinations] = useState<Destination[] | null>(null);
  const [form, setForm] = useState<{ editing: Destination | null } | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const line = useParentLine<GoLiveToStudio, StudioToGoLive>(params, (message) => {
    if (message.type === 'state') setStudio(message);
    else if (message.type === 'went') window.close();
    else {
      setStarting(false);
      setError(message.error);
    }
  });
  useEffect(() => line.post({ type: 'ready' }), [line]);

  useEffect(() => {
    if (!capture) return;
    let live = true;
    capture.destinations().then((list) => live && setDestinations(list), () => live && setDestinations([]));
    return () => {
      live = false;
    };
  }, [capture]);

  const list = destinations ?? [];
  const chosen = list.find((d) => d.id === studio?.selected) ?? list[0];
  const showForm = form !== null || (destinations !== null && list.length === 0);
  const title = showForm ? (form?.editing ? `Edit ${form.editing.name}` : 'Add a Place to Stream') : 'Go Live';
  useWindowTitle(title);

  const select = (id: string) => {
    setStudio((s) => s && { ...s, selected: id });
    line.post({ type: 'select', destination: id });
  };

  const go = () => {
    if (!chosen) return;
    setStarting(true);
    setError(null);
    select(chosen.id);
    line.post({ type: 'go', destination: chosen.id });
  };

  const remove = async (d: Destination) => {
    await capture?.removeDestination(d.id).catch(() => {});
    setDestinations((all) => (all ?? []).filter((x) => x.id !== d.id));
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || starting) return;
    e.preventDefault();
    if (form !== null && list.length > 0) setForm(null);
    else window.close();
  };

  const description = showForm ? 'Studio streams what you see in its picture, with your microphone.' : 'Stream what you see in Studio’s picture, with your microphone.';

  if (!capture || !line.connected) {
    return (
      <PanelWindow title="Go Live" icon="/icons/apps/studio.png" footer={<PanelButton onClick={() => window.close()}>Close</PanelButton>}>
        <PanelNote>{capture ? 'Open Go Live from Studio’s window.' : 'Going live isn’t available here.'}</PanelNote>
      </PanelWindow>
    );
  }

  return (
    <PanelWindow
      title={title}
      icon="/icons/apps/studio.png"
      description={description}
      onKeyDown={onKeyDown}
      pageKey={showForm ? 'form' : 'list'}
      footer={
        !showForm &&
        destinations !== null && (
          <>
            <PanelButton onClick={() => window.close()}>Cancel</PanelButton>
            <PanelButton
              onClick={go}
              disabled={!chosen || starting || (!chosen.hasKey && chosen.service !== 'custom')}
              className="border-transparent bg-red-600 text-white hover:bg-red-700"
            >
              {starting ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <Radio className="size-4.5" strokeWidth={1.75} aria-hidden />}
              Go Live{chosen ? ` on ${chosen.name}` : ''}
            </PanelButton>
          </>
        )
      }
    >
      {destinations === null ? (
        <div className="grid h-24 place-items-center">
          <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading" />
        </div>
      ) : showForm ? (
        <DestinationForm
          key={form?.editing?.id ?? 'new'}
          capture={capture}
          editing={form?.editing ?? null}
          onCancel={list.length > 0 ? () => setForm(null) : () => window.close()}
          onSaved={(saved) => {
            setDestinations((all) => {
              const rest = (all ?? []).filter((d) => d.id !== saved.id);
              return [...rest, saved];
            });
            select(saved.id);
            setForm(null);
          }}
        />
      ) : (
        <>
          <PanelGroup heading="Where to stream">
            <div role="radiogroup" aria-label="Destination" className="flex flex-col gap-0.5 p-1.5">
              {list.map((d) => (
                <DestinationRow
                  key={d.id}
                  destination={d}
                  selected={d.id === chosen?.id}
                  onSelect={() => select(d.id)}
                  onEdit={() => setForm({ editing: d })}
                  onRemove={() => void remove(d)}
                />
              ))}
            </div>
          </PanelGroup>
          <div>
            <PanelButton size="sm" onClick={() => setForm({ editing: null })}>
              <Plus className="size-4" strokeWidth={1.75} aria-hidden />
              Add a Place to Stream
            </PanelButton>
          </div>
          <PanelGroup label="Recording">
            <PanelRow
              label="Save a take of the stream too"
              detail={studio?.recording ? 'A take is already being recorded.' : undefined}
              htmlFor="studio-record-live"
            >
              <Switch
                id="studio-record-live"
                checked={!!studio?.recordWhileLive && !studio.recording}
                disabled={!studio || studio.recording}
                onCheckedChange={(on) => {
                  setStudio((s) => s && { ...s, recordWhileLive: on });
                  line.post({ type: 'recordWhileLive', on });
                }}
              />
            </PanelRow>
          </PanelGroup>
          {error && <PanelError>{error}</PanelError>}
        </>
      )}
    </PanelWindow>
  );
}

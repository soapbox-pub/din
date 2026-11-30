import { useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cleanServersError, serverNameProblem, type ServersStatus } from '@/lib/servers';
import { SegmentedControl } from '@/shared/appChrome';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { appLink } from '@/shared/launch';
import { useBridge } from './bridge';
import { announce } from './windows';

type Mode = 'describe' | 'image' | 'compose';

const COMPOSE_EXAMPLE = `services:
  web:
    image: docker.io/library/nginx:alpine
    restart: unless-stopped
    ports: ["8080:80"]
    volumes: ["./data/site:/usr/share/nginx/html:ro"]
`;

/** A new server: described to the Assistant, one image, or a compose file. */
export function NewServerWindow({ status }: { status: ServersStatus }) {
  const bridge = useBridge()!;
  const [mode, setMode] = useState<Mode>('describe');
  const [request, setRequest] = useState('');
  const [name, setName] = useState('');
  const [image, setImage] = useState('');
  const [port, setPort] = useState('');
  const [keep, setKeep] = useState('');
  const [compose, setCompose] = useState(COMPOSE_EXAMPLE);
  const [autostart, setAutostart] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const askAssistant = () => {
    const nonce = Date.now();
    void window.open(appLink('assistant', { intent: 'servers.new', directory: status.dir, prompt: request.trim(), title: 'Servers', nonce, intentNonce: nonce }));
    window.close();
  };

  const create = async () => {
    setError(null);
    let server: Parameters<typeof bridge.create>[0];
    if (mode === 'image') {
      const p = port.trim() ? Number(port) : undefined;
      if (p !== undefined && (!Number.isInteger(p) || p < 1 || p > 65535)) return setError('The port is a number from 1 to 65535.');
      const volumes = keep.split(',').map((v) => v.trim()).filter(Boolean);
      server = { name, image: image.trim(), port: p, volumes, autostart };
    } else {
      server = { name, compose, autostart };
    }
    const problem = serverNameProblem(name);
    if (problem) return setError(problem);
    setSaving(true);
    try {
      const made = await bridge.create(server);
      announce({ type: 'created', id: made.id });
      window.close();
    } catch (err) {
      setError(cleanServersError(err));
      setSaving(false);
    }
  };

  const ready = mode === 'describe' ? request.trim().length > 0 : name.trim().length > 0 && (mode === 'image' ? image.trim().length > 0 : compose.trim().length > 0);

  return (
    <PanelWindow
      title="New Server"
      icon="/icons/apps/servers.png"
      footer={
        <>
          <PanelButton onClick={() => window.close()}>Cancel</PanelButton>
          {mode === 'describe' ? (
            <PanelButton variant="primary" disabled={!ready} onClick={askAssistant}>
              <Sparkles aria-hidden />
              Ask the Assistant
            </PanelButton>
          ) : (
            <PanelButton variant="primary" disabled={!ready || saving} onClick={() => void create()}>
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              Create and Start
            </PanelButton>
          )}
        </>
      }
    >
      <SegmentedControl
        label="How to make it"
        size="md"
        value={mode}
        onValueChange={(m) => {
          setMode(m);
          setError(null);
        }}
        options={[
          { value: 'describe', label: 'Describe It' },
          { value: 'image', label: 'One Image' },
          { value: 'compose', label: 'Compose File' },
        ]}
        className="self-center"
      />

      {mode === 'describe' ? (
        <PanelGroup note="The Assistant picks the software, writes its compose file, starts it, and tells you its address.">
          <PanelField id="request" label="What should it be?">
            <Textarea
              id="request"
              autoFocus
              rows={6}
              className="min-h-40"
              value={request}
              onChange={(e) => setRequest(e.target.value)}
              placeholder="A Jellyfin media server for the movies in ~/Videos"
            />
          </PanelField>
        </PanelGroup>
      ) : (
        <>
          <PanelGroup>
            <PanelField id="name" label="Name" hint="It’s the server’s folder in Servers.">
              <Input id="name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={mode === 'image' ? 'Jellyfin' : 'My Website'} maxLength={64} />
            </PanelField>
          </PanelGroup>
          {mode === 'image' ? (
            <PanelGroup heading="Image">
              <PanelField id="image" label="Image" hint="From Docker Hub, GitHub’s registry or any other.">
                <Input id="image" value={image} onChange={(e) => setImage(e.target.value)} placeholder="docker.io/jellyfin/jellyfin:latest" spellCheck={false} className="font-mono" />
              </PanelField>
              <PanelField id="port" label="Port it serves on" hint="Inside its container, as its documentation says. Din publishes it on a free port here.">
                <Input id="port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} placeholder="8096" className="w-32 font-mono" />
              </PanelField>
              <PanelField id="keep" label="Folders to keep" hint="Paths in the container whose files are kept in the server’s data folder, by commas.">
                <Input id="keep" value={keep} onChange={(e) => setKeep(e.target.value)} placeholder="/config, /cache" spellCheck={false} className="font-mono" />
              </PanelField>
            </PanelGroup>
          ) : (
            <PanelGroup note="Paths in it are from the server’s own folder. The ports it publishes are how it’s reached, kept to this computer until you choose otherwise.">
              <PanelField id="compose" label="compose.yaml">
                <Textarea id="compose" rows={12} value={compose} onChange={(e) => setCompose(e.target.value)} spellCheck={false} className="min-h-64 font-mono text-xs" />
              </PanelField>
            </PanelGroup>
          )}
          <PanelGroup>
            <PanelRow label="Start when the computer starts" htmlFor="autostart">
              <Switch id="autostart" checked={autostart} onCheckedChange={setAutostart} />
            </PanelRow>
          </PanelGroup>
        </>
      )}

      {error && <PanelError>{error}</PanelError>}
    </PanelWindow>
  );
}

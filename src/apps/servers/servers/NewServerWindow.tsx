import { useState } from 'react';
import { Loader2, Sparkles } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { cleanServersError, type ServersStatus } from '@/lib/servers';
import { FormWindow, PillButton, SegmentedControl } from '@/shared/appChrome';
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

/** `web:8080`, `web:8080/admin`, or nothing. */
function parseEntry(text: string, web: boolean) {
  const t = text.trim();
  if (!t) return { entry: undefined };
  const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*):(\d{1,5})(\/.*)?$/.exec(t);
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) return { error: 'Its way in is a service and the port it serves on, like web:8080.' };
  return { entry: { service: m[1], port: Number(m[2]), web, ...(m[3] && m[3] !== '/' ? { path: m[3] } : {}) } };
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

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
  const [entry, setEntry] = useState('');
  const [web, setWeb] = useState(true);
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
      server = { name, image: image.trim(), port: p, web, volumes, autostart };
    } else {
      const parsed = parseEntry(entry, web);
      if ('error' in parsed) return setError(parsed.error ?? null);
      server = { name, compose, entry: parsed.entry, autostart };
    }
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
    <FormWindow
      title="New Server"
      footer={
        <>
          <PillButton onClick={() => window.close()}>Cancel</PillButton>
          {mode === 'describe' ? (
            <PillButton variant="primary" disabled={!ready} onClick={askAssistant}>
              <Sparkles aria-hidden />
              Ask the Assistant
            </PillButton>
          ) : (
            <PillButton variant="primary" disabled={!ready || saving} onClick={() => void create()}>
              {saving && <Loader2 className="animate-spin" aria-hidden />}
              Create and Start
            </PillButton>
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
        <Field id="request" label="What should it be?" hint="The Assistant picks the software, writes its compose file, starts it, and tells you its address.">
          <Textarea
            id="request"
            autoFocus
            rows={6}
            className="min-h-40"
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            placeholder="A Jellyfin media server for the movies in ~/Videos"
          />
        </Field>
      ) : (
        <>
          <Field id="name" label="Name">
            <Input id="name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={mode === 'image' ? 'Jellyfin' : 'My Website'} maxLength={64} />
          </Field>
          {mode === 'image' ? (
            <>
              <Field id="image" label="Image" hint="From Docker Hub, GitHub’s registry or any other.">
                <Input id="image" value={image} onChange={(e) => setImage(e.target.value)} placeholder="docker.io/jellyfin/jellyfin:latest" spellCheck={false} className="font-mono" />
              </Field>
              <Field id="port" label="Port it serves on" hint="Inside its container, as its documentation says. Din gives it a port on this computer.">
                <Input id="port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} placeholder="8096" className="w-32 font-mono" />
              </Field>
              <Field id="keep" label="Folders to keep" hint="Paths in the container whose files are kept in the server’s data folder, by commas.">
                <Input id="keep" value={keep} onChange={(e) => setKeep(e.target.value)} placeholder="/config, /cache" spellCheck={false} className="font-mono" />
              </Field>
            </>
          ) : (
            <>
              <Field id="compose" label="compose.yaml" hint="Paths in it are from the server’s own folder. Ports are kept to this computer until you choose otherwise.">
                <Textarea id="compose" rows={12} value={compose} onChange={(e) => setCompose(e.target.value)} spellCheck={false} className="min-h-64 font-mono text-xs" />
              </Field>
              <Field id="entry" label="Way in" hint="The service and port people use, like web:80. Left empty, it’s the first port the file publishes.">
                <Input id="entry" value={entry} onChange={(e) => setEntry(e.target.value)} placeholder="web:80" spellCheck={false} className="w-48 font-mono" />
              </Field>
            </>
          )}
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={web} onCheckedChange={setWeb} />
            It’s a web page
          </label>
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={autostart} onCheckedChange={setAutostart} />
            Start when the computer starts
          </label>
        </>
      )}

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm whitespace-pre-wrap text-destructive">
          {error}
        </p>
      )}
    </FormWindow>
  );
}

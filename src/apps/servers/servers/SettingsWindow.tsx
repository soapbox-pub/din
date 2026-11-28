import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import { cleanServersError, type ServerInfo } from '@/lib/servers';
import { FormWindow, PillButton } from '@/shared/appChrome';
import { useBridge } from './bridge';

/** What server.json says of a server: its name, description, way in, and whether it starts with the computer. */
export function SettingsWindow({ server }: { server: ServerInfo }) {
  const bridge = useBridge()!;
  const { config } = server;
  const [name, setName] = useState(config.name);
  const [description, setDescription] = useState(config.description);
  const [service, setService] = useState(config.entry?.service ?? server.services[0] ?? '');
  const [port, setPort] = useState(config.entry ? String(config.entry.port) : '');
  const [path, setPath] = useState(config.entry?.path ?? '');
  const [web, setWeb] = useState(config.entry?.web ?? true);
  const [autostart, setAutostart] = useState(config.autostart);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setError(null);
    let entry: ServerInfo['config']['entry'] = null;
    if (port.trim()) {
      const p = Number(port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return setError('The port is a number from 1 to 65535.');
      if (path && !path.startsWith('/')) return setError('A path starts with /.');
      // The same port keeps the one Din picked for it on this computer.
      const hostPort = config.entry && config.entry.service === service && config.entry.port === p ? config.entry.hostPort : undefined;
      entry = { service, port: p, web, ...(hostPort ? { hostPort } : {}), ...(path && path !== '/' ? { path } : {}) };
    }
    setSaving(true);
    try {
      await bridge.configure(server.id, { name, description, autostart, entry });
      window.close();
    } catch (err) {
      setError(cleanServersError(err));
      setSaving(false);
    }
  };

  return (
    <FormWindow
      title={`${config.name} Settings`}
      footer={
        <>
          <PillButton onClick={() => window.close()}>Cancel</PillButton>
          <PillButton variant="primary" disabled={saving || !name.trim()} onClick={() => void save()}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            Save
          </PillButton>
        </>
      }
    >
      <div className="space-y-1.5">
        <Label htmlFor="name">Name</Label>
        <Input id="name" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="description">Description</Label>
        <Input id="description" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="What it’s for" />
      </div>

      <fieldset className="space-y-3 rounded-xl bg-card p-4 clay">
        <legend className="sr-only">Way in</legend>
        <p className="text-sm font-semibold">Way in</p>
        <p className="text-xs text-muted-foreground">The service and port people use. Leave the port empty for none.</p>
        <div className="flex flex-wrap gap-3">
          <div className="space-y-1.5">
            <Label htmlFor="service">Service</Label>
            <NativeSelect id="service" value={service} onChange={(e) => setService(e.target.value)}>
              {server.services.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="port">Port in its container</Label>
            <Input id="port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} className="w-32 font-mono" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="path">Page</Label>
            <Input id="path" value={path} onChange={(e) => setPath(e.target.value)} placeholder="/" className="w-40 font-mono" disabled={!web} />
          </div>
        </div>
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={web} onCheckedChange={setWeb} />
          It’s a web page
        </label>
      </fieldset>

      <label className="flex items-center gap-3 text-sm">
        <Switch checked={autostart} onCheckedChange={setAutostart} />
        Start when the computer starts
      </label>

      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-sm whitespace-pre-wrap text-destructive">
          {error}
        </p>
      )}
    </FormWindow>
  );
}

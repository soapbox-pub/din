import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { cleanServersError, type ServerInfo } from '@/lib/servers';
import { FormWindow, PillButton } from '@/shared/appChrome';
import { isUp, useBridge, useServerCompose } from './bridge';

/** A server's compose file, to change: checked as docker-compose reads it before it's saved. */
export function ComposeWindow({ server }: { server: ServerInfo }) {
  const bridge = useBridge()!;
  const { data: original, isLoading } = useServerCompose(server.id);
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = text ?? original ?? '';

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await bridge.saveCompose(server.id, value);
      window.close();
    } catch (err) {
      setError(cleanServersError(err));
      setSaving(false);
    }
  };

  return (
    <FormWindow
      title={`${server.config.name}: compose.yaml`}
      description={isUp(server) ? 'Saving it brings the server up again with what changed.' : 'It’s used the next time the server starts.'}
      className="flex-1"
      footer={
        <>
          <PillButton onClick={() => window.close()}>Cancel</PillButton>
          <PillButton variant="primary" disabled={saving || text === null || text === original} onClick={() => void save()}>
            {saving && <Loader2 className="animate-spin" aria-hidden />}
            Save
          </PillButton>
        </>
      }
    >
      {isLoading ? (
        <Skeleton className="h-96 w-full rounded-xl" />
      ) : (
        <Textarea
          aria-label="compose.yaml"
          autoFocus
          value={value}
          onChange={(e) => setText(e.target.value)}
          spellCheck={false}
          className="min-h-96 flex-1 resize-none font-mono text-xs leading-relaxed"
        />
      )}
      {error && (
        <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 font-mono text-xs whitespace-pre-wrap text-destructive">
          {error}
        </p>
      )}
    </FormWindow>
  );
}

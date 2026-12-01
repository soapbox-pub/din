import { useState } from 'react';
import { Loader2, RefreshCw, Store, Trash2 } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Input } from '@/components/ui/input';
import { cleanServersError, type StoreInfo } from '@/lib/servers';
import { ToolButton } from '@/shared/appChrome';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { useBridge } from './bridge';
import { announce } from './windows';

function storeDetail(s: StoreInfo): string {
  if (s.error) return s.error;
  if (s.fetching) return 'Fetching…';
  if (!s.fetchedAt) return 'Not fetched yet';
  return `${s.apps.toLocaleString()} apps · checked ${new Date(s.fetchedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
}

/**
 * The app stores servers come from: a list of git repositories in Umbrel's
 * format, over https or nostr://, Umbrel's alone to begin with. Any can be
 * removed, Umbrel's too, and added again by its address.
 */
export function StoresWindow() {
  const bridge = useBridge()!;
  const queryClient = useQueryClient();
  const { data: stores } = useQuery({ queryKey: ['servers', 'stores'], queryFn: () => bridge.stores(), refetchInterval: 3_000 });
  const [url, setUrl] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  const after = (list: StoreInfo[]) => {
    queryClient.setQueryData(['servers', 'stores'], list);
    announce({ type: 'stores' });
  };

  const add = async () => {
    setError(null);
    setWorking('add');
    try {
      after(await bridge.addStore(url.trim()));
      setUrl('');
    } catch (err) {
      setError(cleanServersError(err));
    } finally {
      setWorking(null);
    }
  };

  const remove = async (store: StoreInfo) => {
    setError(null);
    setWorking(store.url);
    try {
      after(await bridge.removeStore(store.url));
    } catch (err) {
      setError(cleanServersError(err));
    } finally {
      setWorking(null);
    }
  };

  const refresh = async () => {
    setError(null);
    setWorking('refresh');
    try {
      const catalog = await bridge.catalog(true);
      after(catalog.stores);
    } catch (err) {
      setError(cleanServersError(err));
    } finally {
      setWorking(null);
    }
  };

  return (
    <PanelWindow
      title="App Stores"
      icon="/icons/apps/servers.png"
      description="Servers are Umbrel apps, installed from these stores: git repositories in Umbrel’s app store format, added by their https:// or nostr:// addresses."
    >
      <PanelGroup heading="Stores" note={stores && !stores.length ? 'No stores: Discover has no apps until you add one.' : undefined}>
        {(stores ?? []).map((s) => (
          <PanelRow key={s.url} icon={Store} label={s.name} detail={<span className="block"><span className="block truncate font-mono">{s.url}</span>{storeDetail(s)}</span>}>
            <ToolButton label={`Remove ${s.name}`} size="sm" onClick={() => void remove(s)} disabled={!!working}>
              {working === s.url ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" strokeWidth={1.75} />}
            </ToolButton>
          </PanelRow>
        ))}
        <PanelRow label="Check the stores for new apps and updates">
          <PanelButton size="sm" onClick={() => void refresh()} disabled={!!working}>
            {working === 'refresh' ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
            Check Now
          </PanelButton>
        </PanelRow>
      </PanelGroup>

      <PanelGroup heading="Add a Store" note="Its apps are installed with the same checks as any server’s: their scripts run in a sandbox, and anything one asks for beyond its own folder waits for your approval. Add only stores you trust.">
        <PanelField id="store-url" label="Address" hint="Like https://github.com/getumbrel/umbrel-apps.git (Umbrel’s), or nostr://npub…/relay.ngit.dev/repo">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (url.trim()) void add();
            }}
          >
            <Input id="store-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https:// or nostr://" spellCheck={false} autoComplete="off" className="flex-1 font-mono" />
            <PanelButton type="submit" variant="primary" disabled={!url.trim() || !!working}>
              {working === 'add' && <Loader2 className="animate-spin" aria-hidden />}
              Add
            </PanelButton>
          </form>
        </PanelField>
      </PanelGroup>

      {error && <PanelError onDismiss={() => setError(null)}>{error}</PanelError>}
    </PanelWindow>
  );
}

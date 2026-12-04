import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { useNostr } from '@nostrify/react';
import { useQueryClient } from '@tanstack/react-query';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWindowActions, useWindowStore } from '@/contexts/WindowManagerContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import { liveValue } from '@/lib/session/context';
import { afterFirstPaint, startSessionServices } from '@/lib/session/services';

const SessionHosts = lazy(() => import('./SessionHosts'));

/**
 * The desktop session's background work, none of it parsed or run before
 * Din's first frame has painted: the services in src/lib/session/services/
 * (plain TypeScript, handed the session's contexts from here) and the
 * hosts that still draw with React (SessionHosts), each in a chunk of its
 * own.
 */
export function SessionServices() {
  const windows = useWindowStore();
  const actions = useWindowActions();
  const appContext = useAppContext();
  const apps = useInstalledApps();
  const { nostr } = useNostr();
  const openUrl = useOpenUrl();
  const queryClient = useQueryClient();

  const [live] = useState(() => ({
    appContext: liveValue(appContext),
    apps: liveValue(apps),
    nostr: liveValue(nostr),
    openUrl: liveValue(openUrl),
  }));
  useLayoutEffect(() => {
    live.appContext.set(appContext);
    live.apps.set(apps);
    live.nostr.set(nostr);
    live.openUrl.set(openUrl);
  }, [live, appContext, apps, nostr, openUrl]);

  const [painted, setPainted] = useState(false);
  useEffect(() => afterFirstPaint(() => setPainted(true)), []);
  useEffect(() => {
    if (!painted) return;
    return startSessionServices({
      windows,
      actions,
      appContext: live.appContext,
      apps: live.apps,
      nostr: live.nostr,
      openUrl: (url) => live.openUrl.get()(url),
      queryClient,
    });
  }, [painted, windows, actions, live, queryClient]);

  return painted && (
    <Suspense fallback={null}>
      <SessionHosts />
    </Suspense>
  );
}

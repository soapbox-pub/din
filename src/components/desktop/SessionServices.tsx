import { lazy, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { useNostr } from '@nostrify/react';
import { useQueryClient } from '@tanstack/react-query';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWindowActions, useWindowStore } from '@/contexts/WindowManagerContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import type { WindowActions } from '@/hooks/useWindows';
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

  const [live] = useState(() => {
    const currentActions = liveValue(actions);
    return {
      appContext: liveValue(appContext),
      apps: liveValue(apps),
      nostr: liveValue(nostr),
      openUrl: liveValue(openUrl),
      actions: currentActions,
      // The services start once a session and hold the actions throughout:
      // these call whatever the actions are now, so were they ever to
      // change, the services would keep running rather than restart (which
      // ends every `din` launch's window and resets the print queue).
      sessionActions: new Proxy({} as WindowActions, {
        get: (_target, name) => currentActions.get()[name as keyof WindowActions],
      }),
    };
  });
  useLayoutEffect(() => {
    live.appContext.set(appContext);
    live.apps.set(apps);
    live.nostr.set(nostr);
    live.openUrl.set(openUrl);
    live.actions.set(actions);
  }, [live, appContext, apps, nostr, openUrl, actions]);

  const [painted, setPainted] = useState(false);
  useEffect(() => afterFirstPaint(() => setPainted(true)), []);
  useEffect(() => {
    if (!painted) return;
    return startSessionServices({
      windows,
      actions: live.sessionActions,
      appContext: live.appContext,
      apps: live.apps,
      nostr: live.nostr,
      openUrl: (url) => live.openUrl.get()(url),
      queryClient,
    });
  }, [painted, windows, live, queryClient]);

  return painted && (
    <Suspense fallback={null}>
      <SessionHosts />
    </Suspense>
  );
}

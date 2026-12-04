import { watch, type SessionContext } from '@/lib/session/context';
import {
  addLaunchedApp,
  getLaunchBridge,
  launchedApp,
  launchedApps,
  parseLaunchRequest,
  removeLaunchedApp,
} from '@/lib/launchedApps';
import { windowById } from '@/lib/windowStore';

/**
 * Opens a window for each app the `din` command launches
 * (electron/din-launch.mts), closes it when the command goes, and tells main
 * when it closed and when the app has no windows left.
 */
export default function launch(ctx: SessionContext): () => void {
  const bridge = getLaunchBridge();
  if (!bridge) return () => {};
  /** Each launch's window and app, by launch id; `seen` once the window is in the list. */
  const launches = new Map<string, { windowId: string; appId: string; seen: boolean }>();

  const offOpen = bridge.onOpen((raw) => {
    const request = parseLaunchRequest(raw);
    if (!request) return;
    if (ctx.apps.get().getApp(request.appId) && !launchedApp(request.appId)) {
      void bridge.opened(request.launchId, `din://${request.appId} belongs to an app on this desktop`);
      return;
    }
    addLaunchedApp(request);
    const windowId = ctx.actions.open(request.appId, request.paths.length > 0 ? { paths: request.paths } : undefined);
    if (!windowId) {
      void bridge.opened(request.launchId, 'Din couldn’t open a window for it');
      return;
    }
    // The store told of the new window while opening it, before it was
    // listed here, so whether it's in the list yet is read now.
    const seen = windowById(ctx.windows.get().windows, windowId) !== undefined;
    launches.set(request.launchId, { windowId, appId: request.appId, seen });
    void bridge.opened(request.launchId, null);
  });
  const offClose = bridge.onClose((launchId) => {
    const launch = launches.get(launchId);
    if (launch) ctx.actions.close(launch.windowId);
  });

  const stopWatch = watch(
    ctx.windows,
    (session) => session.windows,
    (windows) => {
      for (const [launchId, launch] of launches) {
        // Opened but not listed yet: this list is older than the window.
        if (windowById(windows, launch.windowId)) {
          if (!launch.seen) launches.set(launchId, { ...launch, seen: true });
        } else if (launch.seen) {
          launches.delete(launchId);
          void bridge.ended(launchId);
        }
      }
      const held = new Set(windows.map((w) => w.appId));
      for (const launch of launches.values()) held.add(launch.appId);
      for (const app of launchedApps()) {
        if (held.has(app.appId)) continue;
        void bridge.release(app.appId);
        removeLaunchedApp(app.appId);
      }
    },
  );

  return () => {
    stopWatch();
    offOpen();
    offClose();
    // Signed out: every window is gone, and the commands should hear so.
    for (const launchId of launches.keys()) void bridge.ended(launchId);
    launches.clear();
    for (const app of launchedApps()) {
      void bridge.release(app.appId);
      removeLaunchedApp(app.appId);
    }
  };
}

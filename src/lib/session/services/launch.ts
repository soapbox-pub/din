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
  let listening = true;
  /** Launch ids handled: one sent once this listens can also be among the held ones asked for below. */
  const handled = new Set<string>();

  const open = (raw: unknown) => {
    const request = parseLaunchRequest(raw);
    if (!listening || !request || handled.has(request.launchId)) return;
    handled.add(request.launchId);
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
  };
  const offOpen = bridge.onOpen(open);
  const offClose = bridge.onClose((launchId) => {
    const launch = launches.get(launchId);
    if (launch) ctx.actions.close(launch.windowId);
  });
  // Sent before this listened, as the services start after Din's first
  // frame (or across a reload): main held them.
  void bridge.pending().then((held) => held.forEach(open)).catch(() => {});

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
    listening = false;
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

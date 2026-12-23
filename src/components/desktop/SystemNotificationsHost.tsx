import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { replaceBadges, type AppBadge } from '@/lib/appBadges';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWindowActions, useWindowStore } from '@/contexts/WindowManagerContext';
import type { WindowState } from '@/hooks/useWindows';
import { hasTabConsumer, publishTabCommand } from '@/lib/browserTabBus';
import { getNappHost } from '@/lib/napp';
import { getBrowserBridge } from '@/lib/browser';
import { getAppsBridge } from '@/lib/dinApps';
import {
  closeNotification,
  closeNotificationsFrom,
  DEFAULT_POPUP_MS,
  notify,
  updateNotification,
  useNotificationCenter,
  type NotificationSource,
} from '@/lib/notificationCenter';
import { nsiteAppId } from '@/lib/nsiteApps';
import { APP_STOP_ACTION, getSystemNotificationsBridge, type BadgeSource, type SystemNotification } from '@/lib/systemNotifications';
import { getWebPushHost } from '@/lib/webPush';
import { guestWindowId } from '@/platform/guest';

/** The shortest time an app may ask a popup to stay. */
const MIN_POPUP_MS = 2000;


/**
 * Puts Linux apps' and web pages' notifications (see
 * src/lib/systemNotifications.ts) in the notification center, and reports
 * back what the user did with them. A click also brings the sender forward:
 * a Linux app's window, the tab or web app a page's came from, or an
 * installed nsite's window - opened at the notification's `data.url` if it
 * wasn't open, and in either case its service worker's to move
 * (clients.openWindow, see electron/napp.mts). One main sends for a built-in
 * app (a finished torrent) opens that app with the params it carries.
 * A website's service worker decides for itself what a click on its
 * notification opens or focuses (electron/web-push.mts), as in Chrome, and so
 * does a Din app's (electron/din-app-workers.mts).
 *
 * Also puts the badges installed web apps, nsites and Linux apps set on
 * their Dock tiles (navigator.setAppBadge(), LauncherEntry).
 */
export function SystemNotificationsHost() {
  const store = useWindowStore();
  const { focus, open } = useWindowActions();
  const { getApp, findAppIdForUrl } = useInstalledApps();
  // Read when a notification arrives or is clicked, without resubscribing.
  const getAppRef = useRef(getApp);
  const findAppIdForUrlRef = useRef(findAppIdForUrl);
  useLayoutEffect(() => {
    getAppRef.current = getApp;
    findAppIdForUrlRef.current = findAppIdForUrl;
  });

  useEffect(() => {
    const bridge = getSystemNotificationsBridge();
    if (!bridge) return;

    const raiseApp = (appId: string) => {
      const target = store.get().windows
        .filter((w) => w.appId === appId && !w.closing)
        .reduce<WindowState | undefined>((top, w) => (!top || w.z > top.z ? w : top), undefined);
      if (target) focus(target.id);
    };

    const raiseGuest = (webContentsId: number) => {
      const windowId = guestWindowId(webContentsId);
      if (windowId) focus(windowId);
      if (hasTabConsumer()) publishTabCommand({ type: 'select', wcId: webContentsId });
    };

    /** A web page's notification is from its web app, or from the site in a browser tab. */
    const guestSource = (n: SystemNotification, webContentsId: number): NotificationSource => {
      const windowId = guestWindowId(webContentsId);
      const appId = store.get().windows.find((w) => w.id === windowId)?.appId;
      const app = appId ? getAppRef.current(appId) : undefined;
      const origin = n.guest?.remembered ? n.guest.origin : undefined;
      if (app && app.id !== 'web-browser') return { appId: app.id, name: app.name, origin };
      return { viaAppId: 'web-browser', name: n.appName, icon: n.icon ?? getAppRef.current('web-browser')?.icon, origin };
    };

    /** A website's worker's notification is from its installed web app, if it has one, or from the Web Browser. */
    const workerSource = (n: SystemNotification, worker: { origin: string }): NotificationSource => {
      const appId = findAppIdForUrlRef.current(`${worker.origin}/`);
      const app = appId ? getAppRef.current(appId) : undefined;
      if (app) return { appId: app.id, name: app.name, origin: worker.origin };
      return { viaAppId: 'web-browser', name: n.appName, icon: n.icon ?? getAppRef.current('web-browser')?.icon, origin: worker.origin };
    };

    /** Open an installed nsite, at a page of its own or where it was. */
    const openSite = (host: string, url: string | null) => {
      const appId = nsiteAppId(host);
      if (!getAppRef.current(appId)) return;
      open(appId, url ? { url } : undefined);
    };

    /** Where a website's worker opens a window: the installed app the URL belongs to, or a browser tab. */
    const openForWorker = (url: string) => {
      const appId = findAppIdForUrlRef.current(url);
      if (appId) {
        open(appId, { url });
        return;
      }
      if (!hasTabConsumer()) open('web-browser');
      publishTabCommand({ type: 'open', url });
    };

    const show = (n: SystemNotification) => {
      const takesClick = n.actions.some((a) => a.id === 'default');
      const guest = n.guest;
      const site = n.site;
      const worker = n.worker;
      // A page's and its worker's notifications replace each other by tag.
      const webOrigin = guest?.origin ?? worker?.origin;
      const siteApp = site ? getAppRef.current(nsiteAppId(site.host)) : undefined;
      const actions = n.actions.filter((a) => a.id !== 'default');
      // A Din app's running task, or one with its tag: changed in place, no popup again.
      if (
        n.update &&
        updateNotification(n.id, {
          title: n.title,
          body: n.body,
          image: n.image,
          actions,
          progress: n.progress,
          ongoing: n.ongoing,
          stopAction: n.ongoing ? APP_STOP_ACTION : undefined,
          resident: n.resident,
        })
      ) {
        return;
      }
      notify({
        id: n.id,
        source: guest
          ? guestSource(n, guest.webContentsId)
          : site
            ? { appId: siteApp?.id, name: siteApp?.name ?? `${site.host.slice(0, 12)}…`, origin: `nsite://${site.host}` }
            : worker
              ? workerSource(n, worker)
              : { appId: n.appId, name: (n.appId && getAppRef.current(n.appId)?.name) || n.appName || 'Notification', icon: n.icon },
        title: n.title,
        body: n.body,
        image: n.image,
        actions,
        progress: n.progress,
        ongoing: n.ongoing,
        stopAction: n.ongoing ? APP_STOP_ACTION : undefined,
        urgency: n.urgency,
        timeout:
          n.timeout < 0
            ? n.urgency === 'critical' ? 0 : DEFAULT_POPUP_MS
            : n.timeout && Math.max(n.timeout, MIN_POPUP_MS),
        history: !n.transient,
        resident: n.resident,
        replaceKey: webOrigin && n.tag
          ? `web\0${webOrigin}\0${n.tag}`
          : site && n.tag ? `napp\0${site.host}\0${n.tag}` : undefined,
        onActivate: (action) => {
          if (worker) {
            bridge.activate(n.id, action);
            return;
          }
          if (site) {
            // At once, before the worker's notificationclick. An open window is
            // only raised: loading `data.url` in it would reload the page (and
            // end a call in it), so where it goes is the worker's to decide.
            if (action === 'default') {
              const appId = nsiteAppId(site.host);
              if (store.get().windows.some((w) => w.appId === appId && !w.closing)) raiseApp(appId);
              else openSite(site.host, site.url);
            }
            bridge.activate(n.id, action);
            return;
          }
          if (guest) {
            bridge.activate(n.id, action);
            if (action === 'default') raiseGuest(guest.webContentsId);
            return;
          }
          // A built-in app's, from main: a click opens the app (or brings it
          // forward, a single-instance app getting the params as a launch).
          if (action === 'default' && n.launch && n.appId && getAppRef.current(n.appId)) {
            open(n.appId, n.launch);
            return;
          }
          // DinOS's own with a page to open (a network's sign-in page): a browser tab.
          if (action === 'default' && n.url && n.id.startsWith('din:')) {
            if (!hasTabConsumer()) open('web-browser');
            publishTabCommand({ type: 'open', url: n.url });
            return;
          }
          if (action !== 'default' || takesClick) bridge.activate(n.id, action);
          // Apps that don't take a click still get their window raised. A Din
          // app's worker's raises or opens one itself, if it wants to.
          if (action === 'default' && n.appId && !n.id.startsWith('app:')) raiseApp(n.appId);
        },
        onClose: (reason) => bridge.closed(n.id, reason),
      });
    };

    const offShow = bridge.onShow(show);
    const offClose = bridge.onClose((id) => closeNotification(id, 'closed'));
    const offOpen = getNappHost()?.onOpen(({ host, url }) => openSite(host, url));
    const webPush = getWebPushHost();
    const offWorkerOpen = webPush?.onOpen(({ url }) => openForWorker(url));
    const offWorkerFocus = webPush?.onFocus(({ webContentsId }) => raiseGuest(webContentsId));
    // A Din app's worker, after a click on one of its notifications: a new
    // window of the app (with the URL it asked for as `url`), or its frontmost.
    const offAppOpen = getAppsBridge()?.onWorkerOpen(({ appId, url, focus: toFront }) => {
      if (!getAppRef.current(appId)) return;
      if (toFront) raiseApp(appId);
      else open(appId, url ? { url } : undefined);
    });
    return () => {
      offShow();
      offClose();
      offOpen?.();
      offWorkerOpen?.();
      offWorkerFocus?.();
      offAppOpen?.();
    };
  }, [store, focus, open]);

  useCloseBlockedSites();
  useSystemBadges();

  return null;
}

/**
 * Badges from the main process, filed under the apps they belong to: a
 * website's under its installed web app (none, if it isn't installed, as in
 * Chrome), an nsite's under its app, a Linux app's under its own. Filed again
 * as apps are installed and removed.
 */
function useSystemBadges() {
  const { getApp, findAppIdForUrl } = useInstalledApps();
  const [raw, setRaw] = useState(() => new Map<string, { source: BadgeSource; badge: AppBadge }>());

  useEffect(() => {
    const bridge = getSystemNotificationsBridge();
    if (!bridge) return;
    const keyOf = (source: BadgeSource) =>
      source.kind === 'web' ? `web:${source.origin}` : source.kind === 'site' ? `site:${source.host}` : `native:${source.appId}`;
    const off = bridge.onBadge(({ source, badge }) =>
      setRaw((prev) => {
        const next = new Map(prev);
        if (badge === null) next.delete(keyOf(source));
        else next.set(keyOf(source), { source, badge });
        return next;
      }),
    );
    void bridge.badges().then(
      (list) => setRaw((prev) => new Map([...list.map((b) => [keyOf(b.source), b] as const), ...prev])),
      () => {},
    );
    return off;
  }, []);

  useEffect(() => {
    const filed = new Map<string, { appId: string; badge: AppBadge }>();
    for (const [key, { source, badge }] of raw) {
      const appId =
        source.kind === 'web' ? findAppIdForUrl(`${source.origin}/`) : source.kind === 'site' ? nsiteAppId(source.host) : source.appId;
      if (appId && getApp(appId)) filed.set(key, { appId, badge });
    }
    replaceBadges('system:', filed);
  }, [raw, getApp, findAppIdForUrl]);
}

/**
 * A site whose notifications were turned off (in Settings, its site info or
 * a notification's menu) takes its notifications with it.
 */
function useCloseBlockedSites() {
  const { notifications } = useNotificationCenter();
  const hasSiteNotifications = notifications.some((n) => n.source.origin);
  const notificationsRef = useRef(notifications);
  useLayoutEffect(() => {
    notificationsRef.current = notifications;
  });

  useEffect(() => {
    const browser = getBrowserBridge();
    if (!browser || !hasSiteNotifications) return;
    return browser.onSitePermissionsChanged(() => {
      void browser.listSitePermissions('notifications').then((sites) => {
        const allowed = new Set(sites.filter((s) => s.allow).map((s) => s.origin));
        const origins = new Set(notificationsRef.current.map((n) => n.source.origin));
        for (const origin of origins) if (origin && !allowed.has(origin)) closeNotificationsFrom(origin);
      }, () => {});
    });
  }, [hasSiteNotifications]);
}

import { z } from 'zod';
import { useAppData } from '@/hooks/useAppData';
import { useNotificationCenter } from '@/lib/notificationCenter';
import { useAppBadges, type AppBadge } from '@/lib/appBadges';
import { useAppContext } from '@/hooks/useAppContext';
import { hiddenBadges } from '@/lib/hiddenBadges';
import { isUnlistedAppId } from '@/lib/nativeApps';

/** Apps kept in the Dock (or taskbar) out of the box. */
const DEFAULT_PINNED = ['file-browser', 'settings', 'customize', 'web-browser', 'app-store'];

// Without programs that aren't installed, which could be pinned once: those
// pins opened nothing after a restart.
const PinnedAppsSchema = z.array(z.string()).transform((ids) => ids.filter((id) => !isUnlistedAppId(id)));

/**
 * The apps pinned to the Dock, in order, which the taskbar shares. They
 * belong to this device and never sync to relays, seeded from the
 * pre-app-data localStorage key on first run.
 */
export function usePinnedApps() {
  return useAppData<string[]>(
    'pinned-apps',
    PinnedAppsSchema,
    DEFAULT_PINNED,
    { legacyKey: 'desktop:pinned-apps', localOnly: true },
  );
}

/** The pins with an app kept or not (switched, by default). One that isn't installed can't be kept. */
export function withAppPinned(pins: string[], appId: string, keep = !pins.includes(appId)): string[] {
  if (!keep) return pins.filter((id) => id !== appId);
  return pins.includes(appId) || isUnlistedAppId(appId) ? pins : [...pins, appId];
}

/** The pins with one app in another's place, where that was pinned. */
export function replacePin(pins: string[], from: string, to: string): string[] {
  if (from === to || !pins.includes(from)) return pins;
  return pins.filter((id) => id !== to).map((id) => (id === from ? to : id));
}

/**
 * The badge on each Dock or taskbar tile, by the tile's app id (`tileOf`
 * says which tile an app's windows go under): what the tile's apps set on it
 * themselves (navigator.setAppBadge() from built-in apps, web apps and
 * nsites, a Linux app's LauncherEntry), else a count of their unread
 * notifications. None for a tile whose badge the user hid (hiddenBadges).
 */
export function useTileBadges(tileOf: (appId: string) => string): (tile: string) => AppBadge | null {
  const { config } = useAppContext();
  const hidden = hiddenBadges(config);
  const { notifications } = useNotificationCenter();
  const unread = new Map<string, number>();
  for (const n of notifications) {
    const appId = n.source.appId;
    if (!n.history || n.read || !appId) continue;
    const tile = tileOf(appId);
    unread.set(tile, (unread.get(tile) ?? 0) + 1);
  }
  const appBadges = useAppBadges();
  return (tile) => {
    if (hidden.includes(tile)) return null;
    let own: AppBadge | null = null;
    for (const [id, badge] of appBadges) {
      if (tileOf(id) !== tile) continue;
      own = typeof badge === 'number' ? (typeof own === 'number' ? own : 0) + badge : (own ?? 'flag');
    }
    return own ?? (unread.get(tile) || null);
  };
}

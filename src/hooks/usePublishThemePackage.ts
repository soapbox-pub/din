import { useCallback } from 'react';
import { useWindowAppId } from '@/contexts/WindowAppContext';
import { useOpenChildWindow } from '@/hooks/useOpenChildWindow';
import { getApp } from '@/lib/apps';
import { PUBLISH_PACKAGE_APP_ID, publishPackageParams, type PublishTarget, type PublishView } from '@/lib/publishPackageWindows';

/**
 * Publish to Nostr…, from the window this is called in: opens the publish
 * window (PublishThemePackageWindow) for a target as a child of it, under
 * its tile in the Dock. `view` is its View button once it's published, which
 * is the App Store's page for it unless said otherwise.
 */
export function usePublishThemePackage(view?: PublishView): (target: PublishTarget) => void {
  const openChild = useOpenChildWindow();
  // Under the opener's tile in the Dock: Settings', the App Store's, the Web Browser's.
  const opener = useWindowAppId();
  const dockAs = opener ? (getApp(opener)?.dockAs ?? opener) : undefined;
  return useCallback(
    (target: PublishTarget) => void openChild(PUBLISH_PACKAGE_APP_ID, { ...publishPackageParams(target, view), ...(dockAs ? { dockAs } : {}) }),
    [openChild, view, dockAs],
  );
}

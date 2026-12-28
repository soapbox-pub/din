import { useEffect } from 'react';
import { getCrxBridge } from '@/lib/crx';
import { hasTabConsumer, publishTabCommand } from '@/lib/browserTabBus';
import { useWindowActions, useWindowStore } from '@/contexts/WindowManagerContext';
import { findBrowserTab } from '@/lib/browserTabs';
import { windowById } from '@/lib/windowStore';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { WEB_POPUP_APP_ID, popupWindowSize } from '@/lib/webPopup';
import { useNostrLinks } from '@/hooks/useNostrLinks';
import { isNostrUri } from '@/lib/nostrUri';
import { isMailtoUrl } from '@/lib/mailto';
import { isMagnetUrl } from '@/lib/torrents';
import { useSchemeLinks } from '@/hooks/useSchemeLinks';
import { appLinkScheme } from '@/lib/schemeLinks';

/**
 * Desktop-lifetime listener for Chrome-extension tab commands (window.dinos.crx).
 *
 * Extensions can request tabs while no browser window exists (e.g. a
 * background script calls chrome.tabs.create, or an extension opens its
 * options page right after installing). This host forwards every command to
 * the browserTabBus - where the mounted Web Browser consumes it - and opens
 * a browser window first when none is listening (the command is queued and
 * drained on mount).
 *
 * It also routes plain link opens (target=_blank / window.open) whose URL
 * belongs to an installed app into that app's own window (findAppForLink),
 * so e.g. a ditto.pub link opens in the Ditto nsite, which ditto.pub names as
 * its own, rather than a generic browser tab.
 * A window.open that asked for a pop-up opens a pop-up window (WebPopup).
 *
 * Renders nothing. Does nothing outside the Electron shell.
 */
export function BrowserExtensionHost() {
  const { open } = useWindowActions();
  const store = useWindowStore();
  const { findAppForLink } = useInstalledApps();
  const { openNostrUri } = useNostrLinks();
  const { openSchemeUri } = useSchemeLinks();

  useEffect(() => {
    const crx = getCrxBridge();
    if (!crx) return;

    return crx.onTabCommand((command) => {
      // A page asked for a pop-up window (a sign-in window, say): it gets
      // one, linked to its opener, wherever its URL would otherwise go.
      // One from a page in the Assistant's window is the Assistant's too,
      // out of sight like it.
      if (command.type === 'open' && command.popup) {
        const opener = command.openerWcId != null ? findBrowserTab(command.openerWcId) : null;
        const assistant = !!opener && windowById(store.get().windows, opener.window.windowId)?.assistant === true;
        open(
          WEB_POPUP_APP_ID,
          {
            url: command.url,
            openerWcId: command.openerWcId,
            private: command.popup.private,
            tor: command.popup.tor === true,
            ...popupWindowSize(command.popup),
          },
          assistant ? { assistant: true } : undefined,
        );
        return;
      }
      // A page opened a link in a new window (target=_blank / window.open).
      // If the URL belongs to an installed web app, open it in that app's own
      // window (at the deep link) instead of a browser tab.
      // A nostr: link a page clicked opens in the default app for its kind,
      // or else as a preview tab beside the page.
      if (command.type === 'open' && isMailtoUrl(command.url)) {
        open('mail', { mailto: command.url });
        return;
      }
      if (command.type === 'open' && isMagnetUrl(command.url)) {
        open('torrents', { magnet: command.url.trim() });
        return;
      }
      // A link of another scheme (monero:, xmpp:, …) opens in the app that
      // opens them, or Open With asks, or says nothing does; a bitcoin: one
      // in the app chosen for them, or as a page about it beside this one.
      if (command.type === 'open' && appLinkScheme(command.url)) {
        openSchemeUri(command.url, (uri) => {
          if (!hasTabConsumer(command)) open('web-browser');
          publishTabCommand({ ...command, url: uri });
        });
        return;
      }
      if (command.type === 'open' && isNostrUri(command.url)) {
        void openNostrUri(command.url, (uri) => {
          if (!hasTabConsumer(command)) open('web-browser');
          publishTabCommand({ ...command, url: uri });
        });
        return;
      }
      if (command.type === 'open') {
        const target = findAppForLink(command.url);
        if (target) {
          open(target.appId, { url: target.url });
          return;
        }
      }
      // select/close target existing tabs; nothing to do without a browser.
      const needsBrowser = command.type === 'create' || command.type === 'open';
      if (needsBrowser && !hasTabConsumer(command)) {
        open('web-browser');
      }
      publishTabCommand(command);
    });
  }, [open, store, findAppForLink, openNostrUri, openSchemeUri]);

  return null;
}

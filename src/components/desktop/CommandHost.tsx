import { useEffect, useLayoutEffect, useRef } from 'react';
import { useNostr } from '@nostrify/react';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWorkAreas } from '@/contexts/MonitorsContext';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useDesktopIcons } from '@/contexts/DesktopIconsContext';
import { useWindowManager } from '@/contexts/WindowManagerContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useManifestRelays } from '@/hooks/useNsiteCatalog';
import { useNostrPublish } from '@/hooks/useNostrPublish';
import { useExtensionKeys } from '@/hooks/useThemePackages';
import { useNostrLinks } from '@/hooks/useNostrLinks';
import { useSchemeLinks } from '@/hooks/useSchemeLinks';
import { useUploadFile } from '@/hooks/useUploadFile';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import { runCommandLine, runStructured, type CommandContext } from '@/lib/commands';
import { getCommandBridge, parseCommandRequest, type CommandRequest } from '@/lib/commands/bridge';
import { addCommandQuestion, answerCommandQuestion, COMMAND_CONFIRM_APP_ID } from '@/lib/commandConfirmWindows';

/** What asked, as the user would have typed it: `din mail unsubscribe`. */
function commandName(request: CommandRequest): string {
  const words = 'argv' in request ? request.argv.filter((a) => !a.startsWith('-')).slice(0, 2) : request.path;
  return ['din', ...words].join(' ');
}

/**
 * Runs the `din` command's commands (src/lib/commands/, from
 * electron/din-launch.mts) against the desktop as it is, and asks the user
 * on screen when one wants that, in a window of its own (CommandConfirmWindow)
 * rather than a dialog over the whole desktop.
 */
export function CommandHost() {
  const { config, updateConfig } = useAppContext();
  const { windows, active, actions } = useWindowManager();
  const apps = useInstalledApps();
  const widgets = useWidgets();
  const desktopIcons = useDesktopIcons();
  const areas = useWorkAreas();
  const openUrl = useOpenUrl();
  const { user } = useCurrentUser();
  const { mutateAsync: publish } = useNostrPublish();
  const { mutateAsync: upload } = useUploadFile();
  const relays = useManifestRelays();
  const extensionKeys = useExtensionKeys();
  const nostrLinks = useNostrLinks();
  const schemeLinks = useSchemeLinks();
  const { nostr } = useNostr();

  const live = useRef({ config, updateConfig, windows, active, actions, apps, widgets, desktopIcons, areas, openUrl, user, publish, upload, relays, extensionKeys, nostrLinks, schemeLinks, nostr });
  useLayoutEffect(() => {
    live.current = { config, updateConfig, windows, active, actions, apps, widgets, desktopIcons, areas, openUrl, user, publish, upload, relays, extensionKeys, nostrLinks, schemeLinks, nostr };
  });

  useEffect(() => {
    const bridge = getCommandBridge();
    if (!bridge) return;
    return bridge.onRun((raw) => {
      const request = parseCommandRequest(raw);
      if (!request) return;
      void bridge.taken(request.id);
      const ctx: CommandContext = {
        get config() { return live.current.config; },
        updateConfig: (updater) => live.current.updateConfig(updater),
        get windows() { return live.current.windows; },
        get actions() { return live.current.actions; },
        get apps() { return live.current.apps; },
        get widgets() { return live.current.widgets; },
        get desktopIcons() { return live.current.desktopIcons; },
        get workspaces() { return live.current.active; },
        get monitors() { return live.current.areas.map((area) => area.id); },
        get pubkey() { return live.current.user?.pubkey; },
        get signer() { return live.current.user?.signer; },
        get extensionKeys() { return live.current.extensionKeys; },
        get nostrLinks() { return live.current.nostrLinks; },
        get schemeLinks() { return live.current.schemeLinks; },
        publish: (template) => live.current.publish(template),
        upload: (file) => live.current.upload(file),
        query: (filters) => live.current.relays.query(filters, { signal: AbortSignal.timeout(8000) }),
        queryRelays: (urls, filters) => live.current.nostr.group(urls).query(filters, { signal: AbortSignal.timeout(10_000) }),
        broadcast: (event, urls) => Promise.all(urls.map(async (url) => {
          try {
            await live.current.nostr.relay(url).event(event, { signal: AbortSignal.timeout(15_000) });
            return { url, ok: true };
          } catch (error) {
            return { url, ok: false, error: error instanceof Error ? error.message || 'refused it' : String(error) };
          }
        })),
        openUrl: (url) => live.current.openUrl(url),
        confirm: (question) => new Promise<boolean>((resolve) => {
          const id = addCommandQuestion({ ...question, command: commandName(request), fromAssistant: 'session' in request && !!request.session }, resolve);
          if (!live.current.actions.open(COMMAND_CONFIRM_APP_ID, { request: id })) answerCommandQuestion(id, false);
        }),
        progress: (update) => void bridge.progress(request.id, update),
        cwd: request.cwd,
        session: 'session' in request ? request.session : undefined,
      };
      const run = 'argv' in request ? runCommandLine(request.argv, ctx) : runStructured(request.path, request.input, ctx);
      void run.then((answer) => bridge.answer(request.id, answer));
    });
  }, []);

  return null;
}

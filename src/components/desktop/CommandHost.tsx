import { useEffect, useLayoutEffect, useRef } from 'react';
import { useNostr } from '@nostrify/react';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { useWorkAreas } from '@/contexts/MonitorsContext';
import { useWidgets } from '@/contexts/WidgetsContext';
import { useDesktopIcons } from '@/contexts/DesktopIconsContext';
import { useWindowActions, useWindowStore } from '@/contexts/WindowManagerContext';
import { useAppContext } from '@/hooks/useAppContext';
import { useCurrentUser } from '@/hooks/useCurrentUser';
import { useManifestRelays } from '@/hooks/useNsiteCatalog';
import { useNostrPublish } from '@/hooks/useNostrPublish';
import { useExtensionKeys } from '@/hooks/useThemePackages';
import { useNostrLinks } from '@/hooks/useNostrLinks';
import { useSchemeLinks } from '@/hooks/useSchemeLinks';
import { useUploadFile } from '@/hooks/useUploadFile';
import { useOpenUrl } from '@/hooks/useOpenUrl';
import { replacePin, usePinnedApps, withAppPinned } from '@/hooks/usePinnedApps';
import { runCommandLine, runStructured, type CommandContext } from '@/lib/commands';
import { getCommandBridge, parseCommandRequest, type CommandRequest } from '@/lib/commands/bridge';
import { addCommandQuestion, answerCommandQuestion, COMMAND_CONFIRM_APP_ID, type CommandAnswer, type CommandQuestion } from '@/lib/commandConfirmWindows';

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
  const store = useWindowStore();
  const actions = useWindowActions();
  const apps = useInstalledApps();
  const widgets = useWidgets();
  const desktopIcons = useDesktopIcons();
  const areas = useWorkAreas();
  const openUrl = useOpenUrl();
  const { user, users } = useCurrentUser();
  const { mutateAsync: publish } = useNostrPublish();
  const { mutateAsync: upload } = useUploadFile();
  const relays = useManifestRelays();
  const extensionKeys = useExtensionKeys();
  const nostrLinks = useNostrLinks();
  const schemeLinks = useSchemeLinks();
  const { nostr } = useNostr();
  const [, setPinned] = usePinnedApps();

  const live = useRef({ config, updateConfig, actions, apps, widgets, desktopIcons, areas, openUrl, user, users, publish, upload, relays, extensionKeys, nostrLinks, schemeLinks, nostr, setPinned });
  useLayoutEffect(() => {
    live.current = { config, updateConfig, actions, apps, widgets, desktopIcons, areas, openUrl, user, users, publish, upload, relays, extensionKeys, nostrLinks, schemeLinks, nostr, setPinned };
  });

  useEffect(() => {
    const bridge = getCommandBridge();
    if (!bridge) return;
    let listening = true;
    /** Ids run: one sent once this listens can also be among the held ones asked for below. */
    const ran = new Set<string>();
    const run = (raw: unknown) => {
      const request = parseCommandRequest(raw);
      if (!listening || !request || ran.has(request.id)) return;
      ran.add(request.id);
      void bridge.taken(request.id);
      const ask = (question: Omit<CommandQuestion, 'command' | 'caller'>) => new Promise<CommandAnswer>((resolve) => {
        const id = addCommandQuestion({ ...question, command: commandName(request), caller: request.caller }, resolve);
        if (!live.current.actions.open(COMMAND_CONFIRM_APP_ID, { request: id })) answerCommandQuestion(id, null);
      });
      const ctx: CommandContext = {
        get config() { return live.current.config; },
        updateConfig: (updater) => live.current.updateConfig(updater),
        get windows() { return store.get().windows; },
        get actions() { return live.current.actions; },
        get apps() { return live.current.apps; },
        setAppPinned: (id, keep) => live.current.setPinned((current) => withAppPinned(current, id, keep)),
        replacePin: (from, to) => live.current.setPinned((current) => replacePin(current, from, to)),
        get widgets() { return live.current.widgets; },
        get desktopIcons() { return live.current.desktopIcons; },
        get workspaces() { return store.get().active; },
        get monitors() { return live.current.areas.map((area) => area.id); },
        get pubkey() { return live.current.user?.pubkey; },
        get signer() { return live.current.user?.signer; },
        get accounts() { return live.current.users.map((u) => ({ pubkey: u.pubkey, signer: u.signer })); },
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
        confirm: (question) => ask({ ...question, alternative: undefined }).then((answer) => answer === 'action'),
        choose: (question) => ask(question),
        progress: (update) => void bridge.progress(request.id, update),
        cwd: request.cwd,
        session: 'session' in request ? request.session : undefined,
      };
      const running = 'argv' in request ? runCommandLine(request.argv, ctx) : runStructured(request.path, request.input, ctx);
      void running.then((answer) => bridge.answer(request.id, answer));
    };
    const off = bridge.onRun(run);
    // Sent before this listened, as it mounts after Din's first frame (or
    // across a reload): main held them.
    void bridge.pending().then((held) => held.forEach(run)).catch(() => {});
    return () => {
      listening = false;
      off();
    };
  }, [store]);

  return null;
}

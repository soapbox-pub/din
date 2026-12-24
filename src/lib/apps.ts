import type { WebShareTarget } from '@/lib/webShareTarget';
import { createElement, lazy } from 'react';
import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';
import { NATIVE_APP_ICON } from '@/lib/appIcons';
import { USERSCRIPT_INSTALL_APP_ID, WEB_POPUP_APP_ID } from '@/lib/webPopup';
import { PRINT_WINDOW_APP_ID } from '@/lib/printing';
import { FILE_PICKER_APP_ID } from '@/lib/filePickerWindows';
import { getSignatureBridge } from '@/lib/fileSignatures';
import { PROVIDER_WINDOW_APP_ID } from '@/shared/assistant/providerWindow';
import { SIGNATURE_WINDOW_APP_ID } from '@/shared/fileSignatures';
import { ADD_PRINTER_APP_ID, APP_INFO_APP_ID, CONNECT_APP_APP_ID, FOLDER_APP_WINDOW_ID, OPEN_WITH_APP_ID } from '@/lib/settingsWindows';
import { dinManifest, dinManifests, manifestActions, manifestIcon, manifestProtocols, manifestSize } from '@/lib/dinApps';
import { FINGERPRINT_SETUP_APP_ID } from '@/lib/lock';
import { PROGRAM_SIGNER_APP_ID } from '@/lib/programSignerWindows';
import { COMMAND_CONFIRM_APP_ID } from '@/lib/commandConfirmWindows';
import { WIFI_ADD_NETWORK_APP_ID, WIFI_SHARE_APP_ID } from '@/lib/wifiWindows';
import { PHONE_WINDOW_APP_ID } from '@/lib/phoneWindow';
import { PUBLISH_PACKAGE_APP_ID } from '@/lib/publishPackageWindows';
import { INSTALL_APPIMAGE_APP_ID } from '@/lib/appImages';
import { SAVE_THEME_APP_ID } from '@/lib/themeWindows';
import { ABOUT_WIDGET_APP_ID, PUBLISH_WIDGET_APP_ID, WIDGET_GALLERY_APP_ID } from '@/lib/widgetWindows';

const DinAppFrame = lazy(() =>
  import('@/components/desktop/DinAppFrame').then((m) => ({ default: m.DinAppFrame })),
);

// Built-in apps are code-split: each is its own chunk, loaded the first time
// it's launched (windows render app content inside <Suspense>). Statically
// importing them shipped every app - including xterm + its WebGL addon -
// in the main bundle, which slowed boot and first paint of the desktop.
const WebBrowser = lazy(() =>
  import('@/components/desktop/apps/WebBrowser').then((m) => ({ default: m.WebBrowser })),
);
const WebPopup = lazy(() =>
  import('@/components/desktop/apps/WebPopup').then((m) => ({ default: m.WebPopup })),
);
const Customize = lazy(() =>
  import('@/components/desktop/apps/Customize').then((m) => ({ default: m.Customize })),
);
const Settings = lazy(() =>
  import('@/components/desktop/apps/Settings').then((m) => ({ default: m.Settings })),
);
const ProviderWindow = lazy(() =>
  import('@/components/desktop/apps/ProviderWindow').then((m) => ({ default: m.ProviderWindow })),
);
const UserscriptInstallWindow = lazy(() =>
  import('@/components/desktop/apps/UserscriptManager').then((m) => ({ default: m.UserscriptInstallWindow })),
);
const AddPrinterWindow = lazy(() =>
  import('@/components/desktop/apps/AddPrinterWindow').then((m) => ({ default: m.AddPrinterWindow })),
);
const WifiAddNetworkWindow = lazy(() =>
  import('@/components/desktop/apps/WifiAddNetworkWindow').then((m) => ({ default: m.WifiAddNetworkWindow })),
);
const PhoneWindow = lazy(() =>
  import('@/components/desktop/apps/PhoneWindow').then((m) => ({ default: m.PhoneWindow })),
);
const WifiShareWindow = lazy(() =>
  import('@/components/desktop/apps/WifiShareWindow').then((m) => ({ default: m.WifiShareWindow })),
);
const PublishThemePackageWindow = lazy(() =>
  import('@/components/desktop/apps/PublishThemePackage').then((m) => ({ default: m.PublishThemePackageWindow })),
);
const WidgetGalleryWindow = lazy(() =>
  import('@/components/desktop/widgets/WidgetGallery').then((m) => ({ default: m.WidgetGalleryWindow })),
);
const AboutWidgetWindow = lazy(() =>
  import('@/components/desktop/widgets/AboutWidgetWindow').then((m) => ({ default: m.AboutWidgetWindow })),
);
const PublishWidgetWindow = lazy(() =>
  import('@/components/desktop/widgets/PublishWidget').then((m) => ({ default: m.PublishWidgetWindow })),
);
const SaveThemeWindow = lazy(() =>
  import('@/components/desktop/apps/SaveThemeWindow').then((m) => ({ default: m.SaveThemeWindow })),
);
const OpenWithWindow = lazy(() =>
  import('@/components/desktop/apps/OpenWithWindow').then((m) => ({ default: m.OpenWithWindow })),
);
const ProgramSignerWindow = lazy(() =>
  import('@/components/desktop/apps/ProgramSignerWindow').then((m) => ({ default: m.ProgramSignerWindow })),
);
const CommandConfirmWindow = lazy(() =>
  import('@/components/desktop/apps/CommandConfirmWindow').then((m) => ({ default: m.CommandConfirmWindow })),
);
const FingerprintSetupWindow = lazy(() =>
  import('@/components/desktop/apps/FingerprintSetupWindow').then((m) => ({ default: m.FingerprintSetupWindow })),
);
const AppInfoWindow = lazy(() =>
  import('@/components/desktop/apps/AppInfoWindow').then((m) => ({ default: m.AppInfoWindow })),
);
const ConnectAppWindow = lazy(() =>
  import('@/components/desktop/apps/ConnectedAppsSection').then((m) => ({ default: m.ConnectAppWindow })),
);
const PrintWindow = lazy(() =>
  import('@/components/desktop/apps/PrintWindow').then((m) => ({ default: m.PrintWindow })),
);
const FilePickerWindow = lazy(() =>
  import('@/components/desktop/apps/FilePickerWindow').then((m) => ({ default: m.FilePickerWindow })),
);
const FileSignatureWindow = lazy(() =>
  import('@/components/desktop/apps/FileSignatureWindow').then((m) => ({ default: m.FileSignatureWindow })),
);
const Screenshot = lazy(() =>
  import('@/components/desktop/apps/Screenshot').then((m) => ({ default: m.Screenshot })),
);
const DevTools = lazy(() =>
  import('@/components/desktop/apps/DevTools').then((m) => ({ default: m.DevTools })),
);
const InstallAppImageWindow = lazy(() =>
  import('@/components/desktop/apps/InstallAppImageWindow').then((m) => ({ default: m.InstallAppImageWindow })),
);
const FolderAppWindow = lazy(() =>
  import('@/components/desktop/apps/FolderAppWindow').then((m) => ({ default: m.FolderAppWindow })),
);
const SystemMonitor = lazy(() =>
  import('@/components/desktop/apps/SystemMonitor').then((m) => ({ default: m.SystemMonitor })),
);
const Installer = lazy(() =>
  import('@/components/desktop/apps/Installer').then((m) => ({ default: m.Installer })),
);
/** The window body of every native Linux app (see src/lib/nativeDisplay.ts). */
export const NativeWindowView = lazy(() =>
  import('@/components/desktop/apps/NativeWindowView').then((m) => ({
    default: m.NativeWindowView,
  })),
);

/** Props every windowed app receives from the window manager. */
export interface AppComponentProps {
  /** The id of the window instance this app is rendered inside. */
  windowId: string;
  /** Launch parameters passed to open(), or undefined. App-defined shape. */
  params?: Record<string, unknown>;
}

/** A launchable desktop application. */
export interface AppDefinition {
  /** Stable unique identifier, used as a registry key. */
  id: string;
  /** Human-readable name shown in the launcher and window title bar. */
  name: string;
  /**
   * Icon shown in the launcher and taskbar: a root-relative image path
   * (built-in apps, served from public/), an https image URL (installed
   * web apps), or a Lucide component. Render through <AppIcon>, never
   * directly.
   */
  icon: LucideIcon | string;
  /** The component rendered inside the app's window. */
  component: ComponentType<AppComponentProps>;
  /**
   * True for an installed Linux app. Launching one starts a real process on
   * Din's embedded display instead of opening a window; each X window it
   * maps then opens a Din window of its own, with an `xid` launch param
   * (see src/lib/nativeDisplay.ts).
   */
  native?: boolean;
  /** The AppImage a native app runs, for one opened from its file or installed from it (src/lib/appImages.ts). */
  appImage?: string;
  /** The optional feature a native app needs to run (Windows apps, for a Windows program). */
  feature?: string;
  /**
   * A native app that runs in a terminal (Terminal=true, e.g. htop).
   * Launching one opens a Terminal window running it in place of a shell.
   */
  terminal?: boolean;
  /** Default window size when the app is launched. */
  defaultSize?: { width: number; height: number };
  /**
   * The app's windows float above the tiling layout instead of taking a
   * tile, as small tools and pop-ups do (Super+T tiles one anyway).
   */
  floating?: boolean;
  /**
   * Extra terms the launcher search matches besides the name — a native
   * app's desktop-entry Keywords and Categories, so "browser" finds Firefox.
   */
  keywords?: string[];
  /**
   * Hidden apps are resolvable by id (so a window can host them) but never
   * shown in the launcher or taskbar; they're opened programmatically with
   * launch params. E.g. the browser's undocked DevTools window.
   */
  hidden?: boolean;
  /**
   * Single-instance apps only ever have one window. Launching one while it's
   * already open just focuses (and un-minimizes) the existing window instead
   * of spawning a duplicate. E.g. Settings.
   */
  singleInstance?: boolean;
  /**
   * One window per value of this launch param: launching with a value a
   * window already shows focuses that window instead (App Info's `app`).
   */
  instanceParam?: string;
  /**
   * Another app whose Dock tile this app's windows go under, rather than a
   * tile of their own. E.g. the browser's pop-up windows, under Web Browser.
   */
  dockAs?: string;
  /**
   * Shortcuts in the app's Dock and launcher menus, as a jump list: each
   * opens the app (or, single-instance, its window) with these launch
   * params plus `actionAt` (a timestamp, so choosing one twice is two
   * requests). An app can be steered from here whatever state its window is in.
   */
  actions?: { label: string; params: Record<string, unknown> }[];
  /**
   * Its window is an app of its own (din://, din+file://, or an app the `din`
   * command runs), which reads its launch params as coming from anyone.
   * Another app may open it with params (src/lib/appLaunchPolicy.ts); the
   * desktop's own windows take only the ones they list.
   */
  sandboxed?: boolean;
  /**
   * An http(s) website installed as an app (a PWA, in effect). Its icon wears
   * a small globe in the corner, the way Android badges a Chrome-installed
   * web app, so it reads as a page from the web rather than an app Din keeps;
   * installed nsites, whose files Din holds, wear none.
   */
  web?: boolean;
  /**
   * The `nostr:` links the app opens (src/lib/nostrUri.ts): from its web app
   * manifest's `protocol_handlers` for an installed web app or nsite, whose
   * `url` (with `%s` for the URI) the app's window opens at, or from its
   * desktop entry's `x-scheme-handler/nostr` for a native app, which is
   * started with the URI and has no `url`.
   */
  nostr?: { url?: string; kinds: number[] | null };
  /**
   * The other schemes' links the app opens (`bitcoin:`, `monero:`, …,
   * src/lib/schemeLinks.ts), by scheme: the `url` (with `%s` for the URI)
   * an installed web app's or nsite's window opens at, a built-in app's
   * launch `params` (any `%s` among them becomes the URI), or nothing for a
   * native app, which is started with the URI.
   */
  protocols?: Record<string, { url?: string; params?: Record<string, string> }>;
  /**
   * How an installed website or nsite takes shares (src/lib/share.ts): its
   * manifest's `share_target`, its action on the app's own origin.
   */
  share?: WebShareTarget;
}

/** Window bodies of din:// apps, one per app so windows keep their component. */
const dinAppComponents = new Map<string, ComponentType<AppComponentProps>>();

/**
 * A built-in app at din://<id>/ (src/apps/<id>/, docs/din/README.md), as the
 * window manager sees it: from its manifest, with DinAppFrame for a body.
 */
function dinApp(id: string): AppDefinition {
  const manifest = dinManifest(id);
  if (!manifest) throw new Error(`No manifest for the built-in app ${id}`);
  let component = dinAppComponents.get(id);
  if (!component) {
    component = function DinApp(props: AppComponentProps) {
      return createElement(DinAppFrame, { ...props, appId: id, manifest });
    };
    dinAppComponents.set(id, component);
  }
  return {
    id,
    name: manifest.short_name ?? manifest.name,
    icon: manifestIcon(manifest),
    component,
    defaultSize: manifestSize(manifest),
    floating: manifest.din.window?.floating,
    keywords: manifest.din.keywords,
    hidden: manifest.din.hidden,
    singleInstance: manifest.launch_handler?.client_mode === 'focus-existing',
    dockAs: manifest.din.dockAs,
    actions: manifestActions(manifest),
    ...manifestProtocols(manifest),
    sandboxed: true,
  };
}

/**
 * All apps built into the desktop. The order is only where they're
 * registered: the apps menu lists every app by name.
 */
export const APPS: readonly AppDefinition[] = [
  {
    id: 'web-browser',
    name: 'Web Browser',
    icon: '/icons/apps/web-browser.png',
    component: WebBrowser,
    defaultSize: { width: 960, height: 640 },
  },
  // Email, Apple Mail style: IMAP and SMTP accounts, Favorites across
  // them, a reader that holds remote content back. Launch params
  // `{ compose: ComposeSeed }` or `{ mailto }` open a new message.
  dinApp('mail'),
  // Texts from the user's phones (Settings → Phone), iMessage style. Launch
  // params `{ phoneId, threadId }` open a conversation (a notification's
  // click); `{ to: [{ name, address }] }` starts one.
  dinApp('messages'),
  // The address book: vCards in ~/.local/share/din/contacts, groups, the
  // phones' contacts beside it. Files opens .vcf here (to import); launch
  // params `{ contact: uid }` show someone.
  dinApp('contacts'),
  // Events by day, week or month, kept as .ics files in
  // ~/.local/share/din/calendar, with the public Nostr calendar (NIP-52)
  // beside them. Launch params
  // `{ date: 'YYYY-MM-DD', view }` show a day; the menu bar's clock opens it.
  dinApp('calendar'),
  dinApp('file-browser'),
  dinApp('terminal'),
  // Plain text and code, VS Code style: a folder, tabs, quick open and
  // search across files. Files opens text files here; launch params
  // `{ path }` open one, `{ folder }` a folder, `{ blank: true }` nothing;
  // none reopens the last folder.
  dinApp('text-editor'),
  // Pictures and pixel art, MS Paint style with Kid Pix's toys. Launch
  // params `{ path }` open a picture; `{ width, height, transparent, zoom }`
  // start a new one.
  dinApp('paint'),
  // Layered pictures, Photoshop style: opens and saves PSDs and OpenRaster
  // (.ora). Files opens both here. Launch params `{ path }` open one;
  // `{ width, height, background, name }` start a new document (File > New
  // from another window).
  dinApp('photo-editor'),
  // Documents, Microsoft Word style: opens and saves .docx and .odt. Files
  // opens Word and OpenDocument text documents here. Launch params
  // `{ path }` open one.
  dinApp('word-processor'),
  // Workbooks, Microsoft Excel style: opens and saves .xlsx, .ods and CSV.
  // Files opens Excel and OpenDocument spreadsheets here. Launch params
  // `{ path }` open one.
  dinApp('spreadsheet'),
  // Presentations, Microsoft PowerPoint style: opens and saves .pptx and
  // .odp and plays slide shows. Files opens PowerPoint and OpenDocument
  // decks here. Launch params `{ path }` open one.
  dinApp('slides'),
  // A basic calculator and a graphing one (src/apps/calculator/).
  dinApp('calculator'),
  // Vector art, Illustrator style: opens and saves .ai files (and PDF and
  // SVG). Files opens Illustrator files here. Launch params `{ path }` open
  // one; `{ width, height, units, mode, artboards, name }` start a new
  // document (File > New from another window).
  dinApp('vector-editor'),
  // Desktop publishing, InDesign style: opens Microsoft Publisher
  // documents (.pub), InDesign documents (.indd, .indt) and IDML, and saves
  // IDML. Files opens them here. Launch params `{ path }` open one.
  dinApp('publisher'),
  // 2D drafting, AutoCAD style: opens DWGs (R14 to 2018) and saves
  // AutoCAD 2000 DWGs. Files opens .dwg files here. Launch params
  // `{ path }` open one; `{ new: 'imperial' | 'metric' }` start one.
  dinApp('cad'),
  // Music and video, Windows Media Player style with Winamp's soul: the
  // Now Playing list, a library of the Music and Videos folders, internet
  // radio, the equalizer and visualizations, and Winamp (.wsz) and Windows
  // Media Player (.wmz) skins. Files opens songs, playlists and skins here.
  // Launch params `{ paths, how: 'play' | 'enqueue' }` (or `{ path }`), or
  // `{ skin }`, a skin in its skins folder to wear (the App Store's Use).
  dinApp('media-player'),
  // Recording yourself and the screen for the Assistant to edit, and going
  // live. One window; `{ action: 'record' | 'stop' | 'mark' | 'live', nonce }`
  // presses its buttons (`din studio`, the menu bar's stop button).
  dinApp('studio'),
  // Photos and videos of yourself, Photo Booth style: effects, a countdown,
  // the screen's flash, four-up sheets, kept in ~/Pictures/Camera. One
  // window; `{ action: 'take' | 'record' | 'stop', mode, effect, countdown,
  // nonce }` presses its shutter (`din camera`).
  dinApp('camera'),
  // Conversations with OpenCode, the coding agent. One window, which
  // notifications and the menu bar's robot point at a conversation by
  // its `sessionID` launch param.
  dinApp('assistant'),
  // The password vault, which the Web Browser fills logins from. One
  // window, which the browser points at an item by its `item` launch param.
  dinApp('passwords'),
  // The account's onchain bitcoin: its pubkey's Taproot address, sent from
  // through Din's signer (signPsbt). One window; launch params
  // `{ section: 'activity' | 'send' | 'receive', to, amount }` (amount in
  // sats) open a section, Send filled in (`din wallet send`).
  dinApp('wallet'),
  // Virtual machines in ~/VMs, run with QEMU and KVM by electron/vms.mts,
  // with their screens in the window.
  dinApp('virtual-machines'),
  // Services that keep running on this computer: Umbrel apps from app
  // stores or the user's folders, run by rootless Podman under the user's
  // systemd (electron/servers.mts), so they go on with the window and Din
  // closed and start with the computer. Launch param `{ window: 'stores' }`
  // opens its App Stores window.
  dinApp('servers'),
  // Disk images (and DinOS, built from the commit running) written to USB
  // drives and memory cards by electron/usb-flasher.mts. One window; the
  // job runs in main, so it goes on with the window closed.
  dinApp('usb-flasher'),
  // BitTorrent, from .torrent files and magnet: links, by Din's own
  // Transmission (electron/torrents.mts), so transfers go on with the window
  // closed. One window; launch params `{ magnet }` (any magnet: link opened
  // anywhere) or a .torrent file open the Add window; `{ show }` (an info
  // hash, from a "Download finished" notification) chooses that transfer.
  dinApp('torrents'),
  // The games in ~/roms, played full screen in RetroArch by electron/games.mts.
  dinApp('games'),
  {
    id: 'settings',
    name: 'Settings',
    icon: '/icons/apps/settings.png',
    component: Settings,
    defaultSize: { width: 960, height: 680 },
    keywords: ['preferences', 'control panel', 'system settings', 'options'],
    singleInstance: true,
  },
  {
    id: FINGERPRINT_SETUP_APP_ID,
    name: 'Fingerprint Setup',
    icon: '/icons/apps/settings.png',
    component: FingerprintSetupWindow,
    defaultSize: { width: 440, height: 520 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // A few choices to make Din one's own, a step at a time: theme, layout,
    // effects. Opens by itself the first time
    // (src/lib/session/services/customizeAutoOpen.ts), and is pinned beside
    // Settings.
    id: 'customize',
    name: 'Customize',
    icon: '/icons/apps/customize.png',
    component: Customize,
    defaultSize: { width: 680, height: 640 },
    keywords: ['personalize', 'personalise', 'appearance', 'theme', 'welcome', 'get started', 'setup', 'look and feel', 'effects', 'dark mode'],
    singleInstance: true,
  },
  {
    // Adding an AI provider for the assistant, or reconnecting one, beside
    // Settings rather than over it. Hidden from the launcher; opened from
    // Settings → Assistant, the Assistant and the model picker with
    // providerWindowParams().
    id: PROVIDER_WINDOW_APP_ID,
    name: 'AI Provider',
    icon: '/icons/apps/settings.png',
    component: ProviderWindow,
    defaultSize: { width: 480, height: 560 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // Settings → Printers' Add printer, beside Settings rather than over it.
    // Hidden from the launcher; opened with addPrinterParams().
    id: ADD_PRINTER_APP_ID,
    name: 'Add a Printer',
    icon: '/icons/apps/settings.png',
    component: AddPrinterWindow,
    defaultSize: { width: 480, height: 520 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // Settings → Wi-Fi's Add network, and the sign-in a work or school
    // network asks for when it's joined, beside Settings rather than over
    // it. Hidden from the launcher; opened with wifiAddNetworkParams().
    id: WIFI_ADD_NETWORK_APP_ID,
    name: 'Add Network',
    icon: '/icons/apps/settings.png',
    component: WifiAddNetworkWindow,
    defaultSize: { width: 480, height: 600 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // A call on the user's phone, or a number to call (src/lib/phoneWindow.ts).
    // Hidden from the launcher; a call starting opens it, as do Messages,
    // Contacts and tel: links, which fill the number in and never dial it.
    id: PHONE_WINDOW_APP_ID,
    name: 'Phone',
    icon: '/icons/apps/messages.png',
    component: PhoneWindow,
    defaultSize: { width: 420, height: 680 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'messages',
    protocols: { tel: { params: { to: '%s' } } },
  },
  {
    // A saved network's Share: its QR code and password, to keep beside
    // whatever's joining it. Hidden from the launcher; opened with
    // wifiShareParams(uuid).
    id: WIFI_SHARE_APP_ID,
    name: 'Share Network',
    icon: '/icons/apps/settings.png',
    component: WifiShareWindow,
    defaultSize: { width: 400, height: 560 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // Settings → Themes' Save as Theme…, beside Settings rather than over
    // it. Hidden from the launcher; opened with saveThemeParams().
    id: SAVE_THEME_APP_ID,
    name: 'Save as Theme',
    icon: '/icons/apps/settings.png',
    component: SaveThemeWindow,
    defaultSize: { width: 480, height: 440 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // Publish to Nostr… for a cursor theme, icon theme, skin or browser
    // extension, a child of the window it's published from (Settings, the
    // App Store, the Web Browser) and under its tile (a `dockAs` launch
    // param). Hidden from the launcher; opened with usePublishThemePackage().
    id: PUBLISH_PACKAGE_APP_ID,
    name: 'Publish to Nostr',
    icon: '/icons/apps/app-store.png',
    component: PublishThemePackageWindow,
    defaultSize: { width: 520, height: 640 },
    floating: true,
    hidden: true,
    singleInstance: true,
  },
  {
    // Add Widgets…, from the desktop's right-click menu: Din's widgets live
    // on the wallpaper, widgets from Nostr and from folders. Hidden from the
    // launcher; the widgets' windows go under Customize in the Dock.
    id: WIDGET_GALLERY_APP_ID,
    name: 'Add Widgets',
    icon: '/icons/apps/customize.png',
    component: WidgetGalleryWindow,
    defaultSize: { width: 1000, height: 720 },
    hidden: true,
    singleInstance: true,
    dockAs: 'customize',
  },
  {
    // About This Widget, from a widget's right-click menu: who made it and
    // its permissions. A window per widget; opened with widgetWindowParams().
    id: ABOUT_WIDGET_APP_ID,
    name: 'About This Widget',
    icon: '/icons/apps/customize.png',
    component: AboutWidgetWindow,
    defaultSize: { width: 440, height: 600 },
    floating: true,
    hidden: true,
    instanceParam: 'widget',
    dockAs: 'customize',
  },
  {
    // A folder's widget's Publish to Nostr…. A window per widget; opened
    // with widgetWindowParams().
    id: PUBLISH_WIDGET_APP_ID,
    name: 'Publish Widget',
    icon: '/icons/apps/customize.png',
    component: PublishWidgetWindow,
    defaultSize: { width: 480, height: 640 },
    floating: true,
    hidden: true,
    instanceParam: 'widget',
    dockAs: 'customize',
  },
  {
    // One app's info, as Android's App info: from the Dock's, the taskbar's
    // and the apps menu's right-click menus. A window per app, with a tile
    // of its own wearing that app's icon with a cog (AppInfoWindow).
    // Hidden from the launcher; opened with appInfoParams(appId).
    id: APP_INFO_APP_ID,
    name: 'App Info',
    icon: '/icons/apps/settings.png',
    component: AppInfoWindow,
    defaultSize: { width: 440, height: 720 },
    floating: true,
    hidden: true,
    instanceParam: 'app',
  },
  {
    // Which app a nostr: link with no default opens in, as Android's
    // chooser: Just once or Always. Hidden from the launcher; opened by
    // useNostrLinks with openWithParams(uri).
    id: OPEN_WITH_APP_ID,
    name: 'Open With',
    icon: '/icons/apps/settings.png',
    component: OpenWithWindow,
    defaultSize: { width: 400, height: 480 },
    floating: true,
    hidden: true,
    singleInstance: true,
  },
  {
    // Connecting an app to the account (NIP-46), from Settings → Connected
    // apps or a nostrconnect:// link a page opened. Hidden from the
    // launcher; opened with connectAppParams().
    id: CONNECT_APP_APP_ID,
    name: 'Connect an App',
    icon: '/icons/apps/settings.png',
    component: ConnectAppWindow,
    defaultSize: { width: 480, height: 600 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'settings',
  },
  {
    // A program (ngit, a script the Assistant runs) asking to sign as the
    // user through nostrd: a window per request, under Settings, whose
    // Connected apps lists what's allowed always. Hidden from the launcher;
    // ProgramSignerHost opens it from the request's notification.
    id: PROGRAM_SIGNER_APP_ID,
    name: 'Signing Request',
    icon: '/icons/apps/settings.png',
    component: ProgramSignerWindow,
    defaultSize: { width: 420, height: 680 },
    floating: true,
    hidden: true,
    instanceParam: 'request',
    dockAs: 'settings',
  },
  {
    // A `din` command asking the user first (ctx.confirm: deleting, letting a
    // port through the firewall…), from the Assistant or a Terminal: a window
    // per question, so the desktop stays usable while it waits. Hidden from
    // the launcher; CommandHost opens it.
    id: COMMAND_CONFIRM_APP_ID,
    name: 'Allow?',
    icon: '/icons/apps/settings.png',
    component: CommandConfirmWindow,
    defaultSize: { width: 440, height: 340 },
    floating: true,
    hidden: true,
    instanceParam: 'request',
    dockAs: 'settings',
  },
  {
    // Printing a page or a file: a window per document, beside the rest of
    // the desktop rather than over it. Hidden from the launcher; the print
    // service (src/lib/session/services/print.ts) opens it with the document
    // in its launch params.
    id: PRINT_WINDOW_APP_ID,
    name: 'Print',
    icon: '/icons/apps/settings.png',
    component: PrintWindow,
    defaultSize: { width: 880, height: 640 },
    floating: true,
    hidden: true,
    dockAs: 'settings',
  },
  {
    // Choosing files to open, a folder, or where to save: a window per
    // request, over the window that asked. Hidden from the launcher;
    // FilePickerProvider opens it with the request in its launch params,
    // and a `dockAs` param putting it under the asking app's Dock tile.
    id: FILE_PICKER_APP_ID,
    name: 'Choose a File',
    icon: '/icons/apps/file-browser.png',
    component: FilePickerWindow,
    defaultSize: { width: 960, height: 600 },
    floating: true,
    hidden: true,
  },
  ...(getSignatureBridge() ? [{
    id: SIGNATURE_WINDOW_APP_ID,
    name: 'File Signatures',
    icon: '/icons/apps/file-browser.png',
    component: FileSignatureWindow,
    defaultSize: { width: 560, height: 420 },
    floating: true,
    hidden: true,
    dockAs: 'file-browser',
  }] : []),
  {
    // What's running and what it costs, and ending what won't quit.
    // Ctrl+Shift+Escape opens it from anywhere (src/lib/session/services/desktopHotkeys.ts).
    id: 'system-monitor',
    name: 'System Monitor',
    icon: '/icons/apps/system-monitor.png',
    component: SystemMonitor,
    defaultSize: { width: 880, height: 640 },
    keywords: ['task manager', 'activity monitor', 'processes', 'CPU', 'memory', 'force quit', 'kill', 'network', 'connections', 'bandwidth', 'requests'],
    singleInstance: true,
  },
  // Apps (nsites and Linux apps from Nostr), themes, cursors, icons and
  // skins. It renders strangers' listings, so it's an app of its own,
  // reaching the desktop through din.store (permission `store`). Launch
  // params `{ tab }`, `{ theme: naddr }`, `{ package: naddr }` and
  // `{ publishSkin }` (src/apps/app-store/AppStore.tsx).
  dinApp('app-store'),
  {
    // Adding an app from a folder, which allows what it asks for: the
    // desktop's, beside the App Store that chose the folder. Hidden; opened
    // by din.store.addFolderApp with the folder's `path`.
    id: FOLDER_APP_WINDOW_ID,
    name: 'Add an App',
    icon: '/icons/apps/app-store.png',
    component: FolderAppWindow,
    defaultSize: { width: 720, height: 560 },
    hidden: true,
    singleInstance: true,
    dockAs: 'app-store',
  },
  {
    // An AppImage that isn't installed, opened: what it is, Install and Open
    // (installAppImageParams).
    id: INSTALL_APPIMAGE_APP_ID,
    name: 'Install an App',
    icon: '/icons/apps/app-store.png',
    component: InstallAppImageWindow,
    defaultSize: { width: 480, height: 640 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'app-store',
  },
  {
    id: 'screenshot',
    name: 'Screenshot',
    icon: '/icons/apps/screenshot.png',
    keywords: ['screen recorder', 'screen recording', 'record screen', 'screencast', 'video', 'capture'],
    component: Screenshot,
    defaultSize: { width: 440, height: 400 },
    floating: true,
    // One shot at a time.
    singleInstance: true,
  },
  {
    // The Web Browser's "undock into separate window" inspector. Hidden from
    // the launcher; opened by the browser with the tab's WebContents id in
    // its launch params.
    id: 'devtools',
    name: 'Developer Tools',
    icon: '/icons/apps/devtools.png',
    component: DevTools,
    defaultSize: { width: 720, height: 560 },
    hidden: true,
  },
  {
    // A pop-up window a page opened (window.open with a size, like a sign-in
    // window). Hidden from the launcher; BrowserExtensionHost opens it with
    // the page's URL and opener in its launch params, at the size it asked.
    id: WEB_POPUP_APP_ID,
    name: 'Web Browser',
    icon: '/icons/apps/web-browser.png',
    component: WebPopup,
    defaultSize: { width: 500, height: 640 },
    floating: true,
    hidden: true,
    dockAs: 'web-browser',
  },
  {
    // Reviewing and installing a userscript, beside the browser rather than
    // over it. Hidden; opened with userscriptInstallParams().
    id: USERSCRIPT_INSTALL_APP_ID,
    name: 'Install Userscript',
    icon: '/icons/apps/web-browser.png',
    component: UserscriptInstallWindow,
    defaultSize: { width: 560, height: 600 },
    floating: true,
    hidden: true,
    singleInstance: true,
    dockAs: 'web-browser',
  },
  // One file opened from Files (a picture, a video, some text). Hidden
  // from the launcher; Files opens it with the file's path in its launch
  // params. Pictures and videos give their windows icons of their own.
  dinApp('preview'),
  {
    // Puts DinOS on the computer's disk. Hidden except on a live USB boot,
    // where InstalledAppsProvider shows it and the desktop opens it.
    id: 'installer',
    name: 'Install DinOS',
    icon: '/icons/apps/installer.png',
    component: Installer,
    defaultSize: { width: 640, height: 560 },
    hidden: true,
    singleInstance: true,
  },
  {
    // Hosts native windows that no installed app claims (a helper process,
    // an app started from a terminal). Opened only by the embedded display.
    id: 'native-window',
    name: 'Application',
    icon: NATIVE_APP_ICON,
    component: NativeWindowView,
    native: true,
    hidden: true,
  },
];

// Apps with a folder in src/apps/ but no place in the list above come last.
const listed = new Set(APPS.map((app) => app.id));
for (const id of dinManifests().keys()) {
  if (!listed.has(id)) (APPS as AppDefinition[]).push(dinApp(id));
}

/**
 * The Dock tile a window goes under: the app its launch params' `dockAs`
 * names, for a window that belongs to whichever app opened it (the file
 * picker), else its app's own `dockAs`, else its app's.
 */
export function windowTile(
  w: { appId: string; params?: Record<string, unknown> },
  lookup: (id: string) => AppDefinition | undefined = getApp,
): string {
  const own = w.params?.dockAs;
  if (typeof own === 'string' && own !== w.appId && lookup(own)) return own;
  return lookup(w.appId)?.dockAs ?? w.appId;
}

/** The built-in apps whose windows go under this app's Dock tile. */
export function appsDockedAs(id: string): string[] {
  return APPS.filter((app) => app.dockAs === id).map((app) => app.id);
}

/** Look up an app definition by id. */
export function getApp(id: string): AppDefinition | undefined {
  return APPS.find((app) => app.id === id);
}

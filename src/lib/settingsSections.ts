import {
  Accessibility,
  BatteryFull,
  Bell,
  Bluetooth,
  Bot,
  Bug,
  Clock,
  Cloud,
  Dock,
  FolderLock,
  Grid2x2,
  Info,
  KeyRound,
  Keyboard,
  LayoutDashboard,
  Link2,
  Monitor,
  Mouse,
  MousePointer2,
  PackagePlus,
  Palette,
  Printer,
  RefreshCw,
  Shield,
  Shapes,
  Smartphone,
  Sparkles,
  Sun,
  Volume2,
  Wifi,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { matchesAll } from '@/lib/settingsSearch';
import { WM_ACTIONS, WM_FIXED_HELP } from '@/lib/wmBindings';

export type SectionId =
  | 'wifi'
  | 'bluetooth'
  | 'phone'
  | 'display'
  | 'brightness'
  | 'power'
  | 'sound'
  | 'keyboard'
  | 'mouse'
  | 'printers'
  | 'datetime'
  | 'background'
  | 'firewall'
  | 'accessibility'
  | 'password'
  | 'notifications'
  | 'nostr'
  | 'drive'
  | 'connected'
  | 'assistant'
  | 'themes'
  | 'cursors'
  | 'icons'
  | 'effects'
  | 'windows'
  | 'desktop'
  | 'dock'
  | 'developers'
  | 'features'
  | 'about';

export type SectionGroup = 'Connections' | 'Appearance' | 'Personal' | 'Devices' | 'Account' | 'System';

export interface SettingsSection {
  id: SectionId;
  name: string;
  icon: LucideIcon;
  group: SectionGroup;
  search: string[];
}

/**
 * The sections, in sidebar order, under their group's heading; a group's
 * sections stay together. `search` is what Settings search matches
 * besides the name: the section's headings and setting labels, then words
 * people might search for that aren't on screen. Keep it in step with the
 * section when adding or renaming a setting.
 */
export const SECTIONS: SettingsSection[] = [
  {
    id: 'wifi',
    group: 'Connections',
    name: 'Wi-Fi',
    icon: Wifi,
    search: ['Add network', 'Saved networks', 'Network details', 'network', 'internet', 'wireless', 'WLAN', 'SSID', 'hotspot', 'connection'],
  },
  {
    id: 'bluetooth',
    group: 'Connections',
    name: 'Bluetooth',
    icon: Bluetooth,
    search: ['Connected devices', 'Saved devices', 'Devices nearby', 'Device details', 'pair', 'headphones', 'speaker', 'mouse', 'keyboard', 'wireless', 'device'],
  },
  {
    id: 'phone',
    group: 'Connections',
    name: 'Phone',
    icon: Smartphone,
    search: ['Connected phones', 'My phones', 'Phone details', 'Add a phone', 'Show Notifications', 'Sync Contacts', 'Allow access to messages', 'Fill in verification codes', 'one-time codes', 'sign-in codes', '2FA', 'autofill codes', 'Quick Share', 'Nearby Share', 'share files', 'AirDrop', 'Bluetooth', 'Messages', 'texts', 'SMS', 'iMessage', 'Phone Link', 'Android', 'iPhone', 'mobile', 'cell'],
  },
  {
    id: 'themes',
    group: 'Appearance',
    name: 'Themes',
    icon: Palette,
    search: ['Appearance', 'Sync with your profile theme', 'Windows and menus', 'Glass', 'Solid', 'transparency', 'frosted', 'blur', 'Your themes', 'theme', 'dark mode', 'light mode', 'colors', 'fonts', 'background', 'wallpaper', 'desktop picture'],
  },
  {
    id: 'cursors',
    group: 'Appearance',
    name: 'Cursors',
    icon: MousePointer2,
    search: ['Appearance', 'Cursor', 'Cursor style', 'Cursor size', 'Cursor effects', 'Trail', 'Click effect', 'Match theme color', 'Shake to find the pointer', 'shake', 'big pointer', 'Show Mouse', 'Fire Paint', 'Water', 'CursorFX', 'Compiz', 'mouse pointer'],
  },
  {
    id: 'icons',
    group: 'Appearance',
    name: 'Icons',
    icon: Shapes,
    search: ['Appearance', 'Icon theme', 'app icons', 'folder icons', 'file icons'],
  },
  {
    id: 'effects',
    group: 'Appearance',
    name: 'Effects',
    icon: Sparkles,
    search: ['Appearance', 'Motion and effects', 'Reduce motion', 'prefers-reduced-motion', 'Wobbly windows', 'Wobbly Picture-in-Picture', 'Minimize effect', 'Close effect', 'Cursor', 'Cursor effects', 'Trail', 'Click effect', 'Show Mouse', 'Fire Paint', 'Water', 'Typing', 'Power mode', 'Shake the window', 'Compiz', 'animation', 'animations', 'motion', 'genie', 'magic lamp', 'burn', 'explode', 'sparks'],
  },
  {
    id: 'windows',
    group: 'Personal',
    name: 'Windows',
    icon: LayoutDashboard,
    search: ['Tiling', 'Tile windows', 'Focus follows the pointer', 'focus follows mouse', 'hover', 'Gaps', 'Window effects', 'Wobbly windows', 'Minimize effect', 'Close effect', 'Workspace animation', 'Slide', 'Fade', 'switching workspaces', 'Keyboard shortcuts', 'Workspaces', ...WM_ACTIONS.map((a) => a.label), ...WM_FIXED_HELP.flatMap((g) => g.bindings.map((b) => b.label)), 'Hyprland', 'Omarchy', 'i3', 'sway', 'tiling window manager', 'virtual desktops', 'spaces', 'hotkeys', 'keybindings'],
  },
  {
    id: 'desktop',
    group: 'Personal',
    name: 'Desktop',
    icon: Grid2x2,
    search: ['Desktop icons', 'Show desktop icons', 'Icon size', 'Small', 'Medium', 'Large', 'Arrange', 'Sort by', 'Clean up', 'Show Desktop in Files', 'Desktop folder', 'shortcuts', 'launchers', 'files on the desktop', 'wallpaper'],
  },
  {
    id: 'dock',
    group: 'Personal',
    name: 'Dock & Taskbar',
    icon: Dock,
    search: ['Layout', 'Menu bar and Dock', 'Menu bar only', 'Menu bar layout', 'Hide Dock', 'Dock alignment', 'Show unpinned running apps', 'Taskbar', 'Taskbar position', 'Taskbar layout', 'Taskbar items', 'Reorder taskbar items', 'Clock position', 'Center clock', 'Start menu', 'Size', 'Magnification', 'Magnification level', 'Background', 'None', 'Modern', 'Classic', 'magnify', 'zoom', 'launcher', 'shelf', 'macOS', 'Windows', 'Windows 7', 'Windows Vista', 'Windows XP', 'Slim', 'Tall', 'Combine buttons', 'Separate windows', 'Workspaces', 'Show windows from all workspaces', 'Start orb', 'top bar', 'panel'],
  },
  {
    id: 'notifications',
    group: 'Personal',
    name: 'Notifications',
    icon: Bell,
    search: ['Do Not Disturb', 'Keep notifications in the list without popping them up. Urgent ones still show.', 'Apps and sites', 'Installed nsites and websites that asked to show notifications.', 'Turn off notifications', 'Mute', 'Block', 'Forget', 'permissions', 'alerts', 'quiet', 'silence'],
  },
  {
    id: 'assistant',
    group: 'Personal',
    name: 'Assistant',
    icon: Bot,
    search: ['AI providers', 'OpenCode', 'AI', 'agent', 'chat', 'model', 'API key', 'CPU', 'processor', 'cores', 'lowcpu'],
  },
  {
    id: 'display',
    group: 'Devices',
    name: 'Display',
    icon: Monitor,
    search: ['Zoom', 'Scale everything on the desktop up or down.', 'App zoom', 'Zoom another app', 'Reset zoom', 'Zoom in', 'Zoom out', 'Ctrl+Shift+=', 'Ctrl+Shift+-', 'Ctrl+Shift+0', 'AirPlay', 'monitor', 'screen', 'resolution', 'refresh rate', 'arrange', 'mirror', 'scaling', 'external display', 'projector', 'TV'],
  },
  {
    id: 'brightness',
    group: 'Devices',
    name: 'Brightness',
    icon: Sun,
    search: ['Night Light', "Warm the display's colors to reduce blue light.", 'Color temperature', 'Schedule', 'screen', 'dim', 'backlight', 'blue light'],
  },
  {
    id: 'sound',
    group: 'Devices',
    name: 'Sound',
    icon: Volume2,
    search: ['Output volume', 'Mute', 'Silence all output without losing your volume level.', 'Play feedback when volume is changed', 'beep', 'volume keys', 'Play a sound when Din starts', 'startup sound', 'chime', 'Output device', 'Input device', 'Input volume', 'Play a test tone', 'volume', 'audio', 'speaker', 'headphones', 'microphone', 'mic'],
  },
  {
    id: 'keyboard',
    group: 'Devices',
    name: 'Keyboard',
    icon: Keyboard,
    search: ['Keyboard layout', 'Layouts', 'Add Layout…', 'The layout everything on this computer types with.', 'Switch layouts', 'Ctrl+Space', 'input source', 'input menu', 'language', 'input', 'typing', 'QWERTY', 'Dvorak', 'Colemak', 'AZERTY', 'Grammar', 'Check grammar as you type', 'Suggest style improvements', 'English', 'Forget Ignored Issues', 'grammar check', 'proofreading', 'writing', 'style', 'Grammarly', 'Harper', 'dialect', 'British', 'American'],
  },
  {
    id: 'mouse',
    group: 'Devices',
    name: 'Mouse',
    icon: Mouse,
    search: ['Tracking speed', 'Scrolling speed', 'Scroll direction', 'Natural', 'Traditional', 'Secondary click', 'Middle click', 'Swipe with two fingers', 'Touchpad', 'Swipe between workspaces', 'Swipe with three fingers', 'three-finger swipe', 'Between pages', 'Between workspaces', 'Magic Mouse', 'pointer speed', 'right click', 'left-handed', 'gestures', 'back', 'forward', 'trackpad', 'touchpad', 'scroll wheel'],
  },
  {
    id: 'printers',
    group: 'Devices',
    name: 'Printers',
    icon: Printer,
    search: ['Add printer', 'Use as default', 'Print a test page', 'printing', 'print queue', 'scanner', 'CUPS'],
  },
  {
    id: 'power',
    group: 'Devices',
    name: 'Battery & Power',
    icon: BatteryFull,
    search: ['Battery', 'Power mode', 'Power profile', 'power saver', 'balanced', 'performance', 'charging', 'energy', 'Limit charging', 'charge limit', 'battery health', 'charger', 'charging slowly', 'lid', 'Lid closed', 'Keep running', 'sleep', 'clamshell', 'server'],
  },
  {
    id: 'password',
    group: 'Account',
    name: 'Password',
    icon: KeyRound,
    search: ['Current password', 'New password', 'Changing it here changes it everywhere.', 'lock screen', 'login', 'security', 'disk encryption', 'passphrase', 'Fingerprint unlock', 'Add fingerprint', 'biometrics', 'Running as administrator', 'Ask me to approve', 'Ask for the password', 'sudo', 'administrator', 'admin', 'root'],
  },
  {
    id: 'nostr',
    group: 'Account',
    name: 'Nostr & Storage',
    icon: Cloud,
    search: ['Encrypted sync', 'Relays', 'Blossom servers', 'Nostr links', 'Ask every time', 'sync', 'backup', 'cloud', 'media', 'uploads', 'NIP-65', 'NIP-21', 'default apps', 'open with'],
  },
  {
    id: 'drive',
    group: 'Account',
    name: 'Drive',
    icon: FolderLock,
    search: ['Din Drive', 'Set Up Drive', 'Trash', 'Empty Trash', 'Restore', 'Up to date', 'Syncing', 'cloud drive', 'Google Drive', 'Dropbox', 'files', 'sync', 'backup', 'encrypted', 'Blossom', 'storage'],
  },
  {
    id: 'connected',
    group: 'Account',
    name: 'Connected apps',
    icon: Link2,
    search: ['Connect an app', 'Sites and installed apps', 'Apps connected with a link', 'signer', 'bunker', 'Nostr Connect', 'remote signer', 'permissions', 'NIP-46'],
  },
  {
    id: 'accessibility',
    group: 'System',
    name: 'Accessibility',
    icon: Accessibility,
    search: ['Reduce motion', 'Reduce transparency', 'Increase contrast', 'Text size', 'Makes text larger without zooming everything else.', 'Zoom', 'Zoom the screen with the keyboard', 'Color filters', 'Color filter', 'Invert colors', 'Grayscale', 'Sticky keys', 'Slow keys', 'Bounce keys', 'magnifier', 'magnify', 'color blindness', 'colour blind', 'protanopia', 'deuteranopia', 'tritanopia', 'inverted', 'monochrome', 'black and white', 'a11y', 'animation', 'blur', 'glass', 'high contrast', 'larger text', 'font size', 'vision', 'low vision', 'motion sickness', 'vestibular'],
  },
  {
    id: 'background',
    group: 'System',
    name: 'Background Activity',
    icon: RefreshCw,
    search: ['Let apps refresh in the background', 'Scheduled', 'Run now', 'Pause', 'Resume', 'Remove', 'periodic sync', 'periodicSync', 'background refresh', 'background sync', 'service worker', 'cron', 'schedule', 'wake up', 'battery'],
  },
  {
    id: 'firewall',
    group: 'System',
    name: 'Firewall',
    icon: Shield,
    search: ['Allowed ports', 'Allow a port', 'What it’s for', 'Port', 'Protocol', 'TCP', 'UDP', 'Remote Login', 'SSH', 'sshd', 'authorized_keys', 'open a port', 'port forwarding', 'incoming connections', 'LocalSend', 'game server', 'server', 'iptables', 'security', 'network'],
  },
  {
    id: 'datetime',
    group: 'System',
    name: 'Date & Time',
    icon: Clock,
    search: ['Time', 'Set time automatically', 'Time zone', 'Clock', 'Clock format', 'Show the date in the menu bar', 'The weekday and date, beside the time.', 'Show seconds in the menu bar', 'The clock ticks every second.', '24-hour', '12-hour', 'calendar', 'timezone', 'map', 'location'],
  },
  {
    id: 'features',
    group: 'System',
    name: 'Optional Features',
    icon: PackagePlus,
    search: [
      'Install All', 'Install', 'Remove', 'Windows apps', 'Virtual machines', 'Dictation & transcripts', 'Web view for Linux apps', 'Linux containers',
      'Wine', 'QEMU', 'Whisper', 'WebKitGTK', 'Tauri', 'Podman', 'Docker', 'distrobox', 'add-ons', 'components', 'download', 'disk space', 'storage', 'packages',
      'Linux apps', 'Xvfb', 'Screen recording', 'wf-recorder', 'Archives', '7-Zip', 'RAR', 'Phones over USB', 'Print previews', 'dnf', 'apt',
    ],
  },
  {
    id: 'about',
    group: 'System',
    name: 'About',
    icon: Info,
    search: [
      'Updates', 'Firmware', 'version', 'update', 'upgrade', 'restart', 'DinOS', 'system information',
      'Name', 'Computer name', 'Rename', 'hostname', 'device name',
      'Update automatically', 'commit', 'source', 'branch', 'fork', 'repository',
      'Login screen', 'Use Din as your desktop', 'Log in to Din by default', 'Roll back', 'Remove from login screen',
      'session', 'display manager', 'GDM', 'LightDM', 'desktop environment',
      'Erase all data', 'Erase This Computer', 'factory reset', 'reset', 'wipe', 'start over',
    ],
  },
  {
    id: 'developers',
    group: 'System',
    name: 'Developers',
    icon: Bug,
    search: ['Trigger an error', 'Crash', 'debug', 'error boundary'],
  },
];

/** The sections that match every one of the (parsed) search terms, in sidebar order. */
export function matchingSections(terms: string[]): SettingsSection[] {
  return SECTIONS.filter((s) => matchesAll([s.name, ...s.search], terms));
}

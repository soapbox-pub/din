import type { NostrEvent, NostrFilter, NostrSigner } from '@nostrify/nostrify';
import type { AppConfig } from '@/contexts/AppContext';
import type { InstalledAppsManager } from '@/contexts/InstalledAppsContext';
import type { WidgetsContextValue } from '@/contexts/WidgetsContext';
import type { DesktopIconsContextValue } from '@/contexts/DesktopIconsContext';
import type { WindowActions, WindowState } from '@/hooks/useWindows';
import type { AppDefinition } from '@/lib/apps';
import type { ExtensionKeyStore } from '@/lib/themePackages';

/**
 * The `din` command's commands (docs/din-command.md): everything a user can
 * do on the desktop, as `din <area> <verb> [arguments]`. They run in the
 * desktop, calling what its own UI calls, so the command, the Assistant's
 * tools and Settings can't come apart.
 */

export type ParamType = 'string' | 'number' | 'integer' | 'boolean' | 'path';

export interface Param {
  name: string;
  type: ParamType;
  help: string;
  /** Taken in order, without its name; otherwise it's `--name value` (or `--name` / `--no-name` for a boolean). */
  positional?: boolean;
  /** May be left out. */
  optional?: boolean;
  /** Takes every positional argument left (a string list). */
  rest?: boolean;
  /** A flag that may be given more than once (`--server a --server b`), its values a list. */
  repeat?: boolean;
  choices?: readonly string[];
  min?: number;
  max?: number;
}

/** A command's arguments, parsed and checked against its params. */
export class Args {
  readonly values: Record<string, unknown>;
  constructor(values: Record<string, unknown>) {
    this.values = values;
  }
  has(name: string): boolean {
    return this.values[name] !== undefined;
  }
  string(name: string): string {
    const value = this.values[name];
    if (typeof value !== 'string') throw new CommandError(`Missing ${name}`, 'usage');
    return value;
  }
  optString(name: string): string | undefined {
    const value = this.values[name];
    return typeof value === 'string' ? value : undefined;
  }
  number(name: string): number {
    const value = this.values[name];
    if (typeof value !== 'number') throw new CommandError(`Missing ${name}`, 'usage');
    return value;
  }
  optNumber(name: string): number | undefined {
    const value = this.values[name];
    return typeof value === 'number' ? value : undefined;
  }
  bool(name: string): boolean {
    const value = this.values[name];
    if (typeof value !== 'boolean') throw new CommandError(`Missing ${name}`, 'usage');
    return value;
  }
  optBool(name: string): boolean | undefined {
    const value = this.values[name];
    return typeof value === 'boolean' ? value : undefined;
  }
  list(name: string): string[] {
    const value = this.values[name];
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  }
}

/** What a command answers: data for `--json` and the Assistant, and text for people. */
export interface CommandResult {
  data?: unknown;
  /** Printed instead of the data, when given. */
  text?: string;
}

/** Where a long command has got to: what it's doing, and how far along, when known. */
export interface CommandProgress {
  text: string;
  percent?: number;
}

/** A failure to report: `usage` for a command used wrongly (exit 2), else it failed (exit 1). */
export class CommandError extends Error {
  readonly kind: 'usage' | 'failed';
  constructor(message: string, kind: 'usage' | 'failed' = 'failed') {
    super(message);
    this.kind = kind;
  }
}

/** nostr: links' default apps, as Settings → Nostr & Storage has them (useNostrLinks). */
export interface NostrLinksControl {
  /** The app each kind opens in without asking, by kind. */
  readonly defaults: Readonly<Record<string, string>>;
  /** The apps that open a kind (null: any). */
  handlersFor(kind: number | null): AppDefinition[];
  /** Make an app the default for a kind, or (null) ask again. */
  setDefault(kind: number, appId: string | null): void;
}

/** Where other schemes' links (bitcoin:, monero:, …) open, as Settings → Nostr & Storage has it (useSchemeLinks). */
export interface SchemeLinksControl {
  /** The schemes some app opens. */
  readonly schemes: readonly string[];
  /** The apps that open a scheme's links. */
  handlersFor(scheme: string): AppDefinition[];
  /** The one a scheme's links open in without asking, chosen with Always. */
  defaultFor(scheme: string): AppDefinition | undefined;
  /** Make an app the one a scheme's links open in, or (null) ask again. */
  setDefault(scheme: string, appId: string | null): void;
}

/** The desktop as commands see it, always as it is now. */
export interface CommandContext {
  readonly config: AppConfig;
  updateConfig: (updater: (current: Partial<AppConfig>) => Partial<AppConfig>) => void;
  readonly windows: readonly WindowState[];
  readonly actions: WindowActions;
  readonly apps: InstalledAppsManager;
  setAppPinned(id: string, keep: boolean): void;
  /** Pin one app in another's place, where that was pinned. */
  replacePin(from: string, to: string): void;
  readonly widgets: WidgetsContextValue;
  readonly desktopIcons: DesktopIconsContextValue;
  /** The workspace each monitor shows, by work area id. */
  readonly workspaces: Readonly<Record<string, number>>;
  /** The monitors' work area ids. */
  readonly monitors: readonly string[];
  /** The signed-in account's pubkey (hex). */
  readonly pubkey: string | undefined;
  /** The keys the user's own extensions are signed with, for publishing them (useExtensionKeys). */
  readonly extensionKeys?: ExtensionKeyStore;
  /** Which apps open nostr: links, and the default for each kind (useNostrLinks). */
  readonly nostrLinks?: NostrLinksControl;
  /** Which apps open other schemes' links, and the one each opens in without asking (useSchemeLinks). */
  readonly schemeLinks?: SchemeLinksControl;
  /** The signed-in account's signer, for what signs without publishing (a NIP-98 request). */
  readonly signer?: NostrSigner;
  /** Every account signed in to Din with its signer, the signed-in one first, for commands that act as another (--as). */
  readonly accounts?: readonly { pubkey: string; signer: NostrSigner }[];
  /** Sign and publish an event as the signed-in account. */
  publish(template: { kind: number; content: string; tags: string[][] }): Promise<unknown>;
  /** Upload a file to the account's Blossom servers; resolves with its NIP-94 tags. */
  upload(file: File): Promise<string[][]>;
  /** Ask the user's read relays (and the App Store's) for events. */
  query(filters: NostrFilter[]): Promise<NostrEvent[]>;
  /** Ask these relays, and only these, for events. */
  queryRelays?(relays: string[], filters: NostrFilter[]): Promise<NostrEvent[]>;
  /** Send a signed event to these relays, saying what each one answered. */
  broadcast?(event: NostrEvent, relays: string[]): Promise<{ url: string; ok: boolean; error?: string }[]>;
  /** Open a link as the desktop routes clicked ones (an installed app, the Web Browser, Mail…). */
  openUrl(url: string): void;
  /** Ask the user on screen; resolves with their answer. For what gives trust away or can't be undone. */
  confirm(request: { title: string; description: string; action: string; destructive?: boolean }): Promise<boolean>;
  /**
   * Ask on screen with two ways to say yes: `action` (Allow) and the broader
   * `alternative` (Allow All for This Conversation). Resolves with the one
   * pressed, or null for Don't Allow.
   */
  choose?(request: { title: string; description: string; action: string; alternative: string }): Promise<'action' | 'alternative' | null>;
  /** Say how a long command is getting on, for the `din` command to show while it waits. */
  progress?(update: CommandProgress): void;
  /** Where the command was run, for relative paths; empty when unknown. */
  readonly cwd: string;
  /** The Assistant conversation that ran it, if one did, for sudo to ask there. */
  readonly session?: string;
}

export interface Command {
  /** The area and verb, e.g. `['wifi', 'connect']`. */
  path: readonly [string, string];
  summary: string;
  params: readonly Param[];
  run(args: Args, ctx: CommandContext): Promise<CommandResult | void> | CommandResult | void;
  /**
   * Run by the `din` command itself rather than the desktop (it streams, or
   * holds a window open); listed here for help.
   */
  client?: boolean;
  /** The area's own command: `din <area> [arguments]` runs it too. */
  bare?: boolean;
}

export interface Area {
  name: string;
  summary: string;
  commands: Command[];
}

/** A command as `din help --json` and the Assistant's tools describe it. */
export interface CommandSpec {
  path: readonly [string, string];
  summary: string;
  params: readonly Param[];
  client?: boolean;
  bare?: boolean;
}

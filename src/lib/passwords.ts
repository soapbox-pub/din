/**
 * Typed access to Passwords, Din's password manager (electron/passwords.mts):
 * `window.dinos.passwords` on the desktop, `din.system.passwords` in the
 * Passwords app. The vault is a KeePass file that only Electron main holds
 * open; these calls get items out of it one at a time.
 *
 * The browser's autofill (`suggestions`, `offers`, `choose`, …) is the
 * desktop's alone: main refuses those calls from apps.
 */

export interface PasswordsState {
  exists: boolean;
  locked: boolean;
  /** Where the vault is. */
  file: string;
  /** Whether it opens at login, from its kept key. */
  autoUnlock: boolean;
  /** Sites (origins) the browser never offers to save a password for. */
  never: string[];
  /** Whether the computer has a password a new vault can be made with (`createWithComputerPassword`). */
  computerPassword: boolean;
}

export interface PasswordSummary {
  id: string;
  title: string;
  username: string;
  url: string;
  groupId: string;
  kind: 'login' | 'note' | 'card';
  favorite: boolean;
  /** Whether it has a verification code (TOTP). */
  otp: boolean;
  /** Whether that's all it has: an authenticator app's code on its own, with nothing to sign in with. */
  codeOnly: boolean;
  /** Whether it has a passkey. */
  passkey: boolean;
  /** A card's network, last four digits and expiry ("MM/YY"): never its number. */
  card: CardSummary | null;
  trashed: boolean;
  created: number;
  modified: number;
}

export interface CardSummary {
  /** "Visa", "Mastercard", "American Express"…, or "Card". */
  brand: string;
  last4: string;
  expiry: string;
}

/** A payment card's details, as kept in an item's fields (KeePass has no card type). */
export interface CardDetails {
  holder: string;
  /** Digits only. */
  number: string;
  /** "01" to "12", or empty. */
  expMonth: string;
  /** Four digits, or empty. */
  expYear: string;
  code: string;
}

export interface PasswordField {
  name: string;
  value: string;
  protected: boolean;
}

export interface PasswordItem extends PasswordSummary {
  password: string;
  notes: string;
  /** An otpauth:// URI or a bare base32 secret. */
  otpUri: string;
  fields: PasswordField[];
  tags: string[];
  /** Its passkey, which the Web Browser signs in with: the site (relying party) it's for, and the account. */
  passkeyDetails: { rpId: string; username: string } | null;
  /** A card's details; its fields aren't in `fields`. */
  cardDetails: CardDetails | null;
}

export interface PasswordItemInput {
  /** Absent for a new item. */
  id?: string;
  groupId?: string;
  title: string;
  username: string;
  password: string;
  url: string;
  notes: string;
  otpUri: string;
  fields: PasswordField[];
  favorite: boolean;
  /** Makes the item a card, with these details. */
  card?: CardDetails | null;
}

export interface PasswordGroup {
  id: string;
  name: string;
  /** Null for a top-level folder. */
  parentId: string | null;
  depth: number;
  /** The recycle bin: Recently Deleted. */
  trash: boolean;
}

export interface PasswordList {
  /** The vault's top folder, which new items go in. */
  rootId: string;
  items: PasswordSummary[];
  groups: PasswordGroup[];
}

/**
 * One change in a `batch`. A folder made in the batch is named by `ref`
 * ("new:<ref>") where later operations take a folder's id.
 */
export type PasswordsOperation =
  | { op: 'save'; item: PasswordItemInput }
  | { op: 'move'; id: string; groupId: string }
  | { op: 'favorite'; id: string; favorite: boolean }
  | { op: 'trash'; id: string }
  | { op: 'restore'; id: string }
  | { op: 'createGroup'; name: string; parentId?: string; ref?: string }
  | { op: 'renameGroup'; id: string; name: string }
  | { op: 'deleteGroup'; id: string };

export interface PasswordsBatchResult {
  /** Each operation's id: the item saved, or the folder made; '' for the rest. */
  ids: string[];
}

export interface GenerateOptions {
  /** `apple`: three hyphenated groups of six letters, one a capital and one a digit. */
  style?: 'apple' | 'random';
  length?: number;
  numbers?: boolean;
  symbols?: boolean;
}

/** What `copy` puts on the clipboard. Passwords and codes are cleared from it after 90 seconds. */
export type CopyField = 'username' | 'password' | 'otp' | 'url' | 'notes' | 'cardNumber' | 'cardExpiry' | 'cardCode' | 'cardholder' | { field: string };

export interface PasswordsImportOptions {
  /** The file's name, which a KeePass file's folder is named after. */
  name: string;
  /** A KeePass file's password. */
  password?: string;
  /** A KeePass file's key file. */
  keyFile?: ArrayBuffer;
}

export interface PasswordsImportResult {
  /** Where it came from: "KeePass", "Google Passwords", "Bitwarden", "CSV"… */
  source: string;
  added: number;
  /** Items the vault already had. */
  skipped: number;
  /** Verification codes put on logins the vault already had, rather than added as items. */
  attached: number;
  /** Verification codes left out, of a kind Passwords can't work out. */
  unsupported: number;
  /** The folder a KeePass file's items went in; null when they went in at the top. */
  folderId: string | null;
}

/** Whether a file is a KeePass database (KDBX), by its first bytes. */
export function isKdbx(head: Uint8Array): boolean {
  return [0x03, 0xd9, 0xa2, 0x9a].every((b, i) => head[i] === b);
}

export interface PasswordsBridge {
  /** Tries the kept key first, while the vault is locked and wasn't locked by hand. */
  state(): Promise<PasswordsState>;
  create(password: string): Promise<void>;
  /** Make the vault with the computer's password, once it's checked to be that. */
  createWithComputerPassword(password: string): Promise<void>;
  unlock(password: string): Promise<void>;
  lock(): Promise<void>;
  setAutoUnlock(on: boolean): Promise<void>;
  forgetNever(origin: string): Promise<void>;
  changePassword(old: string, next: string): Promise<void>;
  list(): Promise<PasswordList>;
  get(id: string): Promise<PasswordItem>;
  /** Resolves with the item's id. */
  save(item: PasswordItemInput): Promise<string>;
  /**
   * Many changes at once: all checked before any is made (one bad id and
   * nothing changes), then saved together.
   */
  batch(operations: PasswordsOperation[]): Promise<PasswordsBatchResult>;
  setFavorite(id: string, favorite: boolean): Promise<void>;
  move(id: string, groupId: string): Promise<void>;
  /** To Recently Deleted, or for good from there. */
  trash(id: string): Promise<void>;
  restore(id: string): Promise<void>;
  /** Take an item's passkey out of it, leaving the rest. */
  removePasskey(id: string): Promise<void>;
  deleteForever(id: string): Promise<void>;
  emptyTrash(): Promise<void>;
  createGroup(name: string, parentId?: string): Promise<string>;
  renameGroup(id: string, name: string): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  /**
   * Add what's in a file to the vault: a KeePass file (KDBX 3 or 4, with its
   * password or key file), into a folder named after it; or another app's
   * export: a CSV from Google Passwords, Chrome, Firefox, Safari, Apple
   * Passwords, Bitwarden, 1Password, LastPass, KeePassXC, Proton Pass and the
   * like, read by its header row, or Bitwarden's or Aegis's unencrypted JSON.
   * Items the vault already has are skipped, and Aegis's verification codes
   * go on the logins they're for.
   */
  import(data: ArrayBuffer, options: PasswordsImportOptions): Promise<PasswordsImportResult>;
  generate(options?: GenerateOptions): Promise<string>;
  copy(id: string, field: CopyField): Promise<void>;
  onChanged(callback: (state: PasswordsState) => void): () => void;
}

/** A login field's place in its frame, as fractions of the frame's viewport. */
export interface FieldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Logins (or cards) for the field the cursor just went into, for the desktop to show below it. */
export interface PasswordSuggestion {
  requestId: number;
  wcId: number;
  /** False when the field's place in the page isn't known (`rect` is its frame's): the list goes at the top of the page. */
  mainFrame: boolean;
  rect: FieldRect;
  kind: 'username' | 'password' | 'new-password' | 'one-time-code' | 'card';
  /** The page's site; for a card, the page's own even when the field is in its payment provider's frame. */
  site: string;
  items: { id: string; title: string; username: string }[];
  /** For a card field: the vault's cards, newest first. */
  cards: ({ id: string; title: string } & CardSummary)[];
  /** The vault is locked: offer to unlock it. */
  locked: boolean;
  /** A strong password to offer, for a new-password field. */
  generated: string | null;
  /** For a verification code field: the codes in the user's texts and mail lately, newest first (electron/verification-codes.mts). */
  codes: { id: string; source: 'messages' | 'mail'; code: string; from: string; time: number }[];
}

/** A submitted login the vault doesn't have, or has with another password. */
export interface PasswordOffer {
  offerId: number;
  wcId: number;
  site: string;
  username: string;
  update: boolean;
  /** A card the page took (its network, last four digits and expiry, never its number), to save as a card instead of a login. */
  card?: CardSummary;
}

export type SuggestionChoice =
  | { type: 'login'; id: string }
  | { type: 'card'; id: string }
  | { type: 'generated' }
  | { type: 'code'; id: string }
  | { type: 'dismiss' };

/** What filling a page did: the frames on the login's site it asked, and which fields ended up holding what was filled. */
export interface PageFill {
  frames: number;
  username: boolean;
  password: boolean;
  code: boolean;
}

/** The desktop's extras: the browser's toolbar and autofill. */
export interface PasswordsDesktopBridge extends PasswordsBridge {
  /** The logins saved for a page's site. */
  siteLogins(url: string): Promise<PasswordSummary[]>;
  /** Fill a login into a page's login form (its frames on the login's site). Resolves how many frames were asked and which fields took it. */
  fillPage(wcId: number, id: string): Promise<PageFill>;
  /** Fill a login's current verification code into a page's code field, in its frames on the login's site. */
  fillPageCode(wcId: number, id: string): Promise<PageFill>;
  /**
   * Fill the newest verification code from the user's texts or mail (those the autofill offers) into a page's code
   * field, waiting up to `wait` ms for one if none came lately. `sent` says whose it was, never the code.
   */
  fillPageRecentCode(wcId: number, wait: number): Promise<PageFill & { sent: { source: 'messages' | 'mail'; from: string; time: number } | null }>;
  choose(requestId: number, choice: SuggestionChoice): Promise<void>;
  highlight(requestId: number, highlighted: boolean): Promise<void>;
  answerOffer(offerId: number, answer: 'save' | 'never' | 'dismiss', username?: string): Promise<void>;
  onSuggest(callback: (suggestion: PasswordSuggestion) => void): () => void;
  onHide(callback: (requestId: number) => void): () => void;
  /** The page lost the keyboard while showing these suggestions: to a click on them, or to something else. */
  onPageBlur(callback: (requestId: number) => void): () => void;
  onKey(callback: (event: { requestId: number; key: 'ArrowDown' | 'ArrowUp' | 'Enter' | 'Escape' }) => void): () => void;
  onOffer(callback: (offer: PasswordOffer) => void): () => void;
  onOfferGone(callback: (offerId: number) => void): () => void;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    passwords?: PasswordsDesktopBridge;
  }
}

/** Passwords, or undefined outside Electron (or in an app without the permission). */
export function getPasswordsBridge(): PasswordsBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  // The app has it through window.din; the desktop, through window.dinos.
  return window.din?.system.passwords ?? window.dinos?.passwords;
}

/** The desktop's Passwords, with the browser's autofill. */
export function getPasswordsDesktopBridge(): PasswordsDesktopBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.passwords;
}

/** Strip Electron's IPC error prefix so users see just the underlying message. */
export function cleanPasswordsError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
}

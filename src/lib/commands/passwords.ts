import { assistantApi, SECRET_NAME } from '@/lib/assistant';
import { getFsBridge } from '@/lib/fs';
import {
  getPasswordsBridge,
  type CardDetails,
  type PasswordField,
  type PasswordGroup,
  type PasswordItem,
  type PasswordItemInput,
  type PasswordList,
  type PasswordsBridge,
  type PasswordsOperation,
  type PasswordSummary,
} from '@/lib/passwords';
import { parseTotp, totpCode } from '@/shared/totp';
import { CommandError, type Area, type Args, type CommandContext, type Param } from './types';
import { call, cleanError, command, need } from './util';

/**
 * `din passwords`: Passwords' vault (electron/passwords.mts), for the
 * Assistant alone. It lists, shows, adds, edits and organizes items (many at
 * once, in one save), and reads one by handing its secret values to the
 * conversation as secrets (os/opencode/plugins/din/secrets.ts): environment
 * variables of its shell commands, never shown in it. Nothing here prints a
 * password, a note, a verification code or a card's number or code.
 *
 * Only the Assistant: the vault is out of reach of the user's other
 * programs (its key is sealed by dindaemon), and `ctx.session` is there only
 * when the Assistant's server ran the command, as the kernel says (main's
 * caller lookup). Reading an item asks the user on screen, per item, unless
 * they allowed all of them for the conversation.
 */

const APP_ID = 'passwords';

// ---------------------------------------------------------------------------
// The vault
// ---------------------------------------------------------------------------

export function assistantSession(ctx: CommandContext): string {
  if (!ctx.session) {
    throw new CommandError('Only the Assistant can use din passwords: open Passwords to see or change what’s in it');
  }
  return ctx.session;
}

/** The bridge, with the vault open; else why not (and Passwords opened to unlock it). */
export async function vault(ctx: CommandContext): Promise<PasswordsBridge> {
  assistantSession(ctx);
  return openVault(ctx);
}

/** The same whoever runs the command: only for what puts a secret in, and tells nothing of what's there. */
export async function openVault(ctx: CommandContext): Promise<PasswordsBridge> {
  const bridge = need(getPasswordsBridge(), 'Passwords');
  const state = await call(bridge.state());
  if (!state.exists) throw new CommandError('There’s no vault yet: the user has to set Passwords up first');
  if (state.locked) {
    ctx.actions.open(APP_ID);
    throw new CommandError('Passwords is locked: the user has to unlock it (Passwords is open for them to)');
  }
  return bridge;
}

/** The list, with each folder's path ("Work/Clients") by its id. */
interface Vault {
  list: PasswordList;
  paths: Map<string, string>;
  trashId: string | null;
}

async function load(bridge: PasswordsBridge): Promise<Vault> {
  const list = await call(bridge.list());
  const byId = new Map(list.groups.map((g) => [g.id, g]));
  const paths = new Map<string, string>([[list.rootId, '']]);
  const pathOf = (g: PasswordGroup): string => {
    const known = paths.get(g.id);
    if (known !== undefined) return known;
    const parent = g.parentId ? byId.get(g.parentId) : undefined;
    const path = parent ? `${pathOf(parent)}/${g.name}` : g.name;
    paths.set(g.id, path);
    return path;
  };
  list.groups.forEach(pathOf);
  return { list, paths, trashId: list.groups.find((g) => g.trash)?.id ?? null };
}

/** A site's host from a saved URL ("https://www.github.com/login" → "github.com"). */
export function passwordHost(url: string): string {
  if (!url) return '';
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function itemName(item: Pick<PasswordSummary, 'title' | 'url'>): string {
  return item.title.trim() || passwordHost(item.url) || 'Untitled';
}

/**
 * An item by its id, or by its title, site or username: whole first, then
 * in part. Deleted ones only with `trashed`. Ambiguity lists what matched.
 */
function findItem(v: Vault, query: string, trashed = false): PasswordSummary {
  const items = v.list.items.filter((i) => i.trashed === trashed);
  const byId = v.list.items.find((i) => i.id.toLowerCase() === query.toLowerCase());
  if (byId) return byId;
  const q = query.trim().toLowerCase();
  const keys = (i: PasswordSummary) => [i.title, passwordHost(i.url), i.url, i.username].map((k) => k.toLowerCase());
  const exact = items.filter((i) => keys(i).includes(q));
  if (exact.length === 1) return exact[0];
  const found = exact.length > 1 ? exact : items.filter((i) => keys(i).some((k) => k.includes(q)));
  if (found.length === 1) return found[0];
  const where = trashed ? ' in Recently Deleted' : '';
  if (found.length === 0) throw new CommandError(`No item${where} matches “${query}”`);
  const shown = found.slice(0, 12).map((i) => `  ${i.id}  ${describe(v, i)}`);
  if (found.length > 12) shown.push(`  … and ${found.length - 12} more`);
  throw new CommandError(`“${query}” matches ${found.length} items${where}; name one by its id:\n${shown.join('\n')}`);
}

/** A folder by its id or path ("Work/Clients"), or its name where that's one folder's; "/" is the top. */
function findFolder(v: Vault, query: string): string {
  const q = query.trim().replace(/^\/+|\/+$/g, '');
  if (!q || q.toLowerCase() === 'top') return v.list.rootId;
  const folders = v.list.groups.filter((g) => !g.trash && !inTrash(v, g.id));
  const byId = folders.find((g) => g.id === q);
  if (byId) return byId.id;
  const lower = q.toLowerCase();
  const byPath = folders.filter((g) => v.paths.get(g.id)?.toLowerCase() === lower);
  if (byPath.length === 1) return byPath[0].id;
  const byName = folders.filter((g) => g.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) throw new CommandError(`More than one folder is called “${query}”: ${byName.map((g) => v.paths.get(g.id)).join(', ')}; give its path`);
  throw new CommandError(`No folder “${query}”; din passwords folders lists them`);
}

function inTrash(v: Vault, groupId: string): boolean {
  const byId = new Map(v.list.groups.map((g) => [g.id, g]));
  for (let g = byId.get(groupId); g; g = g.parentId ? byId.get(g.parentId) : undefined) if (g.trash) return true;
  return false;
}

function folderPath(v: Vault, groupId: string): string {
  return v.paths.get(groupId) ?? '';
}

/** One line about an item, without anything secret. */
function describe(v: Vault, i: PasswordSummary): string {
  const parts = [itemName(i)];
  if (i.kind === 'card' && i.card) parts.push(`${i.card.brand} •••• ${i.card.last4}${i.card.expiry ? `, expires ${i.card.expiry}` : ''}`);
  if (i.kind === 'note') parts.push('secure note');
  if (i.username) parts.push(i.username);
  const site = passwordHost(i.url);
  if (site && site !== i.title.trim()) parts.push(site);
  const folder = folderPath(v, i.groupId);
  if (folder && !i.trashed) parts.push(`in ${folder}`);
  const flags = [i.favorite && 'favorite', i.otp && 'code', i.passkey && 'passkey'].filter(Boolean);
  if (flags.length) parts.push(`[${flags.join(', ')}]`);
  return parts.join(' · ');
}

function summaryData(v: Vault, i: PasswordSummary) {
  return {
    id: i.id,
    title: i.title,
    kind: i.kind,
    username: i.username,
    url: i.url,
    folder: folderPath(v, i.groupId),
    folderId: i.groupId,
    favorite: i.favorite,
    code: i.otp,
    passkey: i.passkey,
    card: i.card,
    trashed: i.trashed,
    created: i.created ? new Date(i.created).toISOString() : null,
    modified: i.modified ? new Date(i.modified).toISOString() : null,
  };
}

/** An item as `save` takes it, to change and save back. */
function inputOf(item: PasswordItem): PasswordItemInput {
  return {
    id: item.id,
    groupId: item.groupId,
    title: item.title,
    username: item.username,
    password: item.password,
    url: item.url,
    notes: item.notes,
    otpUri: item.otpUri,
    fields: item.fields.map((f) => ({ ...f })),
    favorite: item.favorite,
    // Always the card it has: saving without it drops its fields.
    card: item.cardDetails ? { ...item.cardDetails } : null,
  };
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const RESERVED = /^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|TERM|LANG|TMPDIR|IFS|PS[1-4]|LD_.*|LC_.*|XDG_.*|DBUS_.*|OPENCODE.*|AGENT|AI_AGENT|BASH_.*|ZDOTDIR|ENV)$/;

/** A variable name made of an item's name and a field's: GITHUB_COM_PASSWORD. */
function secretName(item: Pick<PasswordSummary, 'title' | 'url'>, field: string): string {
  const stem = itemName(item)
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 40);
  const suffix = field.replace(/^field:/, '').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase();
  let out = [stem, suffix].filter(Boolean).join('_') || 'SECRET';
  if (/^\d/.test(out) || RESERVED.test(out)) out = `PW_${out}`;
  return out.slice(0, 64);
}

function checkSecretName(value: string): string {
  if (!SECRET_NAME.test(value)) throw new CommandError(`Not a variable’s name: ${value} (letters, digits and _, not starting with a digit)`, 'usage');
  if (RESERVED.test(value.toUpperCase())) throw new CommandError(`${value} is the shell’s own variable; pick another name`, 'usage');
  return value;
}

/** Give the conversation a secret. */
async function putSecret(session: string, variable: string, value: string): Promise<void> {
  await call(assistantApi.setSecret(session, variable, value));
}

const USE = 'Use them by reference ("$NAME") in commands from the next one on; their values are never shown in the conversation.';

/** What the user allowed each conversation to read: every item, or these fields of these items. */
const grants = new Map<string, { all: boolean; items: Map<string, Set<string>> }>();

const FIELD_WORDS: Record<string, string> = {
  password: 'password',
  username: 'username',
  notes: 'notes',
  otp: 'verification code',
  'otp-uri': 'verification code’s setup key',
  'card-number': 'card number',
  'card-code': 'card’s security code',
  'card-holder': 'cardholder’s name',
  'card-expiry': 'card’s expiry date',
};

function fieldWords(field: string): string {
  return field.startsWith('field:') ? `“${field.slice(6)}” field` : FIELD_WORDS[field] ?? field;
}

function listWords(words: string[]): string {
  return words.length <= 1 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * Uses that a field the Assistant was given covers: having the password,
 * it may as well have it filled in for it (din browser fill-login), but not
 * the other way round.
 */
const COVERED_BY: Record<string, string> = { fill: 'password', 'fill-code': 'otp' };

/**
 * Whether the user lets this conversation have these fields of the item
 * (or, as `fill` and `fill-code`, have them filled into its own site):
 * asked on screen unless allowed before, with the question given or one
 * about reading them.
 */
export async function allowed(
  ctx: CommandContext,
  session: string,
  item: PasswordSummary,
  fields: string[],
  question?: { title: string; description: string },
): Promise<boolean> {
  let grant = grants.get(session);
  if (grant?.all) return true;
  const had = grant?.items.get(item.id);
  if (had && fields.every((f) => had.has(f) || (COVERED_BY[f] !== undefined && had.has(COVERED_BY[f])))) return true;
  const title = question?.title ?? `Give the Assistant ${itemName(item)}’s ${listWords(fields.map(fieldWords))}?`;
  const description = question?.description
    ?? 'It becomes a secret of this conversation: the Assistant can use it in the commands it runs, but it isn’t shown in the conversation.';
  const answer = ctx.choose
    ? await ctx.choose({ title, description, action: 'Allow', alternative: 'Allow All in This Conversation' })
    : (await ctx.confirm({ title, description, action: 'Allow' })) ? 'action' : null;
  if (!answer) return false;
  if (!grant) grants.set(session, (grant = { all: false, items: new Map() }));
  if (answer === 'alternative') grant.all = true;
  else grant.items.set(item.id, new Set([...(had ?? []), ...fields]));
  return true;
}

async function fieldValue(item: PasswordItem, field: string): Promise<string> {
  const card = item.cardDetails;
  switch (field) {
    case 'password': return item.password;
    case 'username': return item.username;
    case 'notes': return item.notes;
    case 'otp-uri': return item.otpUri;
    case 'otp': {
      const params = item.otpUri ? parseTotp(item.otpUri) : null;
      if (item.otpUri && !params) throw new CommandError(`${itemName(item)}’s verification code isn’t one Passwords can work out`);
      return params ? totpCode(params) : '';
    }
    case 'card-number': return card?.number ?? '';
    case 'card-code': return card?.code ?? '';
    case 'card-holder': return card?.holder ?? '';
    case 'card-expiry': return card && (card.expMonth || card.expYear) ? `${card.expMonth}/${card.expYear}` : '';
  }
  if (field.startsWith('field:')) {
    const wanted = field.slice(6);
    const found = item.fields.find((f) => f.name === wanted) ?? item.fields.find((f) => f.name.toLowerCase() === wanted.toLowerCase());
    if (!found) throw new CommandError(`${itemName(item)} has no field “${wanted}”`);
    return found.value;
  }
  throw new CommandError(`Not a field: ${field} (${[...Object.keys(FIELD_WORDS), 'field:<name>'].join(', ')})`, 'usage');
}

// ---------------------------------------------------------------------------
// Adding and editing
// ---------------------------------------------------------------------------

const FIELD_FLAGS: Param[] = [
  { name: 'title', type: 'string', optional: true, help: 'Its name' },
  { name: 'username', type: 'string', optional: true, help: 'The username or email it signs in with' },
  { name: 'password', type: 'string', optional: true, help: 'The password: pass a secret by reference ("$TOKEN"), never written out' },
  { name: 'url', type: 'string', optional: true, help: 'The website' },
  { name: 'notes', type: 'string', optional: true, help: 'Its notes (replacing any)' },
  { name: 'otp', type: 'string', optional: true, help: 'Its verification code’s setup key: an otpauth:// URI or a base32 secret ("" takes it off)' },
  { name: 'field', type: 'string', optional: true, repeat: true, help: 'A field of its own, name=value ("name=" takes it off)' },
  { name: 'secret-field', type: 'string', optional: true, repeat: true, help: 'A hidden field of its own, name=value' },
  { name: 'folder', type: 'string', optional: true, help: 'The folder it goes in, by its path or id ("/" is the top)' },
  { name: 'favorite', type: 'boolean', optional: true, help: 'Whether it’s in Favorites' },
  { name: 'card-number', type: 'string', optional: true, help: 'A card’s number' },
  { name: 'card-expiry', type: 'string', optional: true, help: 'A card’s expiry date, MM/YYYY or MM/YY' },
  { name: 'card-code', type: 'string', optional: true, help: 'A card’s security code' },
  { name: 'card-holder', type: 'string', optional: true, help: 'The name on a card' },
  { name: 'generate', type: 'boolean', optional: true, help: 'Make up a strong password, put in the conversation’s secrets too (never printed)' },
  { name: 'length', type: 'integer', optional: true, min: 8, max: 128, help: 'With --generate: its length, for random characters rather than Safari-style groups' },
  { name: 'symbols', type: 'boolean', optional: true, help: 'With --generate --length: whether it has symbols (default: yes)' },
  { name: 'as', type: 'string', optional: true, help: 'With --generate: the secret’s variable name (default: from the item’s name, as …_PASSWORD)' },
];

function expiry(value: string): Pick<CardDetails, 'expMonth' | 'expYear'> {
  const m = /^\s*(\d{1,2})\s*\/\s*(\d{2}|\d{4})\s*$/.exec(value);
  if (!value.trim()) return { expMonth: '', expYear: '' };
  if (!m || +m[1] < 1 || +m[1] > 12) throw new CommandError(`Not an expiry date (MM/YYYY): ${value}`, 'usage');
  return { expMonth: m[1].padStart(2, '0'), expYear: m[2].length === 2 ? `20${m[2]}` : m[2] };
}

function setFields(fields: PasswordField[], entries: string[], hidden: boolean): void {
  for (const entry of entries) {
    const at = entry.indexOf('=');
    if (at <= 0) throw new CommandError(`A field is name=value: ${entry}`, 'usage');
    const key = entry.slice(0, at).trim();
    const value = entry.slice(at + 1);
    const i = fields.findIndex((f) => f.name === key);
    if (!value && !hidden) {
      if (i >= 0) fields.splice(i, 1);
      continue;
    }
    if (i >= 0) fields[i] = { name: key, value, protected: hidden || fields[i].protected };
    else fields.push({ name: key, value, protected: hidden });
  }
}

/** Put what the flags say into `input`; resolves with the generated password's secret name, if one was made. */
async function applyFlags(bridge: PasswordsBridge, v: Vault, input: PasswordItemInput, args: Args, makeCard: boolean): Promise<{ generated: boolean }> {
  const str = (key: string) => args.optString(key);
  if (str('title') !== undefined) input.title = str('title')!;
  if (str('username') !== undefined) input.username = str('username')!;
  if (str('url') !== undefined) input.url = str('url')!.trim();
  if (str('notes') !== undefined) input.notes = str('notes')!;
  if (str('otp') !== undefined) input.otpUri = str('otp')!.trim();
  if (str('folder') !== undefined) input.groupId = findFolder(v, str('folder')!);
  if (args.optBool('favorite') !== undefined) input.favorite = args.optBool('favorite')!;
  setFields(input.fields, args.list('field'), false);
  setFields(input.fields, args.list('secret-field'), true);
  const cardFlags = ['card-number', 'card-expiry', 'card-code', 'card-holder'].filter((k) => str(k) !== undefined);
  if (cardFlags.length || makeCard) {
    if (!input.card && (input.username || input.password)) {
      throw new CommandError('A login can’t also be a card (it has a username or password); add the card as its own item', 'usage');
    }
    const card: CardDetails = input.card ?? { holder: '', number: '', expMonth: '', expYear: '', code: '' };
    if (str('card-number') !== undefined) card.number = str('card-number')!.replace(/\D/g, '');
    if (str('card-code') !== undefined) card.code = str('card-code')!.trim();
    if (str('card-holder') !== undefined) card.holder = str('card-holder')!.trim();
    if (str('card-expiry') !== undefined) Object.assign(card, expiry(str('card-expiry')!));
    input.card = card;
  }
  if (input.card && (str('username') || str('password') || args.optBool('generate'))) {
    throw new CommandError('A card has no username or password', 'usage');
  }
  if (args.optBool('generate')) {
    if (str('password') !== undefined) throw new CommandError('Give --password or --generate, not both', 'usage');
    const length = args.optNumber('length');
    input.password = await call(bridge.generate(length ? { style: 'random', length, numbers: true, symbols: args.optBool('symbols') ?? true } : { style: 'apple' }));
    return { generated: true };
  }
  if (str('password') !== undefined) input.password = str('password')!;
  return { generated: false };
}

/** After saving a generated password: hand it to the conversation. */
async function handGenerated(session: string, item: PasswordItemInput, args: Args): Promise<string> {
  const variable = args.has('as') ? checkSecretName(args.string('as')) : secretName(item, 'password');
  await putSecret(session, variable, item.password);
  return variable;
}

// ---------------------------------------------------------------------------
// `apply`: a plan of many changes, from a JSON file
// ---------------------------------------------------------------------------

/** What `apply` takes: secret values are refused, so none is ever in a file. */
type PlanStep =
  | { op: 'edit'; item: string; title?: string; username?: string; url?: string; folder?: string; favorite?: boolean }
  | { op: 'move'; items: string[]; to: string }
  | { op: 'favorite'; items: string[]; favorite?: boolean }
  | { op: 'trash'; items: string[] }
  | { op: 'restore'; items: string[] }
  | { op: 'folder-add'; name: string; in?: string }
  | { op: 'folder-rename'; folder: string; name: string }
  | { op: 'folder-remove'; folder: string };

const PLAN_HELP = [
  'A JSON array of steps, done together or not at all:',
  '{"op":"edit","item":…,"title"?,"username"?,"url"?,"folder"?,"favorite"?}',
  '{"op":"move","items":[…],"to":"Work/Clients"}',
  '{"op":"favorite","items":[…],"favorite"?:true}',
  '{"op":"trash","items":[…]}, {"op":"restore","items":[…]}',
  '{"op":"folder-add","name":…,"in"?:…}, {"op":"folder-rename","folder":…,"name":…}, {"op":"folder-remove","folder":…}.',
  'Items are ids (din passwords list --json) or names; folders are paths or ids, and a folder added earlier in the plan can be named by its path.',
  'Passwords, notes, codes and card details aren’t taken here: set those with din passwords edit.',
].join(' ');

const EDIT_KEYS = new Set(['op', 'item', 'title', 'username', 'url', 'folder', 'favorite']);

function planSteps(raw: unknown): PlanStep[] {
  const steps = Array.isArray(raw) ? raw : raw && typeof raw === 'object' && Array.isArray((raw as { steps?: unknown }).steps) ? (raw as { steps: unknown[] }).steps : null;
  if (!steps) throw new CommandError(`Not a plan. ${PLAN_HELP}`, 'usage');
  return steps.map((s, i) => {
    const step = (s ?? {}) as Record<string, unknown>;
    const at = `Step ${i + 1}`;
    const str = (key: string, optional = false) => {
      const value = step[key];
      if (value === undefined && optional) return undefined;
      if (typeof value !== 'string') throw new CommandError(`${at}: “${key}” has to be text`, 'usage');
      return value;
    };
    const items = () => {
      const value = step.items;
      if (!Array.isArray(value) || !value.every((x) => typeof x === 'string')) throw new CommandError(`${at}: “items” has to be a list of ids or names`, 'usage');
      return value as string[];
    };
    switch (step.op) {
      case 'edit': {
        const extra = Object.keys(step).filter((k) => !EDIT_KEYS.has(k));
        if (extra.length) throw new CommandError(`${at}: an edit here takes ${[...EDIT_KEYS].slice(2).join(', ')}, not ${extra.join(', ')}; set secret values with din passwords edit`, 'usage');
        if (step.favorite !== undefined && typeof step.favorite !== 'boolean') throw new CommandError(`${at}: “favorite” is true or false`, 'usage');
        return { op: 'edit', item: str('item')!, title: str('title', true), username: str('username', true), url: str('url', true), folder: str('folder', true), favorite: step.favorite as boolean | undefined };
      }
      case 'move': return { op: 'move', items: items(), to: str('to')! };
      case 'favorite': return { op: 'favorite', items: items(), favorite: step.favorite !== false };
      case 'trash': return { op: 'trash', items: items() };
      case 'restore': return { op: 'restore', items: items() };
      case 'folder-add': return { op: 'folder-add', name: str('name')!, in: str('in', true) };
      case 'folder-rename': return { op: 'folder-rename', folder: str('folder')!, name: str('name')! };
      case 'folder-remove': return { op: 'folder-remove', folder: str('folder')! };
      default: throw new CommandError(`${at}: not a step: ${String(step.op)}. ${PLAN_HELP}`, 'usage');
    }
  });
}

/** The batch a plan makes, and a line for each step. */
async function planBatch(bridge: PasswordsBridge, v: Vault, steps: PlanStep[]): Promise<{ ops: PasswordsOperation[]; lines: string[] }> {
  const ops: PasswordsOperation[] = [];
  const lines: string[] = [];
  /** Folders the plan adds, by their path, as "new:<ref>". */
  const planned = new Map<string, string>();
  const folder = (query: string) => {
    const path = query.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    return planned.get(path) ?? findFolder(v, query);
  };
  const label = (groupId: string) => (groupId.startsWith('new:') ? [...planned].find(([, ref]) => ref === groupId)?.[0] ?? groupId : folderPath(v, groupId) || 'the top');
  for (const [i, step] of steps.entries()) {
    const at = `Step ${i + 1}`;
    try {
      switch (step.op) {
        case 'edit': {
          const found = findItem(v, step.item);
          const input = inputOf(await call(bridge.get(found.id)));
          if (step.title !== undefined) input.title = step.title;
          if (step.username !== undefined) input.username = step.username;
          if (step.url !== undefined) input.url = step.url.trim();
          if (step.favorite !== undefined) input.favorite = step.favorite;
          if (step.folder !== undefined) input.groupId = folder(step.folder);
          ops.push({ op: 'save', item: input });
          lines.push(`Edit ${itemName(found)}`);
          break;
        }
        case 'move': {
          const to = folder(step.to);
          for (const query of step.items) ops.push({ op: 'move', id: findItem(v, query).id, groupId: to });
          lines.push(`Move ${step.items.length} item${step.items.length === 1 ? '' : 's'} to ${label(to)}`);
          break;
        }
        case 'favorite':
          for (const query of step.items) ops.push({ op: 'favorite', id: findItem(v, query).id, favorite: step.favorite !== false });
          lines.push(`${step.favorite === false ? 'Take' : 'Put'} ${step.items.length} item${step.items.length === 1 ? '' : 's'} ${step.favorite === false ? 'out of' : 'in'} Favorites`);
          break;
        case 'trash':
          for (const query of step.items) ops.push({ op: 'trash', id: findItem(v, query).id });
          lines.push(`Move ${step.items.length} item${step.items.length === 1 ? '' : 's'} to Recently Deleted`);
          break;
        case 'restore':
          for (const query of step.items) ops.push({ op: 'restore', id: findItem(v, query, true).id });
          lines.push(`Restore ${step.items.length} item${step.items.length === 1 ? '' : 's'}`);
          break;
        case 'folder-add': {
          const parent = step.in !== undefined ? folder(step.in) : v.list.rootId;
          const ref = `f${i}`;
          const parentPath = parent.startsWith('new:') ? label(parent) : folderPath(v, parent);
          const path = [parentPath, step.name.trim()].filter(Boolean).join('/');
          planned.set(path.toLowerCase(), `new:${ref}`);
          ops.push({ op: 'createGroup', name: step.name, parentId: parent === v.list.rootId ? undefined : parent, ref });
          lines.push(`Add the folder ${path}`);
          break;
        }
        case 'folder-rename': {
          const id = folder(step.folder);
          ops.push({ op: 'renameGroup', id, name: step.name });
          lines.push(`Rename ${label(id)} to ${step.name}`);
          break;
        }
        case 'folder-remove': {
          const id = folder(step.folder);
          if (id === v.list.rootId) throw new CommandError('the top of the vault can’t be removed');
          ops.push({ op: 'deleteGroup', id });
          lines.push(`Move the folder ${label(id)} to Recently Deleted`);
          break;
        }
      }
    } catch (error) {
      throw new CommandError(`${at}: ${cleanError(error)}`);
    }
  }
  return { ops, lines };
}

// ---------------------------------------------------------------------------
// The commands
// ---------------------------------------------------------------------------

const ITEM: Param = { name: 'item', type: 'string', positional: true, help: 'Which: its id (din passwords list), or words of its title, site or username' };
const ITEMS: Param = { name: 'items', type: 'string', positional: true, rest: true, help: 'Which: ids (din passwords list) or words of their titles, sites or usernames' };

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

async function batchOn(ctx: CommandContext, queries: string[], trashed: boolean, op: (item: PasswordSummary) => PasswordsOperation) {
  const bridge = await vault(ctx);
  const v = await load(bridge);
  if (!queries.length) throw new CommandError('Name at least one item', 'usage');
  const items = [...new Map(queries.map((q) => findItem(v, q, trashed)).map((i) => [i.id, i])).values()];
  await call(bridge.batch(items.map(op)));
  return items;
}

export const passwordsArea: Area = {
  name: 'passwords',
  summary: 'Passwords’ vault, for the Assistant: list, show, add, edit, import and organize logins, cards and notes (many at once), and read one into the conversation’s secrets (asks on screen)',
  commands: [
    command('passwords', 'list', 'The items in the vault, with nothing secret: title, username, site, folder, a card’s brand and last four digits', [
      { name: 'search', type: 'string', positional: true, optional: true, rest: true, help: 'Only those whose title, site, username or card matches' },
      { name: 'folder', type: 'string', optional: true, help: 'Only this folder (and those in it), by its path or id' },
      { name: 'kind', type: 'string', optional: true, choices: ['login', 'card', 'note'], help: 'Only logins, cards or secure notes' },
      { name: 'favorites', type: 'boolean', optional: true, help: 'Only Favorites' },
      { name: 'codes', type: 'boolean', optional: true, help: 'Only those with a verification code' },
      { name: 'trash', type: 'boolean', optional: true, help: 'What’s in Recently Deleted instead' },
    ], async (args, ctx) => {
      const v = await load(await vault(ctx));
      const trash = args.optBool('trash') === true;
      let items = v.list.items.filter((i) => i.trashed === trash);
      if (args.has('folder')) {
        const root = findFolder(v, args.string('folder'));
        const prefix = folderPath(v, root);
        items = items.filter((i) => i.groupId === root || (prefix && folderPath(v, i.groupId).startsWith(`${prefix}/`)));
      }
      if (args.has('kind')) items = items.filter((i) => i.kind === args.string('kind'));
      if (args.optBool('favorites')) items = items.filter((i) => i.favorite);
      if (args.optBool('codes')) items = items.filter((i) => i.otp);
      const q = args.list('search').join(' ').trim().toLowerCase();
      if (q) items = items.filter((i) => [i.title, i.username, i.url, i.card?.brand ?? '', i.card?.last4 ?? ''].some((k) => k.toLowerCase().includes(q)));
      items.sort((a, b) => itemName(a).localeCompare(itemName(b), undefined, { sensitivity: 'base' }));
      return {
        data: items.map((i) => summaryData(v, i)),
        text: items.length ? items.map((i) => `${i.id}  ${describe(v, i)}`).join('\n') : trash ? 'Recently Deleted is empty' : 'No items',
      };
    }),
    command('passwords', 'show', 'An item, with nothing secret: its title, username, sites, folder, a card’s brand, last four digits, expiry and holder, its fields’ names (and the values of those that aren’t hidden), and which secrets it has (din passwords read gets them)', [
      ITEM,
      { name: 'trash', type: 'boolean', optional: true, help: 'One in Recently Deleted' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const found = findItem(v, args.string('item'), args.optBool('trash') === true);
      const item = await call(bridge.get(found.id));
      const secrets = [
        item.password && 'password',
        item.notes && 'notes',
        item.otpUri && 'otp',
        item.otpUri && 'otp-uri',
        item.cardDetails?.number && 'card-number',
        item.cardDetails?.code && 'card-code',
        ...item.fields.map((f) => `field:${f.name}`),
      ].filter((s): s is string => !!s);
      const data = {
        ...summaryData(v, found),
        card: item.cardDetails
          ? { ...found.card, holder: item.cardDetails.holder, expiry: item.cardDetails.expMonth || item.cardDetails.expYear ? `${item.cardDetails.expMonth}/${item.cardDetails.expYear}` : '' }
          : null,
        fields: item.fields.map((f) => (f.protected ? { name: f.name, hidden: true } : { name: f.name, hidden: false, value: f.value })),
        passkey: item.passkeyDetails,
        tags: item.tags,
        secrets,
      };
      const rows = [
        itemName(item),
        item.kind !== 'login' && `kind: ${item.kind === 'card' ? 'card' : 'secure note'}`,
        item.username && `username: ${item.username}`,
        item.url && `website: ${item.url}`,
        `folder: ${folderPath(v, item.groupId) || '(top)'}`,
        data.card && `card: ${data.card.brand ?? 'Card'} •••• ${data.card.last4 ?? ''}${data.card.expiry ? `, expires ${data.card.expiry}` : ''}${data.card.holder ? `, ${data.card.holder}` : ''}`,
        item.passkeyDetails && `passkey: for ${item.passkeyDetails.rpId}${item.passkeyDetails.username ? ` as ${item.passkeyDetails.username}` : ''}`,
        ...item.fields.map((f) => `field ${f.name}: ${f.protected ? '(hidden)' : f.value}`),
        item.favorite && 'in Favorites',
        item.trashed && 'in Recently Deleted',
        item.tags.length > 0 && `tags: ${item.tags.join(', ')}`,
        `secrets: ${secrets.length ? secrets.join(', ') : 'none'} (din passwords read ${item.id} --field …)`,
        `id: ${item.id}`,
      ];
      return { data, text: rows.filter(Boolean).join('\n') };
    }),
    command('passwords', 'read', 'Put an item’s secrets in this conversation’s secrets, as environment variables of its commands from the next one on, never shown: asks the user on screen, once for each item unless they allow all', [
      ITEM,
      { name: 'field', type: 'string', optional: true, repeat: true, help: 'What to read: password, username, notes, otp (the current code), otp-uri, card-number, card-code, card-holder, card-expiry, or field:<name> (default: a login’s password, a card’s number, a note’s notes)' },
      { name: 'as', type: 'string', optional: true, repeat: true, help: 'The variable names, one for each --field in order (default: from the item’s name, as GITHUB_COM_PASSWORD)' },
      { name: 'trash', type: 'boolean', optional: true, help: 'One in Recently Deleted' },
    ], async (args, ctx) => {
      const session = assistantSession(ctx);
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const found = findItem(v, args.string('item'), args.optBool('trash') === true);
      const fields = args.list('field').map((f) => f.trim()).map((f) => (f.startsWith('field:') ? f : f.toLowerCase()));
      if (!fields.length) fields.push(found.kind === 'card' ? 'card-number' : found.kind === 'note' ? 'notes' : 'password');
      const names = args.list('as');
      if (names.length > fields.length) throw new CommandError('More names (--as) than fields (--field)', 'usage');
      const item = await call(bridge.get(found.id));
      // Every field checked before the user is asked.
      const plan: { field: string; variable: string }[] = [];
      for (const [i, field] of fields.entries()) {
        if (!(await fieldValue(item, field))) throw new CommandError(`${itemName(item)} has no ${fieldWords(field)}`);
        plan.push({ field, variable: names[i] ? checkSecretName(names[i]) : secretName(item, field) });
      }
      if (!(await allowed(ctx, session, found, fields))) throw new CommandError(`The user didn’t allow reading ${itemName(item)}`);
      // Worked out again after asking: a code moves on while the user decides.
      for (const { field, variable } of plan) await putSecret(session, variable, await fieldValue(item, field));
      return {
        data: { id: item.id, secrets: plan.map(({ field, variable }) => ({ field, name: variable })) },
        text: `${plan.map(({ field, variable }) => `${itemName(item)}’s ${fieldWords(field)} is $${variable}`).join('\n')}\n${USE}${fields.includes('otp') ? ' A code lasts about 30 seconds: read it again just before it’s needed.' : ''}`,
      };
    }),
    command('passwords', 'add', 'Add a login, a card or a secure note', [
      { name: 'kind', type: 'string', positional: true, optional: true, choices: ['login', 'card', 'note'], help: 'What it is (default: login)' },
      ...FIELD_FLAGS,
    ], async (args, ctx) => {
      const session = assistantSession(ctx);
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const kind = args.optString('kind') ?? 'login';
      const input: PasswordItemInput = { groupId: v.list.rootId, title: '', username: '', password: '', url: '', notes: '', otpUri: '', fields: [], favorite: false, card: null };
      const { generated } = await applyFlags(bridge, v, input, args, kind === 'card');
      if (!input.title.trim()) input.title = passwordHost(input.url) || (kind === 'card' && input.card?.number ? `Card ${input.card.number.slice(-4)}` : '');
      if (!input.title.trim() && !input.username && !input.url) throw new CommandError('Give it at least a --title or a --url', 'usage');
      if (kind === 'note' && !input.notes) throw new CommandError('A secure note needs its --notes', 'usage');
      const id = await call(bridge.save(input));
      const variable = generated ? await handGenerated(session, input, args) : null;
      return {
        data: { id, ...(variable ? { secret: variable } : {}) },
        text: `Added ${itemName(input)} (${id})${folderPath(v, input.groupId!) ? ` in ${folderPath(v, input.groupId!)}` : ''}${variable ? `\nIts new password is $${variable}. ${USE}` : ''}`,
      };
    }),
    command('passwords', 'edit', 'Change an item: only what’s given changes (the old version stays in its history)', [
      ITEM,
      ...FIELD_FLAGS,
      { name: 'append-notes', type: 'string', optional: true, help: 'Text to add on a new line at the end of its notes' },
    ], async (args, ctx) => {
      const session = assistantSession(ctx);
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const found = findItem(v, args.string('item'));
      const input = inputOf(await call(bridge.get(found.id)));
      const { generated } = await applyFlags(bridge, v, input, args, false);
      const append = args.optString('append-notes');
      if (append) input.notes = input.notes ? `${input.notes.replace(/\n+$/, '')}\n${append}` : append;
      await call(bridge.save(input));
      const variable = generated ? await handGenerated(session, input, args) : null;
      return {
        data: { id: found.id, ...(variable ? { secret: variable } : {}) },
        text: `Saved ${itemName(input)}${variable ? `\nIts new password is $${variable}. ${USE}` : ''}`,
      };
    }),
    command('passwords', 'move', 'Move items to a folder, in one go', [
      ITEMS,
      { name: 'to', type: 'string', help: 'The folder, by its path or id ("/" is the top)' },
    ], async (args, ctx) => {
      const v = await load(await vault(ctx));
      const to = findFolder(v, args.string('to'));
      const items = await batchOn(ctx, args.list('items'), false, (i) => ({ op: 'move', id: i.id, groupId: to }));
      return { data: { moved: items.map((i) => i.id), folder: folderPath(v, to) }, text: `Moved ${plural(items.length, 'item')} to ${folderPath(v, to) || 'the top'}` };
    }),
    command('passwords', 'favorite', 'Put items in Favorites', [ITEMS], async (args, ctx) => {
      const items = await batchOn(ctx, args.list('items'), false, (i) => ({ op: 'favorite', id: i.id, favorite: true }));
      return { data: { ids: items.map((i) => i.id) }, text: `Put ${plural(items.length, 'item')} in Favorites` };
    }),
    command('passwords', 'unfavorite', 'Take items out of Favorites', [ITEMS], async (args, ctx) => {
      const items = await batchOn(ctx, args.list('items'), false, (i) => ({ op: 'favorite', id: i.id, favorite: false }));
      return { data: { ids: items.map((i) => i.id) }, text: `Took ${plural(items.length, 'item')} out of Favorites` };
    }),
    command('passwords', 'trash', 'Move items to Recently Deleted, where they can be restored', [ITEMS], async (args, ctx) => {
      const items = await batchOn(ctx, args.list('items'), false, (i) => ({ op: 'trash', id: i.id }));
      return { data: { ids: items.map((i) => i.id) }, text: `Moved ${plural(items.length, 'item')} to Recently Deleted` };
    }),
    command('passwords', 'restore', 'Bring items back from Recently Deleted to where they were', [ITEMS], async (args, ctx) => {
      const items = await batchOn(ctx, args.list('items'), true, (i) => ({ op: 'restore', id: i.id }));
      return { data: { ids: items.map((i) => i.id) }, text: `Restored ${plural(items.length, 'item')}` };
    }),
    command('passwords', 'delete-forever', 'Delete items for good, from Recently Deleted or not (asks on screen first)', [ITEMS], async (args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const queries = args.list('items');
      if (!queries.length) throw new CommandError('Name at least one item', 'usage');
      const items = [...new Map(queries.map((q) => {
        try {
          return findItem(v, q, true);
        } catch {
          return findItem(v, q);
        }
      }).map((i) => [i.id, i])).values()];
      const ok = await ctx.confirm({
        title: items.length === 1 ? `Delete ${itemName(items[0])} for good?` : `Delete ${plural(items.length, 'item')} for good?`,
        description: `${items.slice(0, 8).map(itemName).join(', ')}${items.length > 8 ? '…' : ''}\nThey can’t be restored.`,
        action: 'Delete',
        destructive: true,
      });
      if (!ok) throw new CommandError('The user didn’t allow it');
      for (const i of items) await call(bridge.deleteForever(i.id));
      return { data: { ids: items.map((i) => i.id) }, text: `Deleted ${plural(items.length, 'item')} for good` };
    }),
    command('passwords', 'empty-trash', 'Delete everything in Recently Deleted for good (asks on screen first)', [], async (_args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const count = v.list.items.filter((i) => i.trashed).length;
      if (!count) return { text: 'Recently Deleted is empty' };
      const ok = await ctx.confirm({ title: `Delete ${plural(count, 'item')} in Recently Deleted for good?`, description: 'They can’t be restored.', action: 'Empty', destructive: true });
      if (!ok) throw new CommandError('The user didn’t allow it');
      await call(bridge.emptyTrash());
      return { data: { deleted: count }, text: `Deleted ${plural(count, 'item')} for good` };
    }),
    command('passwords', 'folders', 'The vault’s folders, by path, with how many items each holds', [], async (_args, ctx) => {
      const v = await load(await vault(ctx));
      const folders = v.list.groups
        .filter((g) => !g.trash && !inTrash(v, g.id))
        .map((g) => ({ id: g.id, path: folderPath(v, g.id), items: v.list.items.filter((i) => !i.trashed && i.groupId === g.id).length }))
        .sort((a, b) => a.path.localeCompare(b.path));
      const top = v.list.items.filter((i) => !i.trashed && i.groupId === v.list.rootId).length;
      return {
        data: { rootId: v.list.rootId, top, folders },
        text: [`(top)  ${plural(top, 'item')}`, ...folders.map((f) => `${f.id}  ${f.path}  ${plural(f.items, 'item')}`)].join('\n'),
      };
    }),
    command('passwords', 'folder-add', 'Make a folder', [
      { name: 'name', type: 'string', positional: true, help: 'Its name' },
      { name: 'in', type: 'string', optional: true, help: 'The folder it goes in (default: the top)' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const parent = args.has('in') ? findFolder(v, args.string('in')) : undefined;
      const id = await call(bridge.createGroup(args.string('name'), parent === v.list.rootId ? undefined : parent));
      const path = [parent ? folderPath(v, parent) : '', args.string('name').trim()].filter(Boolean).join('/');
      return { data: { id, path }, text: `Made ${path} (${id})` };
    }),
    command('passwords', 'folder-rename', 'Rename a folder', [
      { name: 'folder', type: 'string', positional: true, help: 'The folder, by its path or id' },
      { name: 'name', type: 'string', positional: true, help: 'Its new name' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const id = findFolder(v, args.string('folder'));
      if (id === v.list.rootId) throw new CommandError('The top of the vault has no name to change');
      await call(bridge.renameGroup(id, args.string('name')));
      return { data: { id }, text: `Renamed ${folderPath(v, id)} to ${args.string('name')}` };
    }),
    command('passwords', 'folder-remove', 'Move a folder, and everything in it, to Recently Deleted', [
      { name: 'folder', type: 'string', positional: true, help: 'The folder, by its path or id' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const v = await load(bridge);
      const id = findFolder(v, args.string('folder'));
      if (id === v.list.rootId) throw new CommandError('The top of the vault can’t be removed');
      await call(bridge.deleteGroup(id));
      return { data: { id }, text: `Moved ${folderPath(v, id)} to Recently Deleted` };
    }),
    command('passwords', 'apply', `Make many changes at once from a JSON file, all or none, saved once. ${PLAN_HELP}`, [
      { name: 'file', type: 'path', positional: true, help: 'The plan, a .json file' },
      { name: 'dry-run', type: 'boolean', optional: true, help: 'Say what it would do, and change nothing' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const fs = need(getFsBridge(), 'Files');
      let path = args.string('file');
      if (path === '~' || path.startsWith('~/')) path = `${(await call(fs.homedir())).replace(/\/+$/, '')}${path.slice(1)}`;
      const read = await call(fs.readFile(path, 8 * 1024 * 1024));
      if (read.truncated) throw new CommandError('That file is too big');
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(read.data));
      } catch (error) {
        throw new CommandError(`${path} isn’t JSON: ${error instanceof Error ? error.message : String(error)}`, 'usage');
      }
      const v = await load(bridge);
      const { ops, lines } = await planBatch(bridge, v, planSteps(raw));
      if (!ops.length) return { text: 'Nothing to do' };
      if (args.optBool('dry-run')) return { data: { steps: lines, operations: ops.length, applied: false }, text: `Would:\n${lines.map((l) => `  ${l}`).join('\n')}` };
      await call(bridge.batch(ops));
      return { data: { steps: lines, operations: ops.length, applied: true }, text: `Done:\n${lines.map((l) => `  ${l}`).join('\n')}` };
    }),
    command('passwords', 'import', 'Add what’s in another app’s export to the vault, as Passwords’ Import does: a KeePass file, a CSV from a browser or password manager, Bitwarden’s or Aegis’s unencrypted JSON. What the vault already has is skipped, and Aegis’s verification codes go on the logins they’re for', [
      { name: 'file', type: 'path', positional: true, help: 'The export' },
      { name: 'password', type: 'string', optional: true, help: 'A KeePass file’s password: pass a secret by reference ("$KDBX_PASSWORD"), never written out' },
      { name: 'key-file', type: 'path', optional: true, help: 'A KeePass file’s key file' },
    ], async (args, ctx) => {
      const bridge = await vault(ctx);
      const fs = need(getFsBridge(), 'Files');
      const readAll = async (path: string) => {
        const read = await call(fs.readFile(path, 32 * 1024 * 1024));
        if (read.truncated) throw new CommandError(`${path} is too big to be a passwords export`);
        return new Uint8Array(read.data).slice().buffer;
      };
      const path = args.string('file');
      const keyFile = args.optString('key-file');
      const result = await call(bridge.import(await readAll(path), {
        name: path.split('/').pop() ?? path,
        password: args.optString('password'),
        keyFile: keyFile ? await readAll(keyFile) : undefined,
      }));
      const lines = [
        `Imported from ${result.source}: ${plural(result.added, 'item')} added`,
        result.attached > 0 && `${plural(result.attached, 'verification code')} put on logins already in Passwords`,
        result.skipped > 0 && `${plural(result.skipped, 'item')} already in Passwords, skipped`,
        result.unsupported > 0 && `${plural(result.unsupported, 'verification code')} left out: Passwords can’t work out that kind (counter-based, Steam’s…)`,
        result.source !== 'KeePass' && `${path} still holds them unencrypted: suggest deleting it`,
      ];
      return { data: result, text: lines.filter(Boolean).join('\n') };
    }),
    command('passwords', 'open', 'Open Passwords', [], (_args, ctx) => {
      assistantSession(ctx);
      ctx.actions.open(APP_ID);
      return { text: 'Opened Passwords' };
    }),
  ],
};

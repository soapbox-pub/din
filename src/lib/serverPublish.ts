import type { NostrEvent, NostrFilter } from '@nostrify/nostrify';

import { appNaddr, tagValue } from '@/lib/nip82';
import { COMPOSE_MIME } from '@/lib/serverApps';
import type { PublishablePicture, PublishableServer } from '@/lib/servers';

/**
 * Publishing a compose file as a server app on Nostr (NIP-82): the file to
 * Blossom, then its asset (kind 3063, `m` the compose file type, which is how
 * Din finds it), a release of its version (kind 30063), and the app (kind
 * 32267), named and pictured by the file's x-metadata. The app is published
 * again only when what it says changes.
 */

const APP_KIND = 32267;
const RELEASE_KIND = 30063;
const ASSET_KIND = 3063;

export interface ServerPublishDeps {
  /** Upload a file to the account's Blossom servers; resolves with NIP-94 tags. */
  upload(file: File): Promise<string[][]>;
  /** Sign and publish an event as the account; resolves with it. */
  publish(template: { kind: number; content: string; tags: string[][] }): Promise<unknown>;
  query(filters: NostrFilter[]): Promise<NostrEvent[]>;
  pubkey: string;
  progress?(text: string, percent?: number): void;
}

export interface ServerPublishOptions {
  /** Its `d`, the same for every release: a reverse-domain name is usual (com.example.relay). */
  identifier: string;
  version: string;
  /** What's new in this release. */
  notes?: string;
}

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The `d` a compose file is published under when none is given: compose's `name:`, else its file's name. */
export function defaultIdentifier(p: PublishableServer): string {
  const base = p.file.split('/').pop() ?? '';
  const folder = p.file.split('/').slice(-2, -1)[0] ?? '';
  const named = /^(docker-)?compose\.ya?ml$/i.test(base) ? folder : base.replace(/\.ya?ml$/i, '');
  return (p.project ?? named).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-._]+/, '');
}

async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data.slice().buffer as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function uploadBytes(deps: ServerPublishDeps, data: Uint8Array, name: string, type: string): Promise<{ sha256: string; url: string }> {
  const tags = await deps.upload(new File([data.slice().buffer as ArrayBuffer], name, { type }));
  const x = tags.find(([n]) => n === 'x')?.[1];
  const url = tags.find(([n]) => n === 'url')?.[1];
  if (!x || !url) throw new Error(`The Blossom server didn’t say where ${name} went`);
  return { sha256: x, url };
}

async function pictureUrl(deps: ServerPublishDeps, picture: PublishablePicture | string): Promise<string> {
  return typeof picture === 'string' ? picture : (await uploadBytes(deps, picture.data, picture.name, picture.mime)).url;
}

function publishedEvent(result: unknown): NostrEvent {
  const event = result as NostrEvent | null;
  if (!event || typeof event.id !== 'string') throw new Error('Publishing didn’t give back the event');
  return event;
}

/** Whether an app event already says what publishing it again would. */
function sameApp(app: NostrEvent, tags: string[][], content: string): boolean {
  if (app.content !== content) return false;
  const key = (t: string[][]) => t.filter(([n]) => n !== 'alt').map((tag) => tag.join('\u0000')).sort().join('\u0001');
  return key(app.tags) === key(tags);
}

/** Publish a compose file as a release of a server app; resolves with the app's naddr. */
export async function publishServerApp(p: PublishableServer, options: ServerPublishOptions, deps: ServerPublishDeps): Promise<string> {
  if (p.problem) throw new Error(`It can’t be published: ${p.problem}`);
  const d = options.identifier.trim();
  if (!IDENTIFIER.test(d)) throw new Error(`“${d}” can’t be its id: letters, digits, dots, - and _ (com.example.relay, say)`);
  const version = options.version.trim();
  if (!version || /\s/.test(version) || version.length > 64) throw new Error('Give it a version, with no spaces (1.0.0, say)');

  deps.progress?.('Looking for what’s published already');
  const [existing, releases] = await Promise.all([
    deps.query([{ kinds: [APP_KIND], authors: [deps.pubkey], '#d': [d], limit: 1 }]),
    deps.query([{ kinds: [RELEASE_KIND], authors: [deps.pubkey], '#d': [`${d}@${version}`], limit: 1 }]),
  ]);
  if (releases.some((e) => e.pubkey === deps.pubkey)) throw new Error(`${version} of ${d} is published already: give this one a new version`);
  const app = existing.filter((e) => e.pubkey === deps.pubkey).sort((a, b) => b.created_at - a.created_at)[0];

  const bytes = new TextEncoder().encode(p.text);
  const hash = await sha256(bytes);
  deps.progress?.('Uploading the compose file', 20);
  const uploaded = await uploadBytes(deps, bytes, 'compose.yml', COMPOSE_MIME);
  if (uploaded.sha256 !== hash) throw new Error('The Blossom server kept something other than the compose file');

  deps.progress?.('Uploading its pictures', 40);
  const icon = p.icon ? await pictureUrl(deps, p.icon) : null;
  const images: string[] = [];
  for (const image of p.images) images.push(await pictureUrl(deps, image));

  deps.progress?.('Publishing', 80);
  const asset = publishedEvent(await deps.publish({
    kind: ASSET_KIND,
    content: '',
    tags: [
      ['i', d],
      ['url', uploaded.url],
      ['m', COMPOSE_MIME],
      ['x', hash],
      ['size', String(bytes.length)],
      ['version', version],
      ['filename', 'compose.yml'],
      ['alt', `Server app: ${p.name} ${version}`],
    ],
  }));
  publishedEvent(await deps.publish({
    kind: RELEASE_KIND,
    content: options.notes?.trim() ?? '',
    tags: [
      ['d', `${d}@${version}`],
      ['i', d],
      ['version', version],
      ['c', 'main'],
      ['a', `${APP_KIND}:${deps.pubkey}:${d}`],
      ['e', asset.id],
      ['alt', `Server app release: ${p.name} ${version}`],
    ],
  }));

  const content = p.description ?? '';
  const appTags = [
    ['d', d],
    ['name', p.name],
    ...(p.summary ? [['summary', p.summary.split('\n')[0].trim()]] : []),
    ...(icon ? [['icon', icon]] : []),
    ...images.map((url) => ['image', url]),
    ['t', 'server'],
    ...p.categories.filter((c) => c.toLowerCase() !== 'server').map((c) => ['t', c.toLowerCase()]),
    ['m', COMPOSE_MIME],
    ...(p.url ? [['url', p.url]] : []),
    ...(p.repository ? [['repository', p.repository]] : []),
    ...(p.license ? [['license', p.license]] : []),
    ['alt', `Server app: ${p.name}`],
  ];
  // An icon or image uploaded again is the same blob at the same address, so an unchanged app is left as it is.
  if (!app || !sameApp(app, appTags, content) || tagValue(app, 'd') !== d) {
    publishedEvent(await deps.publish({ kind: APP_KIND, content, tags: appTags }));
  }
  return appNaddr({ pubkey: deps.pubkey, identifier: d });
}

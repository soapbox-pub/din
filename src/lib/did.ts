/**
 * `did:` links (W3C Decentralized Identifiers), which the Web Browser shows as
 * an internal page (src/components/desktop/apps/DidPage.tsx).
 *
 * Din reads three methods. A did:key is its own document: the identifier is a
 * public key. A did:web's document is on the domain it names, and a did:plc's
 * in the PLC directory, both fetched by main (electron/did.mts). A DID of any
 * other method is shown for what it is, with nothing looked up.
 *
 * What a document says is its author's claim: a stranger's text, whose links
 * are only offered through {@link didLinkUrl}.
 */

import { base58, base64urlnopad } from '@scure/base';
import { nip19 } from 'nostr-tools';
import { z } from 'zod';

import { getBrowserBridge } from '@/lib/browser';
import { parseNostrUri } from '@/lib/nostrUri';
import { didDocumentUrl, isDidUri, type ParsedDid } from '../../electron/did-uri.mts';

export { didDocumentUrl, didWebHost, isDidUri, parseDid, type ParsedDid } from '../../electron/did-uri.mts';

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** A public key written as a multikey (`z6Mk…`, or `uoC…` for a post-quantum one), decoded. */
export interface Multikey {
  /** Its type, as people call it: `Ed25519`. */
  type: string;
  /** The key itself, in hex. */
  hex: string;
  /** For encrypting to (X25519) rather than checking signatures. */
  encryption: boolean;
  /** The same key as Nostr writes it, for a secp256k1 one. */
  npub: string | null;
  /** One of the post-quantum types, which did:key writes and names its own way. */
  postQuantum: boolean;
}

/** Multicodec's public key types, with each one's length in bytes (null when it varies). */
const KEY_TYPES: Record<number, { type: string; length: number | null; postQuantum?: true }> = {
  0xe7: { type: 'secp256k1', length: 33 },
  0xea: { type: 'BLS12-381 G1', length: 48 },
  0xeb: { type: 'BLS12-381 G2', length: 96 },
  0xec: { type: 'X25519', length: 32 },
  0xed: { type: 'Ed25519', length: 32 },
  0x1200: { type: 'P-256', length: 33 },
  0x1201: { type: 'P-384', length: 49 },
  0x1202: { type: 'P-521', length: 67 },
  0x1205: { type: 'RSA', length: null },
  0x1210: { type: 'ML-DSA-44', length: 1312, postQuantum: true },
  0x1211: { type: 'ML-DSA-65', length: 1952, postQuantum: true },
  0x1212: { type: 'ML-DSA-87', length: 2592, postQuantum: true },
  0x1220: { type: 'SLH-DSA-SHA2-128s', length: 32, postQuantum: true },
};

/**
 * Decode a multikey, in base58btc (`z…`) or unpadded base64url (`u…`), or null
 * for anything else, or a type Din doesn't know.
 */
export function parseMultikey(multibase: string): Multikey | null {
  // An ML-DSA-87 key is 3,459 characters.
  if (!/^[zu]/.test(multibase) || multibase.length > 4096) return null;
  let bytes: Uint8Array;
  try {
    bytes = (multibase[0] === 'z' ? base58 : base64urlnopad).decode(multibase.slice(1));
  } catch {
    return null;
  }
  // Every type above is a two-byte varint.
  if (bytes.length < 3 || bytes[0] < 0x80 || bytes[1] >= 0x80) return null;
  const known = KEY_TYPES[(bytes[0] & 0x7f) | (bytes[1] << 7)];
  const key = bytes.slice(2);
  if (!known || (known.length !== null && key.length !== known.length)) return null;
  const hex = [...key].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
    type: known.type,
    hex,
    encryption: known.type === 'X25519',
    // Nostr's keys are secp256k1's without the byte for which half they're in.
    npub: known.type === 'secp256k1' ? nip19.npubEncode(hex.slice(2)) : null,
    postQuantum: known.postQuantum === true,
  };
}

/**
 * The key a did:key is, with its multibase as written, or null for one that
 * isn't valid. The method gives each type one encoding, so that a key has one
 * did:key: base64url for the post-quantum types, base58btc for the rest. A
 * version number may come before the key (`did:key:1:z6Mk…`).
 */
export function parseDidKey(parsed: ParsedDid): { multibase: string; key: Multikey } | null {
  const multibase = /^(?:0*[1-9]\d*:)?([^:]+)$/.exec(parsed.id)?.[1];
  const key = multibase ? parseMultikey(multibase) : null;
  if (!multibase || !key || multibase[0] !== (key.postQuantum ? 'u' : 'z')) return null;
  return { multibase, key };
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

const text = z.string().catch('');
/** An array's readable entries, or none when it isn't one. */
const list = <T>(entry: z.ZodType<T>) =>
  z.array(z.unknown()).catch([]).transform((items) =>
    items.flatMap((item) => {
      const parsed = entry.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  );

const DocumentSchema = z.object({
  id: z.string(),
  alsoKnownAs: list(z.string()),
  verificationMethod: list(z.object({ id: z.string(), type: text, publicKeyMultibase: text })),
  service: list(
    z.object({
      id: z.string(),
      type: z.union([z.string(), z.array(z.string()).transform((types) => types.join(', '))]).catch(''),
      serviceEndpoint: z.unknown(),
    }),
  ),
});

/** The parts of a DID document the page lays out. */
export type DidDocument = z.infer<typeof DocumentSchema>;

/** A DID's document, or why there's none to show. */
export type DidResolution =
  | { status: 'found'; document: DidDocument; json: string }
  | { status: 'missing' | 'deactivated' | 'unreadable' | 'mismatch' };

/** The document a did:key stands for, which its method derives from the key. */
export function didKeyDocument(did: string, multibase: string, key: Multikey): Record<string, unknown> {
  // A post-quantum key is too long to say twice, so its fragment is fixed.
  const id = `${did}#${key.postQuantum ? 'vm' : multibase}`;
  return {
    '@context': ['https://www.w3.org/ns/did/v1.1'],
    id: did,
    verificationMethod: [{ id, type: 'Multikey', controller: did, publicKeyMultibase: multibase }],
    ...(key.encryption
      ? { keyAgreement: [id] }
      : { authentication: [id], assertionMethod: [id], capabilityDelegation: [id], capabilityInvocation: [id] }),
  };
}

/**
 * Fetch a did:web's or did:plc's document, and check it's about that DID.
 * Rejects when its server can't be reached.
 */
export async function resolveDid(parsed: ParsedDid, signal?: AbortSignal): Promise<DidResolution> {
  const url = didDocumentUrl(parsed);
  if (!url) return { status: 'missing' };
  const bridge = getBrowserBridge();
  // In a plain browser, only from a server that allows it (plc.directory does).
  const answer = bridge
    ? await bridge.fetchDidDocument(parsed.did)
    : await fetch(url, { signal, credentials: 'omit' }).then(async (res) => ({ status: res.status, body: await res.text() }));

  if (answer.status === 404) return { status: 'missing' };
  if (answer.status === 410) return { status: 'deactivated' };
  if (answer.status !== 200) throw new Error(`HTTP ${answer.status}`);
  let raw: unknown;
  try {
    raw = JSON.parse(answer.body);
  } catch {
    return { status: 'unreadable' };
  }
  const document = DocumentSchema.safeParse(raw);
  if (!document.success) return { status: 'unreadable' };
  // A domain's name is the same in either case; a did:plc is always lowercase.
  if (document.data.id.toLowerCase() !== parsed.did.toLowerCase()) return { status: 'mismatch' };
  return { status: 'found', document: document.data, json: JSON.stringify(raw, null, 2) };
}

/** A service's endpoints as text: usually one URL, but the spec allows a map, or several of either. */
export function serviceEndpoints(endpoint: unknown): string[] {
  const all = Array.isArray(endpoint) ? endpoint : [endpoint];
  return all.flatMap((one) => (typeof one === 'string' ? [one] : one && typeof one === 'object' ? [JSON.stringify(one)] : []));
}

/**
 * The address to open for something a document names, or null when it's not a
 * link: web pages, nostr: links and other DIDs alone, since a document is a
 * stranger's and a tab opens more than it should be able to ask for.
 */
export function didLinkUrl(value: string): string | null {
  const link = value.trim();
  if (/^https?:\/\//i.test(link)) {
    try {
      return new URL(link).href;
    } catch {
      return null;
    }
  }
  return parseNostrUri(link)?.uri ?? (isDidUri(link) ? link : null);
}

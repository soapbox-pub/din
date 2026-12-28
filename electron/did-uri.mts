// did: URIs (W3C Decentralized Identifiers), read the same way by main, which
// fetches the documents they name (did.mts), and the desktop, which shows
// them (src/lib/did.ts). Nothing here touches the network or Electron.
//
//   did:<method>:<identifier>[/path][?query][#fragment]
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

/** A did: URI, taken apart. */
export interface ParsedDid {
  /** The whole URI, its scheme lowercase. */
  uri: string;
  /** The DID alone: `did:<method>:<identifier>`. */
  did: string;
  method: string;
  /** The method's own identifier, as written. */
  id: string;
  /** What the fragment names in the document (a key, a service), or null. */
  fragment: string | null;
}

/** Longer than any DID a link would carry (a did:key of an RSA key is some 750). */
const MAX_LENGTH = 4096;

const DID_RE =
  /^did:([a-z0-9]+):((?:(?:[a-z0-9._-]|%[0-9a-f]{2})*:)*(?:[a-z0-9._-]|%[0-9a-f]{2})+)(?:\/[^?#]*)?(?:\?[^#]*)?(?:#(.*))?$/i;

/** Whether a string is a did: link, well formed or not: one line, with something after the scheme. */
export function isDidUri(input: string): boolean {
  const text = input.trim();
  return text.length <= MAX_LENGTH && /^did:\S+$/i.test(text);
}

/** Parse a did: URI, or null for one that isn't well formed. */
export function parseDid(input: string): ParsedDid | null {
  if (!isDidUri(input)) return null;
  const uri = input.trim().replace(/^did:/i, 'did:');
  const match = DID_RE.exec(uri);
  // A method's name is lowercase; `did:WEB:…` is no DID.
  if (!match || match[1] !== match[1].toLowerCase()) return null;
  return { uri, did: `did:${match[1]}:${match[2]}`, method: match[1], id: match[2], fragment: match[3] || null };
}

/** The host (with its port, if any) a did:web is on, or null if it names none. */
export function didWebHost(parsed: ParsedDid): string | null {
  if (parsed.method !== 'web') return null;
  let host: string;
  try {
    host = decodeURIComponent(parsed.id.split(':')[0]).toLowerCase();
  } catch {
    return null;
  }
  // A domain name, never an IP address (the method's spec), and never an
  // onion service, which would be looked up outside Tor.
  const match = /^((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])(:\d{1,5})?$/.exec(host);
  return match && !match[1].endsWith('.onion') ? host : null;
}

/**
 * Where a DID's document is published: did:web's on its own domain, did:plc's
 * in the PLC directory. Null for any other method, or an identifier its
 * method doesn't allow.
 */
export function didDocumentUrl(parsed: ParsedDid): string | null {
  if (parsed.method === 'plc') {
    return /^[a-z2-7]{24}$/.test(parsed.id) ? `https://plc.directory/${parsed.did}` : null;
  }
  const host = didWebHost(parsed);
  if (!host) return null;
  const path = parsed.id.split(':').slice(1);
  try {
    return new URL(`https://${host}/${path.length > 0 ? path.join('/') : '.well-known'}/did.json`).href;
  } catch {
    return null;
  }
}

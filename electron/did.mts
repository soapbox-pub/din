// DID documents, for the Web Browser's page about a did: link
// (src/components/desktop/apps/DidPage.tsx): did:web's from its domain and
// did:plc's from the PLC directory. Fetched here because many a did:web's
// server sends no CORS headers, and as napp.fetch does it: https only, no
// cookies, and never an address on the local network, which a link could
// otherwise have Din ask. The desktop reads and checks what comes back.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { ipcMain } from 'electron';
import { didDocumentUrl, parseDid } from './did-uri.mts';
import { fetchAbort, fetchRead, fetchStart } from './napp-fetch.mts';

/** Whose requests these are, to napp-fetch.mts: no site's. */
const SITE = 'din:did';

/** Larger than any DID document; past it, a server is sending something else. */
const MAX_BYTES = 256 * 1024;

/** A server's answer for a DID's document. */
export interface DidAnswer {
  status: number;
  body: string;
}

async function fetchDidDocument(did: string): Promise<DidAnswer> {
  const parsed = parseDid(did);
  const url = parsed && didDocumentUrl(parsed);
  if (!url) throw new Error('That DID has no document to fetch');
  const { id, status } = await fetchStart(SITE, {
    url,
    method: 'GET',
    headers: [['accept', 'application/did+json, application/did+ld+json, application/json']],
    body: null,
    redirect: 'follow',
  });
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await fetchRead(SITE, id); chunk; chunk = await fetchRead(SITE, id)) {
    size += chunk.byteLength;
    if (size > MAX_BYTES) {
      fetchAbort(SITE, id);
      throw new Error('That is too large to be a DID document');
    }
    chunks.push(chunk);
  }
  return { status, body: Buffer.concat(chunks).toString('utf8') };
}

export function registerDidHandlers(isShellSender: (event: Electron.IpcMainInvokeEvent) => boolean): void {
  ipcMain.handle('browser:fetchDidDocument', (event, did: unknown) => {
    if (!isShellSender(event) || typeof did !== 'string') throw new Error('Not allowed');
    return fetchDidDocument(did);
  });
}

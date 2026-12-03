import { NOSTRD_LOGIN } from '@/lib/nostrd';
import { signerMethodOf, type ProgramPermission, type ProgramSignerRequest } from '@/lib/programSigner';
import type { PermissionMethod, RequestedPermission } from '@/lib/signerPermissions';
import { connectScopes } from '@/lib/signerScopes';

/** The accounts kept in nostrd, the only ones it can give a program; Din's own first. */
export function nostrdAccounts(logins: readonly { type: string; pubkey: string }[]): string[] {
  return [...new Set(logins.filter((l) => l.type === NOSTRD_LOGIN).map((l) => l.pubkey))];
}

/** A login's permission as the site signer's connect prompt lists them (SignerPrompt's PermissionList). */
function asRequested(permission: ProgramPermission): RequestedPermission | null {
  const method = signerMethodOf(permission.type);
  if (!method || method === 'signPsbt') return null;
  if (method !== 'signEvent') return { method: method as PermissionMethod };
  if (permission.kind === undefined) return null;
  // A program can't narrow a kind whose tags decide its reach (an API, a
  // file server, an app's data) to one place, so the whole kind starts off.
  const broad = connectScopes(permission.kind, {})?.wholeKind?.broad ?? true;
  return { method, kind: permission.kind, ...(broad && { broad }) };
}

/** The permissions a login asked for that Din can grant, each as it's shown with its switch. */
export function listedPermissions(request: ProgramSignerRequest): { permission: ProgramPermission; shown: RequestedPermission }[] {
  return request.permissions.flatMap((permission) => {
    const shown = asRequested(permission);
    return shown ? [{ permission, shown }] : [];
  });
}

/** What a login grants with its switches untouched: everything listed but the broad kinds. */
export function defaultPermissions(request: ProgramSignerRequest): ProgramPermission[] {
  return listedPermissions(request)
    .filter(({ shown }) => !shown.broad)
    .map(({ permission }) => permission);
}

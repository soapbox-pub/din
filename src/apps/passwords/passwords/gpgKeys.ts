/**
 * Passwords' view of the GnuPG keyring (din.system.gpg, the `gpg`
 * permission; electron/file-signatures.mts): the keys Files signs with and
 * Git uses, kept by GnuPG beside the vault rather than in it. The vault's
 * lock doesn't reach them, so they're shown locked or not; a secret key's
 * own passphrase, asked for by GnuPG's pinentry, is what protects it.
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { GpgBridge, GpgKey } from '@/shared/fileSignatures';
import { openChildWindow } from '@/shared/childWindows';

const KEY = ['gpg', 'keyring'] as const;

export function useGpg(): GpgBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.din?.system.gpg;
}

/** The keyring, refetched whenever main says it changed (here, in another window, or by `din gpg`). */
export function useKeyring(enabled = true) {
  const gpg = useGpg();
  const queryClient = useQueryClient();
  useEffect(() => gpg?.onChanged(() => void queryClient.invalidateQueries({ queryKey: KEY })), [gpg, queryClient]);
  return useQuery({
    queryKey: KEY,
    queryFn: () => gpg!.keyring(),
    enabled: !!gpg && enabled,
    staleTime: Infinity,
  });
}

/** The windows the Keys section opens beside Passwords', by their `window` launch param. */
export type KeysWindow = 'new-key' | 'import-keys';

export function openKeysWindow(kind: KeysWindow): void {
  openChildWindow({ window: kind }, kind === 'new-key' ? { width: 460, height: 440 } : { width: 500, height: 520 });
}

/** A user ID's name and address ("Ada <ada@example.com>"). */
export function splitUserId(uid: string): { name: string; email: string } {
  const match = /^(.*?)\s*<([^<>]*)>$/.exec(uid.trim());
  return match ? { name: match[1], email: match[2] } : { name: uid.trim(), email: '' };
}

/** A fingerprint in groups of four, as GnuPG prints it. */
export function groupedFingerprint(fingerprint: string): string {
  return fingerprint.replace(/(.{4})(?=.)/g, '$1 ');
}

export function keyKind(key: GpgKey): string {
  return key.hasSecret ? 'Secret and public key' : 'Public key';
}

export function keyExpiry(key: GpgKey): string {
  if (!key.expiresAt) return 'Never';
  const date = new Date(key.expiresAt * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  return key.status === 'expired' ? `Expired ${date}` : date;
}

const STATUS: Record<GpgKey['status'], string> = {
  active: 'Active',
  expired: 'Expired',
  revoked: 'Revoked',
  disabled: 'Disabled',
  invalid: 'Invalid',
};

export function keyStatus(key: GpgKey): string {
  return STATUS[key.status];
}

export function matchesKey(key: GpgKey, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/\s+/g, '');
  if (!q) return true;
  return key.name.toLowerCase().replace(/\s+/g, '').includes(q) || key.fingerprint.toLowerCase().includes(q);
}

/** A name for an exported public key's file. */
export function exportName(key: GpgKey): string {
  const { name, email } = splitUserId(key.name);
  const base = (email || name).replace(/[^\p{L}\p{N}@._-]+/gu, '-').replace(/^-+|-+$/g, '');
  return `${base || key.fingerprint.slice(-16)}.asc`;
}

export function cleanGpgError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // The bridge's errors arrive as "Error invoking remote method '…': Error: …".
  return message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '').replace(/^gpg: /gm, '').trim() || 'GnuPG couldn’t do that.';
}

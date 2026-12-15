export const SIGNATURE_WINDOW_APP_ID = 'file-signatures';

export interface SigningKey {
  fingerprint: string;
  name: string;
}

export interface GpgKey extends SigningKey {
  hasSecret: boolean;
  inactiveName: boolean;
  expiresAt: number | null;
  status: 'active' | 'expired' | 'revoked' | 'disabled' | 'invalid';
}

export interface GpgImport {
  digest: string;
  keys: GpgKey[];
  revocations: string[];
}

/**
 * The GnuPG keyring, as an app with the `gpg` permission reaches it
 * (`din.system.gpg`, Passwords): the same keyring Files signs with and Git
 * uses. Paths never cross it: an import is the bytes of a file the user
 * handed the app, and an export the public key's text for the app to save.
 */
export interface GpgBridge {
  /** Every primary key, with whether its secret half is here. */
  keyring(): Promise<GpgKey[]>;
  /** Make an Ed25519 signing key for two years; GnuPG's pinentry asks for its passphrase. */
  createKey(name: string, email: string): Promise<void>;
  /** What importing a key file would add or revoke, without importing it. */
  previewKeyData(data: ArrayBuffer | Uint8Array): Promise<GpgImport>;
  /** Import the file previewed, if its bytes still have the preview's digest. */
  importKeyData(data: ArrayBuffer | Uint8Array, digest: string): Promise<void>;
  /** A key's public half, ASCII-armored. */
  publicKey(fingerprint: string): Promise<string>;
  /** Delete a key, secret half and all, from this keyring. It doesn't revoke it. */
  removeKey(fingerprint: string): Promise<void>;
  /** Hear the keyring change (here, by the `din gpg` command, or in another window). */
  onChanged(callback: () => void): () => void;
}

/** What Sign File and the `din gpg` command open: Passwords, on its Keys. */
export const PASSWORDS_KEYS_PARAMS = { section: 'keys' } as const;

/** Show text from a file name or a key's user ID without letting it hide or reorder what's around it. */
export function visibleSignatureText(text: string): string {
  return text.replace(/[\\\p{Cc}\p{Bidi_Control}]/gu, (char) =>
    char === '\\' ? '\\\\' : `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

export const GPG_IMPORT_WARNING = 'An import can update or revoke keys already in your keyring.';
export const GPG_REMOVE_WARNING = 'This deletes the local key, including any private key material. It does not revoke the key.';

export function gpgKeyName(key: GpgKey): string {
  if (!key.name) {
    return 'Unnamed key';
  }
  return visibleSignatureText(key.name) + (key.inactiveName ? ' (inactive identity)' : '');
}

export type SignatureResult =
  | { status: 'trusted' | 'untrusted'; fingerprint: string }
  | { status: 'invalid' | 'missing-key' | 'expired-or-revoked' };

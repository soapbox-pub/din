import type { GpgImport, GpgKey, SignatureResult, SigningKey } from '@/shared/fileSignatures';

export interface FileSignaturesBridge {
  keys(): Promise<SigningKey[]>;
  /** List primary public keys, including those with secret key material. */
  keyring(): Promise<GpgKey[]>;
  /** Create an Ed25519 signing key. GnuPG handles the passphrase prompt. */
  createKey(name: string, email: string): Promise<void>;
  /** Inspect a key file without importing it. Private key bytes stay in main. */
  prepareImport(file: string): Promise<GpgImport>;
  /** Import only the key file bytes approved by the user. */
  importKeys(file: string, digest: string): Promise<void>;
  /** Write an armored public key without replacing an existing file. */
  exportKey(fingerprint: string, file: string): Promise<void>;
  /** Remove the primary key and any corresponding secret key material. */
  removeKey(fingerprint: string): Promise<void>;
  prepare(file: string): Promise<string>;
  sign(file: string, fingerprint: string, version: string): Promise<string>;
  verify(file: string, signature: string): Promise<SignatureResult>;
}

declare global {
  interface Dinos {
    fileSignatures?: FileSignaturesBridge;
  }
}

export function getSignatureBridge(): FileSignaturesBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.dinos?.fileSignatures;
}

export function signatureMessage(result: SignatureResult): string {
  switch (result.status) {
    case 'trusted':
      return `Valid signature from a trusted key. Primary fingerprint: ${result.fingerprint}`;
    case 'untrusted':
      return `Valid signature, but the key is not trusted. Primary fingerprint: ${result.fingerprint}`;
    case 'missing-key':
      return 'The signer’s public key is not in your GnuPG keyring.';
    case 'expired-or-revoked':
      return 'The signature or signing key has expired, or the key has been revoked.';
    case 'invalid':
      return 'The signature is invalid or does not match the selected file.';
  }
}

// Keep filenames and key labels from hiding or reordering approval text.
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

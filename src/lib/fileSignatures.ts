import type { SignatureResult, SigningKey } from '@/shared/fileSignatures';

export interface FileSignaturesBridge {
  keys(): Promise<SigningKey[]>;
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

export const SIGNATURE_WINDOW_APP_ID = 'file-signatures';
export const GPG_KEYS_APP_ID = 'gpg-keys';
export const NEW_GPG_KEY_APP_ID = 'new-gpg-key';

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

export type SignatureResult =
  | { status: 'trusted' | 'untrusted'; fingerprint: string }
  | { status: 'invalid' | 'missing-key' | 'expired-or-revoked' };

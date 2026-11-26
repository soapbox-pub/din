export const SIGNATURE_WINDOW_APP_ID = 'file-signatures';

export interface SigningKey {
  fingerprint: string;
  name: string;
}

export type SignatureResult =
  | { status: 'trusted' | 'untrusted'; fingerprint: string }
  | { status: 'invalid' | 'missing-key' | 'expired-or-revoked' };

import { childChannel, openChildWindow } from '@/shared/childWindows';

/**
 * The windows Wallet opens beside its own, by their `window` launch param: a
 * Trezor's settings, and signing a message with an account's address. Each
 * is a child window of the one that opened it.
 */
export type WalletWindow = { window: 'device'; device: string } | { window: 'sign'; wallet: string; account: string; message?: string };

const SIZES: Record<WalletWindow['window'], { width: number; height: number }> = {
  device: { width: 560, height: 680 },
  sign: { width: 560, height: 620 },
};

export function openWalletWindow(kind: WalletWindow): void {
  openChildWindow(kind, SIZES[kind.window]);
}

/** The window a launch's params name, if they name one. */
export function walletWindowOf(params: Record<string, unknown>): WalletWindow | null {
  if (params.window === 'device' && typeof params.device === 'string') return { window: 'device', device: params.device };
  if (params.window === 'sign' && typeof params.wallet === 'string' && typeof params.account === 'string') {
    return { window: 'sign', wallet: params.wallet, account: params.account, ...(typeof params.message === 'string' ? { message: params.message } : {}) };
  }
  return null;
}

/** What a child window tells the main one. */
export type WalletWindowMessage = { type: 'device-changed' };

const channel = childChannel<WalletWindowMessage>('wallet');

export const announce = channel.post;
export const useWalletWindowMessages = channel.useMessages;

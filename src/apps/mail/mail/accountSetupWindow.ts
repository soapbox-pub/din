import { useCallback } from 'react';
import { useChildLine } from '@/shared/childWindows';

/** What Add a Mail Account tells the window that opened it: the account it added. */
export type AccountSetupMessage = { type: 'added'; accountId: string };

/**
 * A window of Mail's (the mailbox's, or Settings') opens Add a Mail Account
 * (AccountSetupWindow) as its child, on its line, so it hears what was
 * added: `first` when it's the first account.
 */
export function useAccountSetup(onAdded: (accountId: string) => void): (first: boolean) => void {
  const line = useChildLine<never, AccountSetupMessage>((message) => {
    if (message.type === 'added') onAdded(message.accountId);
  });
  return useCallback((first: boolean) => line.open({ window: 'add-account', ...(first ? { first: true } : {}) }, { width: 480, height: 680 }), [line]);
}

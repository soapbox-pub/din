/**
 * The desktop's Phone window (under Messages in the Dock): the call going
 * on, or a number to call. Opened by a call starting, Messages' and
 * Contacts' Call, and `tel:` links (which only fill the number in).
 */
export const PHONE_WINDOW_APP_ID = 'phone';

/** Its launch params. `call` dials at once; `at` makes each opening a new request. */
export interface PhoneWindowParams extends Record<string, unknown> {
  to?: string;
  phoneId?: string;
  call?: boolean;
  at?: number;
}

import type { CrxPopupFeatures } from '@/lib/crx';
import { screenRect } from '@/lib/monitors';

/** The hidden app a page's pop-up window opens in (see WebPopup). */
export const WEB_POPUP_APP_ID = 'web-popup';

/** The window's title bar and the pop-up's address strip, in px. */
const CHROME_HEIGHT = 36 + 33;
/** What a window's border adds to each dimension, in px. */
const BORDER = 2;

/**
 * The desktop window size for a pop-up whose page asked for this size,
 * kept on the screen.
 */
export function popupWindowSize(popup: CrxPopupFeatures): { width: number; height: number } {
  const screen = screenRect();
  return {
    width: Math.min(popup.width + BORDER, screen.width - 32),
    height: Math.min(popup.height + CHROME_HEIGHT + BORDER, screen.height - 96),
  };
}

/** The Web Browser's window for reviewing and installing a userscript. */
export const USERSCRIPT_INSTALL_APP_ID = 'install-userscript';

/** Its launch params: the script's source, and the *.user.js URL it came from. `at` starts it over. */
export function userscriptInstallParams(code: string, url?: string): Record<string, unknown> {
  return { code, url, at: Date.now() };
}

/**
 * Settings → Themes' Save as Theme…: naming the custom theme worn and
 * publishing it (kind 36767), in a window of its own under Settings
 * (SaveThemeWindow). One window; opening it again starts it over (`at`).
 */
export const SAVE_THEME_APP_ID = 'save-theme';

export function saveThemeParams(): Record<string, unknown> {
  return { at: Date.now() };
}

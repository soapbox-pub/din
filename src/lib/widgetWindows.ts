/**
 * The desktop widgets' windows: Add Widgets (the gallery, from the
 * desktop's right-click menu), and for one widget on the desktop, About
 * This Widget and Publish to Nostr… (from its right-click menu). Each is a
 * window of its own; About and Publish are one per widget (`widget`, its id
 * on the desktop).
 */
export const WIDGET_GALLERY_APP_ID = 'add-widgets';
export const ABOUT_WIDGET_APP_ID = 'about-widget';
export const PUBLISH_WIDGET_APP_ID = 'publish-widget';

/** About This Widget's or Publish's launch params, for the placed widget with this id. */
export function widgetWindowParams(widgetId: string): Record<string, unknown> {
  return { widget: widgetId };
}

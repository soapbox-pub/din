/**
 * What menus, popovers and tooltips keep within: the user's screen.
 *
 * Radix places them within the viewport by default, and in the desktop's
 * document the viewport isn't the screen: Din's window runs on past the
 * displays into the Assistant's area, where nothing is seen (screenRect in
 * src/lib/monitors.ts). A menu opened near the screen's right edge didn't
 * flip back, but opened into that area, out of sight. The desktop's
 * MonitorsProvider registers an invisible element over the screen here, and
 * the shared Radix wrappers in src/components/ui pass it as their
 * collisionBoundary. An app's own document never registers one: its
 * viewport is its window, and Radix's default is right there.
 */

let boundary: Element | null = null;

/** The element over the screen, or undefined where the viewport is the screen. */
export function screenBoundary(): Element | undefined {
  return boundary?.isConnected ? boundary : undefined;
}

/** For MonitorsProvider alone. */
export function setScreenBoundary(element: Element | null): void {
  boundary = element;
}

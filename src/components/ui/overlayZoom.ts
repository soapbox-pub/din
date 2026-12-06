import { createContext, useContext, type CSSProperties } from 'react';

/**
 * The zoom of the window an overlay opens from (src/lib/appZoom.ts). The
 * window's content is zoomed where it's drawn, but menus, popovers, tooltips
 * and dialogs mount on the desktop's layer (portalContainer), outside it, so
 * they take the zoom themselves. 1 outside a window.
 */
export const OverlayZoom = createContext(1);

/** `style` with the zoom of the window the overlay opens from. */
export function useOverlayZoom(style?: CSSProperties): CSSProperties | undefined {
  const zoom = useContext(OverlayZoom);
  return zoom === 1 ? style : { ...style, zoom };
}

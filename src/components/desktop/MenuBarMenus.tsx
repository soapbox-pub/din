import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useWindowIsTop } from '@/contexts/WindowFocusContext';
import { useMenuBarSlot } from '@/lib/menuBarSlot';
import { OverlayZoom } from '@/components/ui/overlayZoom';

/**
 * An app's menus (File, View, ...), shown in the menu bar beside its name
 * while its window is the focused one. The taskbar layout has no menu bar,
 * so there they don't show (their accelerators still work). Rendered
 * through a portal, so the menus keep the app's own context, but for its
 * window's zoom: the menu bar is the desktop's, at the desktop's size.
 */
export function MenuBarMenus({ children }: { children: ReactNode }) {
  const slot = useMenuBarSlot();
  const isTop = useWindowIsTop();
  if (!slot || !isTop) return null;
  return createPortal(<OverlayZoom.Provider value={1}>{children}</OverlayZoom.Provider>, slot);
}

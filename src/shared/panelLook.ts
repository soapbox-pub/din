import { createContext, useContext } from 'react';

/** How a PanelWindow is dressed: Din's own (after macOS's panels), or as Windows 7 did its dialogs. */
export type PanelLook = 'mac' | 'windows';

export const PanelLookContext = createContext<PanelLook>('mac');

/** The look of the PanelWindow this is in. */
export function usePanelLook(): PanelLook {
  return useContext(PanelLookContext);
}

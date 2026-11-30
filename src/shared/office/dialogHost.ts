import { createContext } from 'react';

/**
 * Whether an `OfficeDialog` is its window's own: true in a document's
 * dialog window (`OfficeWindowFrame`), where it draws itself as the
 * window, and false again inside it, where a dialog of that window's
 * (Name Manager's Edit Name) floats over it as in the document's window.
 */
export const DialogHostContext = createContext(false);

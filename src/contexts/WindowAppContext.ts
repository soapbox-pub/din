import { createContext, useContext } from 'react';

/** The id of the app whose window this content is in. Provided by Window. */
export const WindowAppContext = createContext<string | null>(null);

/** The hosting window's app id; `null` outside a Window. */
export function useWindowAppId(): string | null {
  return useContext(WindowAppContext);
}

/** The id of the window this content is in. Provided by Window. */
export const WindowIdContext = createContext<string | null>(null);

/** The hosting window's id; `null` outside a Window. */
export function useWindowId(): string | null {
  return useContext(WindowIdContext);
}

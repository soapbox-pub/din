import { useEffect, useRef } from 'react';

/**
 * Escape closes this window, as it closed the dialog the window took the
 * place of, unless something in it (an open menu, a field's own Escape)
 * took the key first, or `enabled` says not now (while it's working).
 */
export function useEscapeCloses(enabled = true): void {
  const on = useRef(enabled);
  useEffect(() => {
    on.current = enabled;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || !on.current) return;
      // A menu, a select's list or a popover open in the window: Escape is its.
      if (document.querySelector('[data-radix-popper-content-wrapper], [role="menu"], [role="listbox"]')) return;
      window.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

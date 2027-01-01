/**
 * Which of the accounts signed in, Nostr's or Ankh's, the desktop shows where
 * it can show only one (the menu bar's picture, the Start menu's name). It
 * says nothing of what either may do.
 */
export type Protocol = 'nostr' | 'ankh';

const KEY = 'din:front-protocol';
const listeners = new Set<() => void>();

export function getFront(): Protocol {
  try {
    return localStorage.getItem(KEY) === 'ankh' ? 'ankh' : 'nostr';
  } catch {
    return 'nostr';
  }
}

export function bringToFront(protocol: Protocol): void {
  if (getFront() === protocol) return;
  try {
    localStorage.setItem(KEY, protocol);
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

export function onFrontChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

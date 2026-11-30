import type { FindQuery } from './FindReplace';
import type { HeaderFooterChoice } from './HeaderFooter';

/**
 * Slides' dialogs that are windows of their own, child windows of the
 * presentation's (src/shared/office/officeWindows.ts): what each starts
 * from (`state`), what it asks the presentation to do (`action`) and what
 * it hears back (`reply`).
 */
export type SlidesWindows = {
  /** Find and Replace works on the slides as they are at each press, and says how it went. */
  find: {
    state: null;
    action: ({ op: 'find' } & FindQuery) | ({ op: 'replace' | 'replaceAll'; r: string } & FindQuery);
    reply: string | null;
  };
  /** Null when there's no slide to start from. */
  footer: { state: HeaderFooterChoice | null; action: { choice: HeaderFooterChoice; all: boolean }; reply: void };
};

export type SlidesWindowKind = keyof SlidesWindows;

const KINDS: readonly SlidesWindowKind[] = ['find', 'footer'];

export const isSlidesWindowKind = (kind: string | null): kind is SlidesWindowKind => KINDS.includes(kind as SlidesWindowKind);

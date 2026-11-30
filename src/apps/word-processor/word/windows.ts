import type { FontValues, ParagraphValues } from './dialogs';
import type { Section } from './read';

/**
 * Word Processor's dialogs that are windows of their own, child windows of
 * the document's (src/shared/office/officeWindows.ts): what each starts
 * from (`state`), what it asks the document to do (`action`) and what it
 * hears back (`reply`).
 */

export interface Stats {
  pages: number;
  words: number;
  chars: number;
  charsNoSpaces: number;
  paragraphs: number;
}

export interface FindQuery {
  q: string;
  matchCase: boolean;
  wholeWord: boolean;
}

export type WordWindows = {
  /** Null when there's no text to format any more. */
  font: { state: FontValues | null; action: FontValues; reply: void };
  paragraph: { state: ParagraphValues | null; action: ParagraphValues; reply: void };
  link: {
    state: { text: string; href: string; hasSelection: boolean } | null;
    action: { op: 'set'; text: string; href: string } | { op: 'remove' };
    reply: void;
  };
  /** Find and Replace works on the document as it is at each search, and says how it went. */
  replace: {
    state: null;
    action: ({ op: 'find' } & FindQuery) | ({ op: 'replace' | 'replaceAll'; r: string } & FindQuery);
    reply: string | null;
  };
  /** Word Count follows the document. */
  count: { state: Stats | null; action: null; reply: void };
  pageSetup: { state: Section; action: Section; reply: void };
};

export type WordWindowKind = keyof WordWindows;

const KINDS: readonly WordWindowKind[] = ['font', 'paragraph', 'link', 'replace', 'count', 'pageSetup'];

export const isWordWindowKind = (kind: string | null): kind is WordWindowKind => KINDS.includes(kind as WordWindowKind);

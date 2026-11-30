import type { Theme } from '@/shared/office/theme';
import type { FindOptions, NameRow, SortLevel } from './dialogs';
import type { FormatResult } from './formatResult';
import type { Style } from './model';

/**
 * Spreadsheet's dialogs that are windows of their own, child windows of the
 * workbook's (src/shared/office/officeWindows.tsx): what each starts from
 * (`state`), what it asks the workbook to do (`action`) and what it hears
 * back (`reply`).
 */

export interface Column {
  index: number;
  label: string;
}

export type SheetWindows = {
  format: {
    state: { style: Style; theme: Theme; sample: number | string | boolean | null; date1904: boolean; multi: boolean; merged: boolean };
    action: FormatResult;
    reply: void;
  };
  function: { state: { recent: string[] }; action: string; reply: void };
  find: { state: null; action: { op: 'find' | 'replace' | 'replaceAll'; o: FindOptions }; reply: string | null };
  moveSheet: { state: { sheets: string[]; current: number }; action: { before: number; copy: boolean }; reply: void };
  sort: { state: { columns: Column[]; header: boolean; initial: number }; action: { levels: SortLevel[]; header: boolean }; reply: void };
  dups: { state: { columns: Column[]; header: boolean }; action: { cols: number[]; header: boolean }; reply: void };
  names: {
    /** The workbook's names, and what New starts a name referring to (the selection). */
    state: { names: NameRow[]; selection: string };
    action: { op: 'delete'; name: string } | { op: 'define'; name: string; formula: string; old?: string };
    /** Why a name won't do, or null when it's defined. */
    reply: string | null;
  };
  link: { state: { text: string; url: string }; action: { op: 'set'; text: string; url: string } | { op: 'remove' }; reply: void };
};

export type SheetWindowKind = keyof SheetWindows;

const KINDS: readonly SheetWindowKind[] = ['format', 'function', 'find', 'moveSheet', 'sort', 'dups', 'names', 'link'];

export const isSheetWindowKind = (kind: string | null): kind is SheetWindowKind => KINDS.includes(kind as SheetWindowKind);

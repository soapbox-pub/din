/*
 * CAD's dialogs in windows of their own, each a child window of the
 * drawing's (src/shared/dialogWindows.ts), dressed as Windows does: what
 * each OK hands back, and each window's size. The ones that read the
 * drawing (its units, blocks and styles) are sent it once they're open, as
 * it's too big for a window's URL.
 */

import type { DimStyle, TextStyle } from '../model';

export type InsertResult = { name: string; scale: number; rotation: number };
export type TextStyleResult = [styles: TextStyle[], current: string];
export type DimStyleResult = [styles: DimStyle[], current: string];

export const DIALOG_SIZES = {
  units: { width: 640, height: 400 },
  drafting: { width: 560, height: 520 },
  insert: { width: 680, height: 560 },
  textstyle: { width: 680, height: 560 },
  dimstyle: { width: 760, height: 620 },
  about: { width: 520, height: 340 },
};

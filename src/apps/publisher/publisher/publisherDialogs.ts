/*
 * Publisher's dialogs in windows of their own, each a child window of the
 * document's (src/shared/dialogWindows.ts): what each OK hands back, and
 * each window's size. Text Frame Options previews on the page as it's
 * changed, as InDesign's does.
 */

export type Margins = { top: number; bottom: number; left: number; right: number; columns: number; gutter: number };
export type InsertPagesResult = [n: number, where: 'after' | 'before' | 'start' | 'end', at: number, master: string | null];
export type CornerResult = [option: string, radius: number];
export type SwatchResult = [name: string, space: 'CMYK' | 'RGB', values: number[]];
export type SetupResult = [w: number, h: number];

export const DIALOG_SIZES = {
  new: { width: 620, height: 640 },
  frameOptions: { width: 520, height: 560 },
  insertPages: { width: 420, height: 340 },
  margins: { width: 500, height: 420 },
  corners: { width: 400, height: 280 },
  swatch: { width: 480, height: 520 },
  setup: { width: 400, height: 320 },
  shortcuts: { width: 580, height: 640 },
  about: { width: 440, height: 340 },
};

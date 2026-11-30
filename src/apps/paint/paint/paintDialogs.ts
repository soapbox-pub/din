/*
 * Paint's dialogs in windows of their own, each a child window of the
 * picture's (src/shared/dialogWindows.ts), dressed as Windows does: what
 * each OK hands back, and each window's size.
 */

export type CanvasSizeResult = [w: number, h: number, stretch: boolean];

export const DIALOG_SIZES = {
  attributes: { width: 380, height: 360 },
  editColors: { width: 420, height: 420 },
  about: { width: 420, height: 300 },
};

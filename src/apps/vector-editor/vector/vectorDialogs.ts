/*
 * Vector Editor's dialogs in windows of their own, each a child window of
 * the document's (src/shared/dialogWindows.ts): what each OK hands back,
 * and each window's size. Move, Rotate, Reflect, Scale and Shear preview on
 * the document as they're changed, as Illustrator's do.
 */

import type { TransformSpec } from './dialogs';

export type ExportOptions = { format: 'png' | 'jpg' | 'svg' | 'pdf'; artboard: number | null; scale: number };
export type TransformResult = [spec: TransformSpec, copy: boolean];

export const DIALOG_SIZES = {
  new: { width: 860, height: 560 },
  transform: { width: 440, height: 380 },
  shape: { width: 400, height: 380 },
  export: { width: 420, height: 340 },
  setup: { width: 380, height: 240 },
  shortcuts: { width: 500, height: 640 },
};

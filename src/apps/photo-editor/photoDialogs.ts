import type { BackgroundChoice, FillContents } from '@/shared/photo/dialogs';

/*
 * Photo Editor's dialogs in windows of their own, each a child window of
 * the document's (src/shared/dialogWindows.ts): what each OK hands back,
 * and each window's size. The adjustments, filters and Layer Style preview
 * on the document as they're changed, as Photoshop's do.
 */

export type NewDocResult = [w: number, h: number, bg: BackgroundChoice, name: string];
export type ImageSizeResult = [w: number, h: number, smooth: boolean];
export type CanvasSizeResult = [w: number, h: number, anchor: [number, number], fill: 'background' | 'white' | 'black' | 'transparent'];
export type FillResult = [contents: FillContents, color: string, opacity: number];

export const DIALOG_SIZES = {
  new: { width: 460, height: 420 },
  imageSize: { width: 460, height: 400 },
  canvasSize: { width: 460, height: 440 },
  adjust: { width: 480, height: 560 },
  filter: { width: 420, height: 380 },
  fill: { width: 420, height: 300 },
  style: { width: 640, height: 480 },
};


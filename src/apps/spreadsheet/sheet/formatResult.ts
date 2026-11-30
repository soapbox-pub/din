import type { BorderSide, Style } from './model';

/*
 * What Format Cells' OK changes, as plain data, so the dialog in a window
 * of its own can send it to the workbook's window, which makes the change.
 */

export interface BorderResult {
  top?: BorderSide | null;
  bottom?: BorderSide | null;
  left?: BorderSide | null;
  right?: BorderSide | null;
  insideH?: BorderSide | null;
  insideV?: BorderSide | null;
}

/** What Format Cells' OK changes: the parts of the style touched, their borders, and merging. Plain data, so a window of its own can send it. */
export interface FormatResult {
  touched: FormatPart[];
  values: Pick<Style, 'numFmt' | 'h' | 'v' | 'font' | 'fill'> & { indent: number; wrap: boolean; shrink: boolean; rotate: number };
  borders: BorderResult | null;
  merge: boolean | null;
}

export type FormatPart = 'numFmt' | 'h' | 'v' | 'indent' | 'wrap' | 'shrink' | 'rotate' | 'font' | 'fill' | 'border' | 'merge';

/** A cell's style with Format Cells' changes made to it. */
export function patchStyle({ touched, values }: FormatResult, s: Style): Style {
  const t = new Set(touched);
  let n = { ...s };
  if (t.has('numFmt')) n.numFmt = values.numFmt;
  if (t.has('h')) n.h = values.h;
  if (t.has('v')) n.v = values.v;
  if (t.has('indent')) n.indent = values.indent || undefined;
  if (t.has('wrap')) n.wrap = values.wrap || undefined;
  if (t.has('shrink')) n.shrink = values.shrink || undefined;
  if (t.has('rotate')) n.rotate = values.rotate > 0 ? values.rotate : values.rotate < 0 ? 90 - values.rotate : undefined;
  if (t.has('font')) n = { ...n, font: { ...values.font } };
  if (t.has('fill')) n.fill = values.fill;
  return n;
}


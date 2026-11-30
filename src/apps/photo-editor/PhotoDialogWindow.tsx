import type { AdjustmentLayer, LayerEffectsInfo } from 'ag-psd';
import type { FilterSpec } from '@/shared/photo/adjust';
import { DIALOG_SURFACE } from '@/shared/photo/chrome';
import { AdjustmentDialog, CanvasSizeDialog, FillDialog, FilterDialog, ImageSizeDialog, LayerStyleDialog, NewDocDialog } from '@/shared/photo/dialogs';
import { dialogWindowParams, useDialogHost } from '@/shared/dialogWindows';
import { DialogWindowPage } from '@/shared/dialogWindowFrame';
import type { CanvasSizeResult, FillResult, ImageSizeResult, NewDocResult } from './photoDialogs';

/** The dialog a Photo Editor window was opened for, as a child window of its document's (photoDialogs.ts). */

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

export function PhotoDialogWindow() {
  return (
    <DialogWindowPage icon="/icons/apps/photo-editor.png" surface={DIALOG_SURFACE}>
      <PhotoDialog />
    </DialogWindowPage>
  );
}

function PhotoDialog() {
  const p = dialogWindowParams();
  switch (p.window) {
    case 'new':
      return <NewDocWindow initial={{ w: num(p.w, 1920), h: num(p.h, 1080) }} />;
    case 'imageSize':
      return <ImageSizeWindow w0={num(p.w0, 1)} h0={num(p.h0, 1)} />;
    case 'canvasSize':
      return <CanvasSizeWindow w0={num(p.w0, 1)} h0={num(p.h0, 1)} />;
    case 'adjust':
      return <AdjustWindow adj={p.adj as AdjustmentLayer} histogram={Array.isArray(p.histogram) ? (p.histogram as number[]) : null} />;
    case 'filter':
      return <FilterWindow spec={p.spec as FilterSpec} />;
    case 'fill':
      return <FillWindow fg={typeof p.fg === 'string' ? p.fg : '#000000'} />;
    case 'style':
      return <StyleWindow fx={(p.fx as LayerEffectsInfo | null) ?? null} />;
    default:
      return null;
  }
}

function NewDocWindow({ initial }: { initial: { w: number; h: number } }) {
  const host = useDialogHost<NewDocResult>();
  return <NewDocDialog initial={initial} onCancel={host.cancel} onCreate={(...r) => host.ok(r)} />;
}

function ImageSizeWindow({ w0, h0 }: { w0: number; h0: number }) {
  const host = useDialogHost<ImageSizeResult>();
  return <ImageSizeDialog w0={w0} h0={h0} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function CanvasSizeWindow({ w0, h0 }: { w0: number; h0: number }) {
  const host = useDialogHost<CanvasSizeResult>();
  return <CanvasSizeDialog w0={w0} h0={h0} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function AdjustWindow({ adj, histogram }: { adj: AdjustmentLayer; histogram: number[] | null }) {
  const host = useDialogHost<AdjustmentLayer, AdjustmentLayer>();
  return <AdjustmentDialog initial={adj} histogram={histogram} onCancel={host.cancel} onOk={host.ok} onPreview={host.preview} />;
}

function FilterWindow({ spec }: { spec: FilterSpec }) {
  const host = useDialogHost<FilterSpec, FilterSpec>();
  return <FilterDialog initial={spec} onCancel={host.cancel} onOk={host.ok} onPreview={host.preview} />;
}

function FillWindow({ fg }: { fg: string }) {
  const host = useDialogHost<FillResult>();
  return <FillDialog fg={fg} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function StyleWindow({ fx }: { fx: LayerEffectsInfo | null }) {
  const host = useDialogHost<LayerEffectsInfo, LayerEffectsInfo>();
  return <LayerStyleDialog initial={fx} onCancel={host.cancel} onOk={host.ok} onPreview={host.preview} />;
}

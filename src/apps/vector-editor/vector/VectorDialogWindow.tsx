import { DIALOG_SURFACE } from '@/shared/photo/chrome';
import { dialogWindowParams, useDialogHost } from '@/shared/dialogWindows';
import { DialogWindowPage } from '@/shared/dialogWindowFrame';
import { DocumentSetupDialog, ExportDialog, NewDocDialog, ShapeDialog, ShortcutsDialog, TransformDialogView, type NewDocSpec, type ShapeSpec, type TransformSpec } from './dialogs';
import type { TransformDialog } from './menus';
import type { Units } from './model';
import type { ExportOptions, TransformResult } from './vectorDialogs';

/** The dialog a Vector Editor window was opened for, as a child window of its document's (vectorDialogs.ts). */
export function VectorDialogWindow() {
  return (
    <DialogWindowPage icon="/icons/apps/vector-editor.png" surface={DIALOG_SURFACE}>
      <VectorDialog />
    </DialogWindowPage>
  );
}

function VectorDialog() {
  const p = dialogWindowParams();
  const units = (typeof p.units === 'string' ? p.units : 'pt') as Units;
  switch (p.window) {
    case 'new':
      return <NewDocWindow />;
    case 'transform':
      return <TransformWindow kind={p.kind as TransformDialog} units={units} initial={p.initial as TransformSpec} />;
    case 'shape':
      return <ShapeWindow kind={String(p.kind)} units={units} initial={p.initial as ShapeSpec} />;
    case 'export':
      return <ExportWindow artboards={Array.isArray(p.artboards) ? p.artboards.map(String) : []} />;
    case 'setup':
      return <SetupWindow units={units} />;
    case 'shortcuts':
      return <ShortcutsWindow />;
    default:
      return null;
  }
}

function NewDocWindow() {
  const host = useDialogHost<NewDocSpec>();
  return <NewDocDialog onCancel={host.cancel} onCreate={host.ok} />;
}

function TransformWindow({ kind, units, initial }: { kind: TransformDialog; units: Units; initial: TransformSpec }) {
  const host = useDialogHost<TransformResult, TransformSpec>();
  return <TransformDialogView kind={kind} units={units} initial={initial} onPreview={host.preview} onCancel={host.cancel} onOk={(s, copy) => host.ok([s, copy])} />;
}

function ShapeWindow({ kind, units, initial }: { kind: string; units: Units; initial: ShapeSpec }) {
  const host = useDialogHost<ShapeSpec>();
  return <ShapeDialog kind={kind} units={units} initial={initial} onCancel={host.cancel} onOk={host.ok} />;
}

function ExportWindow({ artboards }: { artboards: string[] }) {
  const host = useDialogHost<ExportOptions>();
  return <ExportDialog artboards={artboards} onCancel={host.cancel} onOk={host.ok} />;
}

function SetupWindow({ units }: { units: Units }) {
  const host = useDialogHost<Units>();
  return <DocumentSetupDialog units={units} onCancel={host.cancel} onOk={host.ok} />;
}

function ShortcutsWindow() {
  const host = useDialogHost();
  return <ShortcutsDialog onClose={host.cancel} />;
}

import { dialogWindowParams, useDialogHost } from '@/shared/dialogWindows';
import { DialogWindowPage } from '@/shared/dialogWindowFrame';
import type { Drawing } from '../model';
import type { DimStyleResult, InsertResult, TextStyleResult } from './cadDialogs';
import { DIALOG_SURFACE } from './chrome';
import { AboutDialog, DimStyleDialog, DraftingDialog, InsertDialog, TextStyleDialog, UnitsDialog, type DraftSettings } from './dialogs';

/** The dialog a CAD window was opened for, as a child window of its drawing's (cadDialogs.ts). */
export function CadDialogWindow() {
  return (
    <DialogWindowPage look="windows" icon="/icons/apps/cad.png" surface={DIALOG_SURFACE}>
      <CadDialog />
    </DialogWindowPage>
  );
}

function CadDialog() {
  const p = dialogWindowParams();
  switch (p.window) {
    case 'units':
      return <UnitsWindow />;
    case 'drafting':
      return <DraftingWindow s={p.settings as DraftSettings} />;
    case 'insert':
      return <InsertWindow />;
    case 'textstyle':
      return <TextStyleWindow />;
    case 'dimstyle':
      return <DimStyleWindow />;
    case 'about':
      return <AboutWindow />;
    default:
      return null;
  }
}

function UnitsWindow() {
  const host = useDialogHost<Drawing['header'], never, Drawing>();
  return host.data ? <UnitsDialog drawing={host.data} onCancel={host.cancel} onOk={host.ok} /> : null;
}

function DraftingWindow({ s }: { s: DraftSettings }) {
  const host = useDialogHost<DraftSettings>();
  return <DraftingDialog s={s} onCancel={host.cancel} onOk={host.ok} />;
}

function InsertWindow() {
  const host = useDialogHost<InsertResult, never, Drawing>();
  return host.data ? <InsertDialog drawing={host.data} onCancel={host.cancel} onOk={host.ok} /> : null;
}

function TextStyleWindow() {
  const host = useDialogHost<TextStyleResult, never, Drawing>();
  return host.data ? <TextStyleDialog drawing={host.data} onCancel={host.cancel} onOk={(...r) => host.ok(r)} /> : null;
}

function DimStyleWindow() {
  const host = useDialogHost<DimStyleResult, never, Drawing>();
  return host.data ? <DimStyleDialog drawing={host.data} onCancel={host.cancel} onOk={(...r) => host.ok(r)} /> : null;
}

function AboutWindow() {
  const host = useDialogHost();
  return <AboutDialog onClose={host.cancel} />;
}

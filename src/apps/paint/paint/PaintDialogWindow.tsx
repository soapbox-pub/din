import { dialogWindowParams, useDialogHost } from '@/shared/dialogWindows';
import { DialogWindowPage } from '@/shared/dialogWindowFrame';
import { AboutDialog, AttributesDialog, EditColorsDialog } from './dialogs';
import type { CanvasSizeResult } from './paintDialogs';

/** The dialog a Paint window was opened for, as a child window of its picture's (paintDialogs.ts). */
export function PaintDialogWindow() {
  return (
    <DialogWindowPage look="windows" icon="/icons/apps/paint.png" surface="text-black">
      <PaintDialog />
    </DialogWindowPage>
  );
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function PaintDialog() {
  const p = dialogWindowParams();
  switch (p.window) {
    case 'attributes':
      return <AttributesWindow width={num(p.width, 1)} height={num(p.height, 1)} />;
    case 'editColors':
      return <EditColorsWindow color={typeof p.color === 'string' ? p.color : '#000000'} />;
    case 'about':
      return <AboutWindow />;
    default:
      return null;
  }
}

function AttributesWindow({ width, height }: { width: number; height: number }) {
  const host = useDialogHost<CanvasSizeResult>();
  return <AttributesDialog width={width} height={height} onClose={host.cancel} onApply={(...r) => host.ok(r)} />;
}

function EditColorsWindow({ color }: { color: string }) {
  const host = useDialogHost<string>();
  return <EditColorsDialog color={color} onClose={host.cancel} onOk={host.ok} />;
}

function AboutWindow() {
  const host = useDialogHost();
  return <AboutDialog onClose={host.cancel} />;
}

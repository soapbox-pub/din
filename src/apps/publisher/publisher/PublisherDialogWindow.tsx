import { DIALOG_SURFACE } from '@/shared/photo/chrome';
import { dialogWindowParams, useDialogHost } from '@/shared/dialogWindows';
import { DialogWindowPage } from '@/shared/dialogWindowFrame';
import { AboutDialog, CornerDialog, DocumentSetupDialog, InsertPagesDialog, MarginsDialog, NewDocDialog, ShortcutsDialog, SwatchDialog, TextFrameOptionsDialog } from './dialogs';
import type { NewDocSettings } from './newdoc';
import type { FrameOptions } from './ops';
import type { CornerResult, InsertPagesResult, Margins, SetupResult, SwatchResult } from './publisherDialogs';
import type { Unit } from './units';

/** The dialog a Publisher window was opened for, as a child window of its document's (publisherDialogs.ts). */
export function PublisherDialogWindow() {
  return (
    <DialogWindowPage icon="/icons/apps/publisher.png" surface={DIALOG_SURFACE}>
      <PublisherDialog />
    </DialogWindowPage>
  );
}

const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function PublisherDialog() {
  const p = dialogWindowParams();
  const unit = (typeof p.unit === 'string' ? p.unit : 'pt') as Unit;
  switch (p.window) {
    case 'new':
      return <NewDocWindow />;
    case 'frameOptions':
      return <FrameOptionsWindow initial={p.initial as FrameOptions} unit={unit} />;
    case 'insertPages':
      return <InsertPagesWindow count={num(p.count, 1)} masters={Array.isArray(p.masters) ? (p.masters as { self: string; name: string }[]) : []} />;
    case 'margins':
      return <MarginsWindow initial={p.initial as Margins} unit={unit} />;
    case 'corners':
      return <CornersWindow initial={p.initial as { option: string; radius: number }} unit={unit} />;
    case 'swatch':
      return <SwatchWindow title={String(p.title)} initial={p.initial as SwatchResultInit} />;
    case 'setup':
      return <SetupWindow initial={p.initial as { width: number; height: number; facing: boolean }} unit={unit} />;
    case 'shortcuts':
      return <ShortcutsWindow />;
    case 'about':
      return <AboutWindow />;
    default:
      return null;
  }
}

type SwatchResultInit = { name: string; space: 'CMYK' | 'RGB'; values: number[] };

function NewDocWindow() {
  const host = useDialogHost<NewDocSettings>();
  return <NewDocDialog onCancel={host.cancel} onCreate={host.ok} />;
}

function FrameOptionsWindow({ initial, unit }: { initial: FrameOptions; unit: Unit }) {
  const host = useDialogHost<FrameOptions, FrameOptions>();
  return <TextFrameOptionsDialog initial={initial} unit={unit} onCancel={host.cancel} onOk={host.ok} onPreview={host.preview} />;
}

function InsertPagesWindow({ count, masters }: { count: number; masters: { self: string; name: string }[] }) {
  const host = useDialogHost<InsertPagesResult>();
  return <InsertPagesDialog count={count} masters={masters} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function MarginsWindow({ initial, unit }: { initial: Margins; unit: Unit }) {
  const host = useDialogHost<Margins>();
  return <MarginsDialog initial={initial} unit={unit} onCancel={host.cancel} onOk={host.ok} />;
}

function CornersWindow({ initial, unit }: { initial: { option: string; radius: number }; unit: Unit }) {
  const host = useDialogHost<CornerResult>();
  return <CornerDialog initial={initial} unit={unit} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function SwatchWindow({ title, initial }: { title: string; initial: SwatchResultInit }) {
  const host = useDialogHost<SwatchResult>();
  return <SwatchDialog title={title} initial={initial} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function SetupWindow({ initial, unit }: { initial: { width: number; height: number; facing: boolean }; unit: Unit }) {
  const host = useDialogHost<SetupResult>();
  return <DocumentSetupDialog initial={initial} unit={unit} onCancel={host.cancel} onOk={(...r) => host.ok(r)} />;
}

function ShortcutsWindow() {
  const host = useDialogHost();
  return <ShortcutsDialog onClose={host.cancel} />;
}

function AboutWindow() {
  const host = useDialogHost();
  return <AboutDialog onClose={host.cancel} />;
}

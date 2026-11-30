import { useState } from 'react';
import { closeWindow, useOfficeWindow } from '@/shared/office/officeWindows';
import { InWindowDialog, OfficeWindowFrame, OfficeWindowWaiting } from '@/shared/office/OfficeWindowFrame';
import type { FormatTab } from './commands';
import { DefineNameDialog, FindDialog, FormatCellsDialog, InsertFunctionDialog, LinkDialog, MoveSheetDialog, NameManagerDialog, RemoveDuplicatesDialog, SortDialog } from './dialogs';
import type { SheetWindowKind, SheetWindows } from './windows';

/**
 * A Spreadsheet dialog in a window of its own, over the workbook's window
 * that opened it (by its `window` launch param): the same dialog the
 * workbook used to show over itself, asking the workbook to do what it
 * says (sheet/windows.ts).
 */
export function SheetDialogWindow({ kind }: { kind: SheetWindowKind }) {
  return <OfficeWindowFrame app="excel">{BODIES[kind]()}</OfficeWindowFrame>;
}

const TITLES: Record<SheetWindowKind, string> = {
  format: 'Format Cells',
  function: 'Insert Function',
  find: 'Find and Replace',
  moveSheet: 'Move or Copy',
  sort: 'Sort',
  dups: 'Remove Duplicates',
  names: 'Name Manager',
  link: 'Insert Hyperlink',
};

/** Asks the workbook, then closes: a dialog's OK. */
const thenClose = (p: Promise<unknown>) => void p.then(closeWindow);

function FormatWindow() {
  const w = useOfficeWindow<SheetWindows['format']>('format');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.format} connected={w.connected} />;
  const tab = typeof w.params.tab === 'string' ? (w.params.tab as FormatTab) : 'number';
  return <FormatCellsDialog initialTab={tab} {...w.state} onOk={(res) => thenClose(w.act(res))} onCancel={closeWindow} />;
}

function FunctionWindow() {
  const w = useOfficeWindow<SheetWindows['function']>('function');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.function} connected={w.connected} />;
  const category = typeof w.params.category === 'string' ? w.params.category : undefined;
  return <InsertFunctionDialog initialCategory={category} recent={w.state.recent} onOk={(name) => thenClose(w.act(name))} onCancel={closeWindow} />;
}

/** Find and Replace stays open while the workbook is worked on, each search on it as it is then. */
function FindWindow() {
  const w = useOfficeWindow<SheetWindows['find']>('find');
  if (!w.connected) return <OfficeWindowWaiting title={TITLES.find} connected={false} />;
  return (
    <FindDialog
      replace={w.params.replace === true}
      initial=""
      onFind={(o) => w.act({ op: 'find', o })}
      onReplace={(o) => w.act({ op: 'replace', o })}
      onReplaceAll={(o) => w.act({ op: 'replaceAll', o })}
      onClose={closeWindow}
    />
  );
}

function MoveSheetWindow() {
  const w = useOfficeWindow<SheetWindows['moveSheet']>('moveSheet');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.moveSheet} connected={w.connected} />;
  return <MoveSheetDialog {...w.state} onOk={(before, copy) => thenClose(w.act({ before, copy }))} onCancel={closeWindow} />;
}

function SortWindow() {
  const w = useOfficeWindow<SheetWindows['sort']>('sort');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.sort} connected={w.connected} />;
  return <SortDialog columns={w.state.columns} initialHeader={w.state.header} initial={w.state.initial} onOk={(levels, header) => thenClose(w.act({ levels, header }))} onCancel={closeWindow} />;
}

function DupsWindow() {
  const w = useOfficeWindow<SheetWindows['dups']>('dups');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.dups} connected={w.connected} />;
  return <RemoveDuplicatesDialog columns={w.state.columns} initialHeader={w.state.header} onOk={(cols, header) => thenClose(w.act({ cols, header }))} onCancel={closeWindow} />;
}

/** Name Manager follows the workbook's names; New and Edit ask for a name over it. */
function NamesWindow() {
  const w = useOfficeWindow<SheetWindows['names']>('names');
  const [editing, setEditing] = useState<{ name: string; formula: string; old?: string } | null>(null);
  if (!w.state) return <OfficeWindowWaiting title={TITLES.names} connected={w.connected} />;
  const { names, selection } = w.state;
  return (
    <>
      <NameManagerDialog
        names={names}
        onNew={() => setEditing({ name: '', formula: selection })}
        onEdit={(name) => {
          const n = names.find((x) => x.name === name);
          if (n) setEditing({ name: n.name, formula: n.formula, old: n.name });
        }}
        onDelete={(name) => void w.act({ op: 'delete', name })}
        onClose={closeWindow}
      />
      {editing && (
        <InWindowDialog>
          <DefineNameDialog
            initial={editing}
            onOk={async (name, formula) => {
              const problem = await w.act({ op: 'define', name, formula, old: editing.old });
              if (!problem) setEditing(null);
              return problem;
            }}
            onCancel={() => setEditing(null)}
          />
        </InWindowDialog>
      )}
    </>
  );
}

function LinkWindow() {
  const w = useOfficeWindow<SheetWindows['link']>('link');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.link} connected={w.connected} />;
  return (
    <LinkDialog
      initial={w.state}
      onOk={(text, url) => thenClose(w.act({ op: 'set', text, url }))}
      onRemove={w.state.url ? () => thenClose(w.act({ op: 'remove' })) : undefined}
      onCancel={closeWindow}
    />
  );
}

const BODIES: Record<SheetWindowKind, () => React.ReactNode> = {
  format: () => <FormatWindow />,
  function: () => <FunctionWindow />,
  find: () => <FindWindow />,
  moveSheet: () => <MoveSheetWindow />,
  sort: () => <SortWindow />,
  dups: () => <DupsWindow />,
  names: () => <NamesWindow />,
  link: () => <LinkWindow />,
};

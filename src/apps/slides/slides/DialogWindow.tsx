import { useEffect } from 'react';
import { closeWindow, useOfficeWindow } from '@/shared/office/officeWindows';
import { OfficeWindowFrame, OfficeWindowWaiting } from '@/shared/office/OfficeWindowFrame';
import { FindReplaceDialog } from './FindReplace';
import { HeaderFooterDialog } from './HeaderFooter';
import type { SlidesWindowKind, SlidesWindows } from './windows';

/**
 * A Slides dialog in a window of its own, over the presentation's window
 * that opened it (by its `window` launch param), asking the presentation to
 * do what it says (slides/windows.ts).
 */
export function SlidesDialogWindow({ kind }: { kind: SlidesWindowKind }) {
  return <OfficeWindowFrame app="powerpoint">{kind === 'find' ? <FindWindow /> : <FooterWindow />}</OfficeWindowFrame>;
}

/** Find and Replace stays open while the slides are worked on, each search on them as they are then. */
function FindWindow() {
  const w = useOfficeWindow<SlidesWindows['find']>('find');
  if (!w.connected) return <OfficeWindowWaiting title="Find" connected={false} />;
  return (
    <FindReplaceDialog
      initialFind={typeof w.params.find === 'string' ? w.params.find : ''}
      initialMode={w.params.mode === 'replace' ? 'replace' : 'find'}
      onFind={(f) => w.act({ op: 'find', ...f })}
      onReplace={(f, r) => w.act({ op: 'replace', r, ...f })}
      onReplaceAll={(f, r) => w.act({ op: 'replaceAll', r, ...f })}
      onClose={closeWindow}
    />
  );
}

function FooterWindow() {
  const w = useOfficeWindow<SlidesWindows['footer']>('footer');
  // Nothing to start from (no slide): nothing to ask.
  useEffect(() => {
    if (w.ready && !w.state) closeWindow();
  }, [w.ready, w.state]);
  if (!w.state) return <OfficeWindowWaiting title="Header and Footer" connected={w.connected} />;
  return <HeaderFooterDialog initial={w.state} onApply={(choice, all) => void w.act({ choice, all }).then(closeWindow)} onCancel={closeWindow} />;
}

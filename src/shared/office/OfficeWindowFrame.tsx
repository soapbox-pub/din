import type { ReactNode } from 'react';
import type { OfficeApp } from './accent';
import { OfficeButton, OfficeDialog, OfficeFrame } from './chrome';
import { DialogHostContext } from './dialogHost';

/**
 * A dialog window's page: Office's colors and styles (AERO_CSS, as the
 * document's window has them), with an OfficeDialog in it drawn as the
 * window itself.
 */
export function OfficeWindowFrame({ app, children }: { app: OfficeApp; children: ReactNode }) {
  return (
    <OfficeFrame app={app} className="bg-transparent text-[13px] select-text">
      <DialogHostContext.Provider value>{children}</DialogHostContext.Provider>
    </OfficeFrame>
  );
}

/** A dialog a dialog window asks over itself (Name Manager's Edit Name), modal in it as in the document's window. */
export function InWindowDialog({ children }: { children: ReactNode }) {
  return <DialogHostContext.Provider value={false}>{children}</DialogHostContext.Provider>;
}

/** What a dialog window shows when it has no document to work on (nothing, for the moment before its document answers). */
export function OfficeWindowWaiting({ title, connected }: { title: string; connected: boolean }) {
  if (connected) return null;
  return (
    <OfficeDialog title={title} onCancel={() => window.close()} footer={<OfficeButton onClick={() => window.close()}>Close</OfficeButton>}>
      <p className="text-[13px] text-[#424242]">This window’s document isn’t open any more.</p>
    </OfficeDialog>
  );
}

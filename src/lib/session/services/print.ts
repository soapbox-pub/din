import type { SessionContext } from '@/lib/session/context';
import { notify } from '@/lib/notificationCenter';
import { getPrintingBridge, onShowPrintDialog, PRINT_WINDOW_APP_ID, type PrintDocument } from '@/lib/printing';

const SOURCE = { appId: 'settings', name: 'Printing' };

/**
 * Printing for the session: a print window for each page that asks
 * (window.print(), Ctrl+P, the browser's menu) and each file from Files
 * and Preview (src/components/desktop/apps/PrintWindow.tsx); and a word
 * when a printer stops with a job waiting (out of paper, offline), and when
 * that job prints after all.
 *
 * Does nothing outside the Electron shell.
 */
export default function print(ctx: SessionContext): () => void {
  const bridge = getPrintingBridge();
  if (!bridge) return () => {};
  // Print windows from before a reload are gone (they're never restored).
  void bridge.reset();
  const show = (document: PrintDocument) => ctx.actions.open(PRINT_WINDOW_APP_ID, { document });
  const offOpen = bridge.onOpen(show);
  const offShow = onShowPrintDialog(show);
  const offEvent = bridge.onEvent((event) => {
    const replaceKey = `print:${event.printer}:${event.title}`;
    if (event.type === 'problem') {
      notify({
        source: SOURCE,
        title: `${event.printer}: ${event.problem}`,
        body: `“${event.title}” will print once it’s sorted out.`,
        replaceKey,
        onActivate: () => ctx.actions.open('settings', { section: 'printers' }),
      });
    } else {
      notify({ source: SOURCE, title: `“${event.title}” printed`, body: event.printer, replaceKey });
    }
  });
  return () => {
    offOpen();
    offShow();
    offEvent();
  };
}

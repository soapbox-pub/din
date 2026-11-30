import { useEffect, useState } from 'react';
import { closeWindow, useOfficeWindow } from '@/shared/office/officeWindows';
import { OfficeWindowFrame, OfficeWindowWaiting } from '@/shared/office/OfficeWindowFrame';
import { FontDialog, LinkDialog, PageSetupDialog, ParagraphDialog, ReplaceDialog, WordCountDialog } from './dialogs';
import type { WordWindowKind, WordWindows } from './windows';

/**
 * A Word Processor dialog in a window of its own, over the document's
 * window that opened it (by its `window` launch param): the same dialog the
 * document used to show over itself, asking the document to do what it
 * says (word/windows.ts).
 */
export function WordDialogWindow({ kind }: { kind: WordWindowKind }) {
  return <OfficeWindowFrame app="word">{BODIES[kind]()}</OfficeWindowFrame>;
}

const TITLES: Record<WordWindowKind, string> = {
  font: 'Font',
  paragraph: 'Paragraph',
  link: 'Insert Hyperlink',
  replace: 'Find and Replace',
  count: 'Word Count',
  pageSetup: 'Page Setup',
};

/** Asks the document, then closes: a dialog's OK. */
const thenClose = (p: Promise<unknown>) => void p.then(closeWindow);

/** The window closes when the document has nothing for it (the text it was about is gone). */
function useCloseWhenEmpty(ready: boolean, state: unknown) {
  useEffect(() => {
    if (ready && state === null) closeWindow();
  }, [ready, state]);
}

function FontWindow() {
  const w = useOfficeWindow<WordWindows['font']>('font');
  useCloseWhenEmpty(w.ready, w.state);
  if (!w.state) return <OfficeWindowWaiting title={TITLES.font} connected={w.connected} />;
  return <FontDialog initial={w.state} onOk={(v) => thenClose(w.act(v))} onCancel={closeWindow} />;
}

function ParagraphWindow() {
  const w = useOfficeWindow<WordWindows['paragraph']>('paragraph');
  useCloseWhenEmpty(w.ready, w.state);
  if (!w.state) return <OfficeWindowWaiting title={TITLES.paragraph} connected={w.connected} />;
  return <ParagraphDialog initial={w.state} onOk={(v) => thenClose(w.act(v))} onCancel={closeWindow} />;
}

function LinkWindow() {
  const w = useOfficeWindow<WordWindows['link']>('link');
  useCloseWhenEmpty(w.ready, w.state);
  if (!w.state) return <OfficeWindowWaiting title={TITLES.link} connected={w.connected} />;
  return (
    <LinkDialog
      initialText={w.state.text}
      initialHref={w.state.href}
      hasSelection={w.state.hasSelection}
      onOk={(text, href) => thenClose(w.act({ op: 'set', text, href }))}
      onRemove={w.state.href ? () => thenClose(w.act({ op: 'remove' })) : undefined}
      onCancel={closeWindow}
    />
  );
}

/** Find and Replace stays open while the document is worked on, each search on it as it is then. */
function ReplaceWindow() {
  const w = useOfficeWindow<WordWindows['replace']>('replace');
  const [message, setMessage] = useState<string | null>(null);
  if (!w.connected) return <OfficeWindowWaiting title={TITLES.replace} connected={false} />;
  const ask = (action: WordWindows['replace']['action']) => void w.act(action).then(setMessage);
  return (
    <ReplaceDialog
      initialFind={typeof w.params.find === 'string' ? w.params.find : ''}
      message={message}
      onFind={(q, matchCase, wholeWord) => ask({ op: 'find', q, matchCase, wholeWord })}
      onReplace={(q, r, matchCase, wholeWord) => ask({ op: 'replace', q, r, matchCase, wholeWord })}
      onReplaceAll={(q, r, matchCase, wholeWord) => ask({ op: 'replaceAll', q, r, matchCase, wholeWord })}
      onCancel={closeWindow}
    />
  );
}

/** Word Count stays open, counting as the document changes. */
function CountWindow() {
  const w = useOfficeWindow<WordWindows['count']>('count');
  useCloseWhenEmpty(w.ready, w.state);
  if (!w.state) return <OfficeWindowWaiting title={TITLES.count} connected={w.connected} />;
  return <WordCountDialog stats={w.state} onClose={closeWindow} />;
}

function PageSetupWindow() {
  const w = useOfficeWindow<WordWindows['pageSetup']>('pageSetup');
  if (!w.state) return <OfficeWindowWaiting title={TITLES.pageSetup} connected={w.connected} />;
  return <PageSetupDialog section={w.state} onOk={(s) => thenClose(w.act(s))} onCancel={closeWindow} />;
}

const BODIES: Record<WordWindowKind, () => React.ReactNode> = {
  font: () => <FontWindow />,
  paragraph: () => <ParagraphWindow />,
  link: () => <LinkWindow />,
  replace: () => <ReplaceWindow />,
  count: () => <CountWindow />,
  pageSetup: () => <PageSetupWindow />,
};

import { startApp } from '@/sdk/start';
import { dialogWindowKind } from '@/shared/office/officeWindows';
import { WordDialogWindow } from './word/DialogWindow';
import { isWordWindowKind } from './word/windows';
import { WordProcessor } from './WordProcessor';

// A document, or one of its dialogs in a window of its own (its `window` launch param).
void startApp(() => {
  const kind = dialogWindowKind();
  return isWordWindowKind(kind) ? <WordDialogWindow kind={kind} /> : <WordProcessor />;
});

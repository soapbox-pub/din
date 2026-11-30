import { startApp } from '@/sdk/start';
import { dialogWindowKind } from '@/shared/office/officeWindows';
import { SlidesDialogWindow } from './slides/DialogWindow';
import { isSlidesWindowKind } from './slides/windows';
import { Slides } from './Slides';

// A presentation, or one of its dialogs in a window of its own (its `window` launch param).
void startApp(() => {
  const kind = dialogWindowKind();
  return isSlidesWindowKind(kind) ? <SlidesDialogWindow kind={kind} /> : <Slides />;
});

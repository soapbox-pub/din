import { startApp } from '@/sdk/start';
import { dialogWindowKind } from '@/shared/office/officeWindows';
import { SheetDialogWindow } from './sheet/DialogWindow';
import { isSheetWindowKind } from './sheet/windows';
import { Spreadsheet } from './Spreadsheet';

// A workbook, or one of its dialogs in a window of its own (its `window` launch param).
void startApp(() => {
  const kind = dialogWindowKind();
  return isSheetWindowKind(kind) ? <SheetDialogWindow kind={kind} /> : <Spreadsheet />;
});

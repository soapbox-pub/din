import { startApp } from '@/sdk/start';
import { isDialogWindow } from '@/shared/dialogWindows';
import { PhotoDialogWindow } from './PhotoDialogWindow';
import { PhotoEditor } from './PhotoEditor';

void startApp(() => (isDialogWindow() ? <PhotoDialogWindow /> : <PhotoEditor />));

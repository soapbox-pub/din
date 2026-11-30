import { startApp } from '@/sdk/start';
import { isDialogWindow } from '@/shared/dialogWindows';
import { VectorDialogWindow } from './vector/VectorDialogWindow';
import { VectorEditor } from './VectorEditor';

void startApp(() => (isDialogWindow() ? <VectorDialogWindow /> : <VectorEditor />));

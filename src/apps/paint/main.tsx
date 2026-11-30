import { startApp } from '@/sdk/start';
import { isDialogWindow } from '@/shared/dialogWindows';
import { PaintDialogWindow } from './paint/PaintDialogWindow';
import { Paint } from './Paint';

void startApp(() => (isDialogWindow() ? <PaintDialogWindow /> : <Paint />));

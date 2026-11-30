import { startApp } from '@/sdk/start';
import { isDialogWindow } from '@/shared/dialogWindows';
import { CadDialogWindow } from './cad/ui/CadDialogWindow';
import { CAD } from './CAD';

void startApp(() => (isDialogWindow() ? <CadDialogWindow /> : <CAD />));

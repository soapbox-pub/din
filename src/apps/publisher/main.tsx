import { startApp } from '@/sdk/start';
import { isDialogWindow } from '@/shared/dialogWindows';
import { PublisherDialogWindow } from './publisher/PublisherDialogWindow';
import { Publisher } from './Publisher';

void startApp(() => (isDialogWindow() ? <PublisherDialogWindow /> : <Publisher />));

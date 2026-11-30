import { startApp } from '@/sdk/start';
import { windowLaunch } from '@/shared/launch';
import { Studio } from './Studio';
import { GoLiveWindow } from './ui/GoLive';

// Go Live opens as a window of Studio's own beside the main one (ui/goLiveLine.ts).
void startApp(() => (windowLaunch().params.window === 'go-live' ? <GoLiveWindow /> : <Studio />));

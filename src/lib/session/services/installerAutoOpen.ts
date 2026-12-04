import { installerStatusQueryOptions, isLiveBoot } from '@/hooks/useInstaller';
import { watch, type SessionContext } from '../context';
import { liveQuery } from '../liveQuery';

/** Set once the Installer has been opened this boot, so a re-login doesn't reopen it. */
const OPENED_KEY = 'installer:auto-opened';

/** On a live USB boot, opens the Installer when the desktop first comes up. */
export default function installerAutoOpen(ctx: SessionContext): () => void {
  return watch(
    liveQuery(ctx.queryClient, installerStatusQueryOptions()),
    (status) => isLiveBoot(status.data),
    (live) => {
      if (!live || sessionStorage.getItem(OPENED_KEY)) return;
      sessionStorage.setItem(OPENED_KEY, '1');
      ctx.actions.open('installer');
    },
  );
}

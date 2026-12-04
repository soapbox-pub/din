import { installerStatusQueryOptions, isLiveBoot } from '@/hooks/useInstaller';
import { watch, type SessionContext } from '../context';
import { liveQuery } from '../liveQuery';

/** Set once Customize has opened by itself on this computer, so it only ever does once. */
const OPENED_KEY = 'customize:auto-opened';

/**
 * Opens Customize the first time the desktop comes up on this computer, so
 * someone new to Din starts by making it theirs. Not on a live USB boot,
 * which opens the Installer instead (./installerAutoOpen.ts), and keeps
 * nothing.
 */
export default function customizeAutoOpen(ctx: SessionContext): () => void {
  return watch(
    liveQuery(ctx.queryClient, installerStatusQueryOptions()),
    // Unknown until the installer answers, where there's one to ask.
    (status) => (status.isLoading ? 'unknown' : isLiveBoot(status.data) ? 'live' : 'installed'),
    (boot) => {
      if (boot !== 'installed' || localStorage.getItem(OPENED_KEY)) return;
      localStorage.setItem(OPENED_KEY, '1');
      ctx.actions.open('customize');
    },
  );
}

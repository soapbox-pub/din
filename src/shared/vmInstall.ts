import type { VmInstall } from '@/lib/vms';

/**
 * What an install that's running in its machine is doing now, as the user
 * should hear it, for the Virtual Machines app's card and `din vms list`.
 */
export function installStepText(install: VmInstall): string {
  if (install.installer !== 'macos') return 'The installer is running';
  switch (install.step) {
    case 'install':
      return 'Apple’s installer is downloading macOS';
    case 'apple':
      return 'Apple’s installer is setting macOS up, restarting on its way';
    case 'finish':
      return 'Making your account';
    default:
      return 'Getting ready';
  }
}

/** How long it's been at its step ("12 minutes"), or '' when that isn't known. */
export function installStepTime(install: VmInstall, now = Date.now()): string {
  if (!install.stepSince) return '';
  const minutes = Math.max(0, Math.floor((now - install.stepSince) / 60_000));
  if (minutes < 1) return 'under a minute';
  if (minutes < 90) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'} ${minutes % 60} min`;
}

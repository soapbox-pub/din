import { useEffect, useState } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { getInstallerBridge } from '@/lib/installer';
import type { InstallerStatus, InstallState } from '@/lib/installer';

/**
 * Live boot status and the disks DinOS could be installed on, for
 * useInstallerStatus and the services that follow it outside React.
 */
export function installerStatusQueryOptions() {
  return queryOptions<InstallerStatus>({
    queryKey: ['installer', 'status'],
    queryFn: () => {
      const bridge = getInstallerBridge();
      if (!bridge) throw new Error('Installer bridge unavailable');
      return bridge.status();
    },
    enabled: getInstallerBridge() !== undefined,
    staleTime: Infinity,
    retry: false,
  });
}

/** Live boot status and the disks DinOS could be installed on. */
export function useInstallerStatus() {
  return useQuery(installerStatusQueryOptions());
}

/** Whether a status says this is a live boot, where the Installer app is offered. */
export function isLiveBoot(status: InstallerStatus | undefined): boolean {
  return status?.available === true && status.live;
}

/** Whether this is a live boot, where the Installer app is offered. */
export function useIsLiveBoot(): boolean {
  return isLiveBoot(useInstallerStatus().data);
}

/** The install in progress, kept current by the main process. */
export function useInstallState(): InstallState | null {
  const [state, setState] = useState<InstallState | null>(null);

  useEffect(() => {
    const bridge = getInstallerBridge();
    if (!bridge) return;
    let cancelled = false;
    void bridge.state().then((initial) => {
      if (!cancelled) setState((current) => current ?? initial);
    });
    const unsubscribe = bridge.onProgress(setState);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);

  return state;
}

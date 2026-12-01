/**
 * The Virtual Machines app's view of din.system.vms: queries over the
 * machines and their snapshots, kept current by main's `vms:changed`, and
 * what the app derives from them (labels, sizes).
 */
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useDin } from '@/sdk/react';
import { fileTypes, pickFiles } from '@/shared/fileHandles';
import type { VmInfo, VmInstallerId, VmsBridge, VmState } from '@/lib/vms';

const KEY = ['vms'] as const;

export function useBridge(): VmsBridge | undefined {
  return useDin().system.vms;
}

/** The machines, replaced whenever main says one changed. */
export function useVms() {
  const bridge = useBridge();
  const queryClient = useQueryClient();
  useEffect(
    () =>
      bridge?.onChanged((vms) => {
        queryClient.setQueryData([...KEY, 'list'], vms);
        // Snapshots change with them (taken, restored, deleted).
        void queryClient.invalidateQueries({ queryKey: [...KEY, 'snapshots'] });
      }),
    [bridge, queryClient],
  );
  return useQuery({
    queryKey: [...KEY, 'list'],
    queryFn: () => bridge!.list(),
    enabled: !!bridge,
    staleTime: Infinity,
  });
}

export function useVmsStatus() {
  const bridge = useBridge();
  return useQuery({
    queryKey: [...KEY, 'status'],
    queryFn: () => bridge!.status(),
    enabled: !!bridge,
    staleTime: Infinity,
    // Until they can run: QEMU may be being installed in Settings.
    refetchInterval: (query) => (query.state.data && !query.state.data.available ? 3000 : false),
  });
}

export function useSnapshots(id: string | null) {
  const bridge = useBridge();
  return useQuery({
    queryKey: [...KEY, 'snapshots', id],
    queryFn: () => bridge!.snapshots(id!),
    enabled: !!bridge && !!id,
    staleTime: Infinity,
  });
}

/**
 * Pick a disc image with Din's file picker; resolves with its path, or null.
 * For installing macOS (`system`), it's a recovery image: Apple's BaseSystem.dmg.
 */
export function usePickDiscImage(): (system?: VmInstallerId | null) => Promise<{ path: string; name: string } | null> {
  const din = useDin();
  return async (system) => {
    const [file] = await pickFiles({
      title: system === 'macos' ? 'Choose a macOS Recovery Image' : 'Choose a Disc Image',
      types: fileTypes(
        system === 'macos'
          ? [{ description: 'Recovery images', extensions: ['.dmg', '.img'] }]
          : [{ description: 'Disc images', extensions: ['.iso', '.img'] }],
      ),
      mode: 'read',
      startIn: 'downloads',
      confirmLabel: 'Choose',
    });
    return file ? { path: din.files.path(file), name: file.name } : null;
  };
}

export const STATE_LABELS: Record<VmState, string> = {
  stopped: 'Off',
  starting: 'Starting…',
  running: 'Running',
  paused: 'Paused',
  stopping: 'Shutting down…',
};

export { OS_LABELS } from '@/lib/vms';

/** Whether QEMU is up for it (its screen can be shown). */
export function isOn(vm: VmInfo): boolean {
  return vm.state !== 'stopped';
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
  const gb = bytes / 1024 ** 3;
  return `${gb < 10 ? gb.toFixed(1).replace(/\.0$/, '') : Math.round(gb)} GB`;
}

export function formatMemory(mib: number): string {
  return mib >= 1024 ? `${(mib / 1024).toFixed(mib % 1024 ? 1 : 0)} GB` : `${mib} MB`;
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getHostnameBridge, type HostnameStatus } from '@/lib/hostname';

/** TanStack Query hooks over the computer name bridge (window.dinos.hostname). */

function requireBridge() {
  const hostname = getHostnameBridge();
  if (!hostname) throw new Error('Computer name bridge unavailable');
  return hostname;
}

/** The computer's name, and whether it can be changed here. */
export function useHostnameStatus() {
  return useQuery<HostnameStatus>({
    queryKey: ['hostname', 'status'],
    queryFn: () => requireBridge().status(),
    enabled: getHostnameBridge() !== undefined,
    retry: false,
  });
}

/** Rename the computer. */
export function useSetComputerName() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => requireBridge().setName(name),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['hostname', 'status'] }),
  });
}

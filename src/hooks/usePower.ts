import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getPowerBridge, setChargeLimit, setChargeLimitPercent, setLidMode } from '@/lib/power';
import type { ChargeLimitStatus, LidMode, LidStatus, PowerProfilesStatus, PowerStatus } from '@/lib/power';

/**
 * The battery status over the OS power bridge (window.dinos.power), for
 * useBatteryStatus and the battery warning services, which follow it
 * outside React.
 *
 * Polls on a short interval so the menu-bar indicator and Settings panel track
 * charge level and charging state as they change.
 */
export function batteryStatusQueryOptions() {
  return queryOptions<PowerStatus>({
    queryKey: ['power', 'status'],
    queryFn: () => {
      const bridge = getPowerBridge();
      if (!bridge) throw new Error('Power bridge unavailable');
      return bridge.status();
    },
    enabled: getPowerBridge() !== undefined,
    refetchInterval: 10_000,
    retry: false,
  });
}

/** TanStack Query hook over batteryStatusQueryOptions. */
export function useBatteryStatus() {
  return useQuery(batteryStatusQueryOptions());
}

/**
 * Available system power profiles and the active one, over the power bridge
 * (window.dinos.power). Polls slowly since profiles rarely change on their own (a
 * laptop unplug can flip it), and refetches after a manual switch.
 */
export function usePowerProfiles() {
  const power = getPowerBridge();
  return useQuery<PowerProfilesStatus>({
    queryKey: ['power', 'profiles'],
    queryFn: () => {
      const bridge = getPowerBridge();
      if (!bridge) throw new Error('Power bridge unavailable');
      return bridge.profiles();
    },
    enabled: power !== undefined,
    refetchInterval: 15_000,
    retry: false,
  });
}

/** The battery's charge limit (UPower), polled slowly: only Settings or `din` changes it. */
export function useChargeLimit() {
  const power = getPowerBridge();
  return useQuery<ChargeLimitStatus>({
    queryKey: ['power', 'chargeLimit'],
    queryFn: () => {
      const bridge = getPowerBridge();
      if (!bridge) throw new Error('Power bridge unavailable');
      return bridge.chargeLimit();
    },
    enabled: power !== undefined,
    refetchInterval: 30_000,
    retry: false,
  });
}

/** Turn the charge limit on or off, priming the cache with the new state. */
export function useSetChargeLimit() {
  const queryClient = useQueryClient();
  return useMutation<ChargeLimitStatus, Error, boolean>({
    mutationFn: setChargeLimit,
    onSuccess: (limit) => {
      queryClient.setQueryData(['power', 'chargeLimit'], limit);
      void queryClient.invalidateQueries({ queryKey: ['power', 'status'] });
    },
  });
}

/** Choose where the charge limit stops charging, priming the cache with the new state. */
export function useSetChargeLimitPercent() {
  const queryClient = useQueryClient();
  return useMutation<ChargeLimitStatus, Error, number>({
    mutationFn: setChargeLimitPercent,
    onSuccess: (limit) => {
      queryClient.setQueryData(['power', 'chargeLimit'], limit);
      void queryClient.invalidateQueries({ queryKey: ['power', 'status'] });
    },
  });
}

/** What closing the lid does, polled slowly: only Settings or `din` changes it. */
export function useLidMode() {
  const power = getPowerBridge();
  return useQuery<LidStatus>({
    queryKey: ['power', 'lid'],
    queryFn: () => {
      const bridge = getPowerBridge();
      if (!bridge) throw new Error('Power bridge unavailable');
      return bridge.lid();
    },
    enabled: power !== undefined,
    refetchInterval: 30_000,
    retry: false,
  });
}

/** Choose what closing the lid does, priming the cache with the new state. */
export function useSetLidMode() {
  const queryClient = useQueryClient();
  return useMutation<LidStatus, Error, LidMode>({
    mutationFn: setLidMode,
    onSuccess: (lid) => {
      queryClient.setQueryData(['power', 'lid'], lid);
    },
  });
}

/** Switch the active power profile, priming the cache with the new state. */
export function useSetPowerProfile() {
  const queryClient = useQueryClient();
  return useMutation<PowerProfilesStatus, Error, string>({
    mutationFn: (name: string) => {
      const bridge = getPowerBridge();
      if (!bridge) throw new Error('Power bridge unavailable');
      return bridge.setProfile(name);
    },
    onSuccess: (status) => {
      queryClient.setQueryData(['power', 'profiles'], status);
    },
  });
}

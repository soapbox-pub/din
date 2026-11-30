import type { WifiSecurity } from '@/lib/wifi';

/**
 * Settings → Wi-Fi's windows, under Settings in the Dock: adding a network
 * by hand (or signing in to a work or school one), and sharing a saved one
 * as a QR code. One window each; opening it again starts it over (`at`).
 */
export const WIFI_ADD_NETWORK_APP_ID = 'wifi-add-network';
export const WIFI_SHARE_APP_ID = 'wifi-share';

/** Add network's launch params: `ssid` fixes the network (joining one that asks for a sign-in). */
export function wifiAddNetworkParams(initial: { ssid?: string; security?: WifiSecurity } = {}): Record<string, unknown> {
  return { ...initial, at: Date.now() };
}

/** Share's launch params, for the saved network with this NetworkManager uuid. */
export function wifiShareParams(uuid: string): Record<string, unknown> {
  return { uuid, at: Date.now() };
}

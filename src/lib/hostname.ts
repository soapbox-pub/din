/**
 * Typed access to the computer name bridge exposed by the Electron preload
 * (`window.dinos.hostname`, see electron/preload.cjs + electron/hostname.mts).
 *
 * The name is the system's. Din can change it on DinOS, and elsewhere where
 * systemd-hostnamed can; in a plain browser the bridge is absent.
 */

export interface HostnameStatus {
  /** The name as written, what nearby devices are shown, e.g. "Din's Laptop". */
  name: string;
  /** The network's name for the computer, made from the name, e.g. "dins-laptop". */
  hostname: string;
  /** Whether Din can rename the computer here. */
  canChange: boolean;
}

export interface HostnameBridge {
  status(): Promise<HostnameStatus>;
  /** Rename the computer (1 to 63 characters, on one line). */
  setName(name: string): Promise<void>;
}

declare global {
  interface Dinos {
    /** Present only inside the Electron shell. */
    hostname?: HostnameBridge;
  }
}

/** The most characters a computer's name may have. */
export const MAX_COMPUTER_NAME = 63;

/** The computer name bridge, or undefined when running outside the Electron shell. */
export function getHostnameBridge(): HostnameBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.hostname;
}

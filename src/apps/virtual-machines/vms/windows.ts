import type { VmInstallerId } from '@/lib/vms';
import { childChannel, openChildWindow } from '@/shared/childWindows';

/**
 * The windows Virtual Machines opens beside its own, by their `window`
 * launch param: a new machine (`system`, Custom Install of one, `other`, the
 * form for any disc image), and a machine's settings (`vm`, its id). Each is
 * a child window of the one that opened it, and tells the main window what
 * came of it.
 */
export type VmWindow = { window: 'new'; system?: VmInstallerId; other?: boolean } | { window: 'settings'; vm: string };

export function openVmWindow(kind: VmWindow): void {
  openChildWindow(kind, kind.window === 'settings' ? { width: 560, height: 680 } : { width: 640, height: 640 });
}

/** What a window tells the main one: a machine made or renamed, to choose. */
export type VmWindowMessage = { type: 'created'; id: string } | { type: 'renamed'; id: string };

const channel = childChannel<VmWindowMessage>('virtual-machines');

export const announce = channel.post;
export const useVmWindowMessages = channel.useMessages;

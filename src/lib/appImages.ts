/**
 * AppImages from files (electron/appimages.mts): double-clicking one that
 * isn't installed shows what it is in a window (InstallAppImageWindow), with
 * Install, which puts it in the launcher, and Open, which runs it where it
 * is from then on. Only an installed one can be pinned: any other is on the
 * desktop just while it runs (`isUnlistedAppId`).
 */

import { cleanNativeAppError, getNativeAppsBridge } from '@/lib/nativeApps';

/** Who signed an AppImage, by the key that came in it, which says nothing of who they are. */
export type AppImageSigner =
  | { state: 'valid'; fingerprint: string; name: string }
  | { state: 'bad' }
  | { state: 'unchecked' };

/** What an AppImage is, and what installing it would do. */
export interface AppImageInfo {
  path: string;
  name: string;
  comment: string | null;
  /** Its icon as a data: URL. */
  icon: string | null;
  version: string | null;
  size: number;
  sha256: string;
  signer: AppImageSigner | null;
  /** What it installs as: `native:<id>` in the app registry. */
  id: string;
  /** What's installed under that id, and how this file stands to it. */
  installed: {
    name: string;
    version: string | null;
    same: boolean;
    change: 'newer' | 'older' | null;
    store: boolean;
    signerChanged: boolean;
    sameSigner: boolean;
  } | null;
  /** A launcher the user made for the app; `required` when installing has to replace it. */
  launcher: { name: string; command: string; required: boolean } | null;
  /** Why it can't be installed, if it can't. */
  problem: string | null;
}

export interface AppImageInstallRequest {
  file: string;
  /** The hash of the file that was inspected. */
  sha256: string;
  replaceLauncher?: boolean;
  allowSignerChange?: boolean;
}

export interface InstalledAppImage {
  appId: string;
  name: string;
  /** The registry id of the launcher it replaced, whose pin it takes. */
  replaced: string | null;
}

/** The window that shows an AppImage, with Install and Open. One window; another file starts it over. */
export const INSTALL_APPIMAGE_APP_ID = 'install-appimage';

/** Its launch params, for this file. */
export function installAppImageParams(path: string): Record<string, unknown> {
  return { path, at: Date.now() };
}

/** Whether a file is an AppImage, by its name. */
export function isAppImage(name: string): boolean {
  return name.toLowerCase().endsWith('.appimage');
}

/**
 * Run a program file (`isProgram`), as opening it does, or show the window
 * for an AppImage the user hasn't said what to do with.
 */
export async function runProgramFile(
  file: string,
  open: (appId: string, params?: Record<string, unknown>) => unknown,
): Promise<void> {
  if ((await getNativeAppsBridge()?.runProgram(file)) === 'ask') open(INSTALL_APPIMAGE_APP_ID, installAppImageParams(file));
}

function bridge() {
  const native = getNativeAppsBridge();
  if (!native) throw new Error('AppImages run only in Din’s desktop app');
  return native;
}

async function cleaned<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    throw new Error(cleanNativeAppError(error), { cause: error });
  }
}

export const inspectAppImage = async (file: string): Promise<AppImageInfo> => cleaned(bridge().inspectAppImage(file));
export const openAppImage = async (file: string): Promise<void> => cleaned(bridge().openAppImage(file));
export const installAppImage = async (request: AppImageInstallRequest): Promise<InstalledAppImage> => cleaned(bridge().installAppImage(request));

/** What installing one amounts to, given what's there: a button's label. */
export function installVerb(info: Pick<AppImageInfo, 'installed'>): 'Install' | 'Update' | 'Downgrade' | 'Replace' {
  if (!info.installed) return 'Install';
  return info.installed.change === 'newer' ? 'Update' : info.installed.change === 'older' ? 'Downgrade' : 'Replace';
}

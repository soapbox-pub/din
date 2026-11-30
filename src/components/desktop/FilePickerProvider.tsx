import { ReactNode, useCallback, useEffect, useMemo, useRef } from 'react';
import {
  FilePickerContext,
  type FilePickerContextValue,
  type FilePickerResult,
} from '@/contexts/FilePickerContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useInstalledApps } from '@/contexts/InstalledAppsContext';
import { focusedWindow } from '@/hooks/useWindows';
import { windowTile } from '@/lib/apps';
import { addPickerRequest, FILE_PICKER_APP_ID, settlePickerRequest } from '@/lib/filePickerWindows';

let lastRequestId = 0;

/**
 * Provides the in-Din {@link useFilePicker} service. Each request opens a
 * file picker window of its own (FILE_PICKER_APP_ID), one the user can move
 * aside, minimize or maximize like any other, under the Dock tile of the app
 * that asked; `pickFiles()` resolves with what was chosen, or `null` when
 * the window is cancelled or closed.
 *
 * This deliberately does NOT go through the host OS file dialog — the whole
 * point of the desktop shell is that file selection happens inside Din, using
 * the same `window.dinos.fs` bridge the Files app uses.
 */
export function FilePickerProvider({ children }: { children: ReactNode }) {
  const actions = useWindowActions();
  const { getApp } = useInstalledApps();
  const live = useRef({ actions, getApp });
  useEffect(() => {
    live.current = { actions, getApp };
  });

  const pickFiles = useCallback<FilePickerContextValue['pickFiles']>(
    (options = {}) =>
      new Promise<FilePickerResult | null>((resolve) => {
        if (options.signal?.aborted) return resolve(null);
        const { actions, getApp } = live.current;
        const windows = actions.getSession().windows.filter((w) => !w.closing);
        // The asker's window: the one it names, else the focused one (a
        // page's upload button or a native app's Open was just clicked in it).
        const parent =
          (options.owner
            ? windows
                .filter((w) => w.appId === options.owner && !w.minimized)
                .reduce<(typeof windows)[number] | null>((top, w) => (!top || w.z > top.z ? w : top), null)
            : null) ?? focusedWindow(windows);
        const owner = options.owner
          ? (getApp(options.owner)?.dockAs ?? options.owner)
          : parent
            ? windowTile(parent, getApp)
            : null;

        const request = String(++lastRequestId);
        addPickerRequest(request, {
          options,
          settle: (result) => {
            resolve(result);
            // Back to the window that asked.
            if (parent && windowId) actions.focus(parent.id);
          },
        });
        // A child window of the one that asked, as a sheet would be: over
        // it, above it, closed with it.
        const windowId = actions.open(
          FILE_PICKER_APP_ID,
          { request, ...(owner ? { dockAs: owner } : {}) },
          parent && !parent.minimized ? { parent: parent.id } : undefined,
        );
        if (!windowId) return settlePickerRequest(request, null);

        options.signal?.addEventListener(
          'abort',
          () => {
            settlePickerRequest(request, null);
            live.current.actions.close(windowId);
          },
          { once: true },
        );
      }),
    [],
  );

  const pickFile = useCallback<FilePickerContextValue['pickFile']>(
    async (options = {}) => (await pickFiles({ ...options, multiple: false }))?.paths[0] ?? null,
    [pickFiles],
  );

  const value = useMemo<FilePickerContextValue>(() => ({ pickFile, pickFiles }), [pickFile, pickFiles]);

  return <FilePickerContext.Provider value={value}>{children}</FilePickerContext.Provider>;
}

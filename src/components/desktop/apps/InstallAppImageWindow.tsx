import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useAppContext } from '@/hooks/useAppContext';
import { replacePin, usePinnedApps, withAppPinned } from '@/hooks/usePinnedApps';
import { NATIVE_APP_ICON } from '@/lib/appIcons';
import { inspectAppImage, installAppImage, installVerb, openAppImage, type AppImageInfo, type InstalledAppImage } from '@/lib/appImages';
import type { AppComponentProps } from '@/lib/apps';
import { formatBytes } from '@/lib/fs';
import { AppIcon } from '@/shared/AppIcon';
import { PanelButton, PanelError, PanelGroup, PanelHero, PanelRow, PanelWindow } from '@/shared/panelWindow';

/**
 * An AppImage that isn't installed (src/lib/appImages.ts): what it is and
 * who signed it, read without running it, with Install, which gives it a
 * place in the launcher, and Open, which runs it from where it is, now and
 * whenever it's opened again. Launch params: its `path`, and `at` to start
 * over.
 */
export function InstallAppImageWindow({ windowId, params }: AppComponentProps) {
  const path = typeof params?.path === 'string' ? params.path : '';
  useOwnWindowHeader();
  return <AppImage key={`${path}:${String(params?.at)}`} path={path} at={String(params?.at)} windowId={windowId} />;
}

function AppImage({ path, at, windowId }: { path: string; at: string; windowId: string }) {
  const { close, open: openApp, replaceApp } = useWindowActions();
  const { config } = useAppContext();
  const [pinned, setPinned] = usePinnedApps();
  const [replaceLauncher, setReplaceLauncher] = useState(false);
  const inspected = useQuery({
    queryKey: ['appimage', path, at],
    queryFn: () => inspectAppImage(path),
    enabled: path !== '',
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const info = inspected.data;
  const install = useMutation({
    mutationFn: (i: AppImageInfo) =>
      installAppImage({ file: i.path, sha256: i.sha256, replaceLauncher, allowSignerChange: i.installed?.signerChanged }),
    onSuccess: ({ replaced, appId }) => {
      if (!replaced) return;
      setPinned((pins) => replacePin(pins, replaced, appId));
      replaceApp(replaced, appId);
    },
  });
  const open = useMutation({
    mutationFn: () => openAppImage(path),
    onSuccess: () => close(windowId),
  });

  const verb = info ? installVerb(info) : 'Install';
  useWindowTitle(info ? `${verb} ${info.name}` : 'Install an App');
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  const already: InstalledAppImage | null = info?.installed?.same ? { appId: `native:${info.id}`, name: info.installed.name, replaced: null } : null;
  const done = install.data ?? already;
  const busy = install.isPending || open.isPending;
  const error = install.error ?? open.error ?? inspected.error;
  const suspicious = info?.installed?.signerChanged || info?.signer?.state === 'bad';

  let footer = null;
  if (done) {
    footer = (
      <>
        {!pinned.includes(done.appId) && (
          <PanelButton onClick={() => setPinned((pins) => withAppPinned(pins, done.appId, true))}>
            {config.desktopLayout === 'taskbar' ? 'Pin to taskbar' : 'Keep in Dock'}
          </PanelButton>
        )}
        <PanelButton
          variant="primary"
          onClick={() => {
            openApp(done.appId);
            close(windowId);
          }}
        >
          Open
        </PanelButton>
      </>
    );
  } else if (info) {
    footer = (
      <>
        <PanelButton disabled={busy} title="Run it from where it is, without installing it" onClick={() => open.mutate()}>
          Open
        </PanelButton>
        <PanelButton
          variant={suspicious ? 'destructive' : 'primary'}
          disabled={busy || info.problem !== null || (info.launcher?.required === true && !replaceLauncher)}
          onClick={() => install.mutate(info)}
        >
          {install.isPending && <Loader2 className="size-4.5 motion-safe:animate-spin" strokeWidth={1.75} aria-hidden />}
          {suspicious ? `${verb} Anyway` : verb}
        </PanelButton>
      </>
    );
  }

  return (
    <PanelWindow
      title={done ? done.name : `${verb} an App`}
      icon="/icons/apps/app-store.png"
      region={WindowDragRegion}
      controls={<WindowControls />}
      footer={footer}
    >
      {info ? (
        <>
          <PanelHero
            icon={<AppIcon icon={info.icon ?? NATIVE_APP_ICON} className="size-20 text-foreground drop-shadow-md" />}
            title={info.name}
            subtitle={done ? 'Installed. It’s in the Apps menu.' : (info.comment ?? 'Linux app')}
          />
          {error && <PanelError>{error.message}</PanelError>}
          {!done && <Warnings info={info} />}
          {!done && info.launcher && !info.problem && (
            <PanelGroup note="Anything you added to its command isn’t carried over. Uninstalling the app brings your launcher back.">
              <PanelRow
                htmlFor="replace-launcher"
                label={`Replace your own ${info.launcher.name} launcher`}
                detail={`${info.launcher.required ? 'It’s where this one goes, so it has to be replaced. ' : ''}It runs ${info.launcher.command}`}
              >
                <Switch id="replace-launcher" checked={replaceLauncher} onCheckedChange={setReplaceLauncher} disabled={busy} />
              </PanelRow>
            </PanelGroup>
          )}
          <PanelGroup label="About it">
            <PanelRow label={versionLabel(info)} detail={formatBytes(info.size)} />
            <SignerRow info={info} />
            <PanelRow label="Permissions" detail="Everything you can reach" />
            {!done && <PanelRow label="File" detail={path} />}
          </PanelGroup>
        </>
      ) : error || !path ? (
        <PanelError>{error?.message ?? 'No AppImage was chosen.'}</PanelError>
      ) : (
        <div className="flex flex-col items-center gap-3 pt-4" aria-busy aria-label={`Reading ${fileName}`}>
          <Skeleton className="size-20 rounded-[22%]" />
          <Skeleton className="h-8 w-40" />
          <Skeleton className="h-4 w-56" />
          <Skeleton className="mt-2 h-40 w-full rounded-xl" />
        </div>
      )}
    </PanelWindow>
  );
}

function versionLabel({ version, installed }: AppImageInfo): string {
  if (installed && !installed.same && installed.version && version && installed.version !== version) {
    return `Version ${version}, in place of ${installed.version}`;
  }
  return version ? `Version ${version}` : 'No version given';
}

/** What should be looked at before installing it. */
function Warnings({ info }: { info: AppImageInfo }) {
  // On the error's red, in the text's own color: these have to be read.
  if (info.problem) return <PanelError><span className="text-foreground">{info.problem}</span></PanelError>;
  if (info.installed?.signerChanged) {
    return (
      <PanelError>
        <span className="text-foreground">
          {`The ${info.installed.name} you have is signed, and this one isn’t signed with the same key. It may not be from the same people. Install it only if you’re sure where it came from.`}
        </span>
      </PanelError>
    );
  }
  if (info.signer?.state === 'bad') {
    return (
      <PanelError>
        <span className="text-foreground">Its signature isn’t good: the file was changed after it was signed, or wasn’t signed properly.</span>
      </PanelError>
    );
  }
  return null;
}

/** Who signed it, and how far that goes. */
function SignerRow({ info: { signer, installed } }: { info: AppImageInfo }) {
  if (signer?.state === 'valid') {
    const key = signer.fingerprint.slice(-16).replace(/(.{4})(?=.)/g, '$1 ');
    return (
      <PanelRow
        label={installed?.sameSigner ? 'Signed with the same key as the one installed' : `Signed as ${signer.name || 'no one in particular'}`}
        detail={installed?.sameSigner
          ? `${signer.name} · ${key}`
          : `The key (${key}) came with the file, so the name is only what it says. Din checks that updates are signed with it too.`}
      />
    );
  }
  if (signer?.state === 'bad') return <PanelRow label="Signature not good" detail="Din can’t tell who made it." />;
  if (signer?.state === 'unchecked') return <PanelRow label="Signature not checked" detail="Checking it takes gpg, which isn’t on this computer." />;
  return (
    <PanelRow
      label="Unsigned"
      detail={installed && !installed.same
        ? `Din can’t tell whether it’s from the same people as the ${installed.name} you have.`
        : 'Din can’t tell who made it. Most AppImages are unsigned.'}
    />
  );
}

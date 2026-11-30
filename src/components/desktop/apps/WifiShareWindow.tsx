import { useEffect, useState, type KeyboardEvent } from 'react';
import { Check, Copy } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { QRCodeCanvas } from '@/components/ui/qrcode';
import { Skeleton } from '@/components/ui/skeleton';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useWifiDetails } from '@/hooks/useWifi';
import type { AppComponentProps } from '@/lib/apps';
import { cleanWifiError, getWifiBridge, wifiQrPayload, type WifiDetails } from '@/lib/wifi';
import { PanelButton, PanelError, PanelGroup, PanelRow, PanelWindow } from '@/shared/panelWindow';

/**
 * A saved network's Share, in a window of its own (src/lib/wifiWindows.ts):
 * a QR code a phone's camera joins the network from, and the password in
 * words, to keep beside whatever's being set up. Its `uuid` launch param is
 * the network's, `at` starts it over.
 */
export function WifiShareWindow({ windowId, params }: AppComponentProps) {
  const uuid = typeof params?.uuid === 'string' ? params.uuid : '';
  const details = useWifiDetails(uuid);
  const { close } = useWindowActions();
  const ssid = details.data?.ssid;
  useWindowTitle(ssid ? `Share “${ssid}”` : 'Share Network');
  useOwnWindowHeader();

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    close(windowId);
  };

  return (
    <PanelWindow
      title={ssid ? `Share “${ssid}”` : 'Share Network'}
      icon="/icons/apps/settings.png"
      region={WindowDragRegion}
      controls={<WindowControls />}
      description="Scan this QR code with a phone's camera to join the network."
      onKeyDown={onKeyDown}
      footer={
        <PanelButton variant="primary" onClick={() => close(windowId)}>
          Done
        </PanelButton>
      }
    >
      {details.isError ? (
        <PanelError>{cleanWifiError(details.error)}</PanelError>
      ) : details.data ? (
        <Share key={`${String(params?.at)}:${details.data.uuid}`} details={details.data} />
      ) : (
        <Skeleton className="mx-auto size-56 rounded-xl" />
      )}
    </PanelWindow>
  );
}

function Share({ details }: { details: WifiDetails }) {
  const [state, setState] = useState<{ password: string | null; error: string | null } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const bridge = getWifiBridge();
    if (!bridge) return;
    bridge
      .secret(details.uuid)
      .then((password) => !cancelled && setState({ password, error: null }))
      .catch((e: unknown) => !cancelled && setState({ password: null, error: cleanWifiError(e) }));
    return () => {
      cancelled = true;
    };
  }, [details.uuid]);

  const payload = state ? wifiQrPayload(details, state.password) : null;
  const open = details.security === 'open' || details.security === 'owe';

  if (state === null) return <Skeleton className="mx-auto size-56 rounded-xl" />;
  if (state.error || !payload) return <PanelError>{state.error ?? "This network's password isn't saved, so it can't be shared."}</PanelError>;
  return (
    <>
      <div className="mx-auto rounded-xl bg-white p-3">
        <QRCodeCanvas value={payload} size={224} />
      </div>
      {!open && state.password && (
        <PanelGroup label="Password">
          <PanelRow label="Wi-Fi password" detail={<span className="font-mono text-sm text-foreground select-text">{state.password}</span>}>
            <PanelButton
              size="sm"
              aria-label="Copy password"
              onClick={() => {
                if (!state.password) return;
                void navigator.clipboard.writeText(state.password).then(() => setCopied(true));
              }}
            >
              {copied ? <Check className="size-4.5" strokeWidth={1.75} aria-hidden /> : <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />}
              {copied ? 'Copied' : 'Copy'}
            </PanelButton>
          </PanelRow>
        </PanelGroup>
      )}
    </>
  );
}

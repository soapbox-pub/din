import { useId, useState, type KeyboardEvent } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import { EapFields, IpFields, PasswordField, ProxyFields, SelectField, SwitchField, TextField } from '@/components/desktop/apps/WifiForms';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import { useWifiMutations } from '@/hooks/useWifi';
import { useToast } from '@/hooks/useToast';
import type { AppComponentProps } from '@/lib/apps';
import { cn } from '@/lib/utils';
import { cleanWifiError, SECURITY_LABELS } from '@/lib/wifi';
import type { WifiMacMode, WifiMetered, WifiSecurity } from '@/lib/wifi';
import {
  DEFAULT_IP,
  eapDraftFrom,
  eapFromDraft,
  ipDraftFrom,
  ipFromDraft,
  MAC_OPTIONS,
  METERED_OPTIONS,
  NO_PROXY,
  passwordError,
  proxyDraftFrom,
  proxyFromDraft,
} from '@/lib/wifiForm';
import type { EapDraft, IpDraft, ProxyDraft } from '@/lib/wifiForm';
import { PanelButton, PanelError, PanelWindow } from '@/shared/panelWindow';
import { settingsCard } from '@/shared/settingsChromeStyles';

const SECURITY_OPTIONS = (Object.keys(SECURITY_LABELS) as WifiSecurity[]).map((value) => ({
  value,
  label: SECURITY_LABELS[value],
}));

function isSecurity(value: unknown): value is WifiSecurity {
  return typeof value === 'string' && value in SECURITY_LABELS;
}

/**
 * Settings → Wi-Fi → Add network, in a window of its own
 * (src/lib/wifiWindows.ts): a network typed in by hand (a hidden one, say,
 * or one with settings of its own before the first join), and the full
 * sign-in form a work or school (802.1X) network needs, which joining one
 * from the list or the menu bar opens with its `ssid`. Saves it, tries to
 * join, and closes. Its `at` launch param starts it over.
 */
export function WifiAddNetworkWindow({ windowId, params }: AppComponentProps) {
  const ssid = typeof params?.ssid === 'string' ? params.ssid : undefined;
  useWindowTitle(ssid !== undefined ? `Join ${ssid}` : 'Add Network');
  useOwnWindowHeader();
  return (
    <AddNetwork
      key={String(params?.at)}
      windowId={windowId}
      initial={{ ssid, security: isSecurity(params?.security) ? params.security : undefined }}
    />
  );
}

function AddNetwork({ windowId, initial }: { windowId: string; initial: { ssid?: string; security?: WifiSecurity } }) {
  const { close } = useWindowActions();
  const { add } = useWifiMutations();
  const { toast } = useToast();
  const formId = useId();
  const fixedSsid = initial.ssid !== undefined;
  const [ssid, setSsid] = useState(initial.ssid ?? '');
  const [security, setSecurity] = useState<WifiSecurity>(initial.security ?? 'wpa-psk');
  const [password, setPassword] = useState('');
  const [eap, setEap] = useState<EapDraft>(() => eapDraftFrom(null));
  const [advanced, setAdvanced] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [metered, setMetered] = useState<WifiMetered>('auto');
  const [mac, setMac] = useState<Exclude<WifiMacMode, 'default'>>('device');
  const [ip, setIp] = useState<IpDraft>(() => ipDraftFrom(DEFAULT_IP));
  const [proxy, setProxy] = useState<ProxyDraft>(() => proxyDraftFrom(NO_PROXY));
  const [error, setError] = useState<string | null>(null);

  const ssidValid = ssid.length > 0 && new TextEncoder().encode(ssid).length <= 32;
  const needsPassword = security === 'wpa-psk' || security === 'sae' || security === 'wep';
  const pwError = needsPassword ? passwordError(security, password) : null;
  const eapResult = security === 'wpa-eap' ? eapFromDraft(eap, true) : null;
  const ipResult = ipFromDraft(ip);
  const proxyResult = proxyFromDraft(proxy);
  const valid =
    ssidValid && !pwError && (security !== 'wpa-eap' || eapResult !== null) && ipResult !== null && proxyResult !== null;

  const submit = () => {
    if (!valid || add.isPending || !ipResult || !proxyResult) return;
    setError(null);
    add.mutate(
      {
        ssid,
        security,
        hidden,
        metered,
        mac,
        ip: ipResult,
        proxy: proxyResult,
        ...(needsPassword ? { password } : {}),
        ...(eapResult ? { eap: eapResult.eap, password: eapResult.password, keyPassword: eapResult.keyPassword } : {}),
      },
      {
        onSuccess: (result) => {
          if (result.connected) {
            toast({ title: `Connected to ${ssid}` });
          } else {
            toast({
              title: `Saved ${ssid}`,
              description: result.error
                ? `Couldn't connect: ${result.error}`
                : 'It isn’t in range now; this computer joins it when it is.',
            });
          }
          close(windowId);
        },
        onError: (e) => setError(cleanWifiError(e)),
      },
    );
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || add.isPending || e.defaultPrevented) return;
    e.preventDefault();
    close(windowId);
  };

  return (
    <PanelWindow
      title={fixedSsid ? `Join ${initial.ssid}` : 'Add Network'}
      icon="/icons/apps/settings.png"
      region={WindowDragRegion}
      controls={<WindowControls />}
      description={
        fixedSsid
          ? 'This network asks you to sign in with an account.'
          : 'Join a hidden network, or one that needs settings of its own.'
      }
      onKeyDown={onKeyDown}
      footer={
        <>
          <PanelButton disabled={add.isPending} onClick={() => close(windowId)}>
            Cancel
          </PanelButton>
          <PanelButton type="submit" form={formId} variant="primary" disabled={!valid || add.isPending}>
            {add.isPending && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {fixedSsid ? 'Connect' : 'Save'}
          </PanelButton>
        </>
      }
    >
      <form
        id={formId}
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className={cn(settingsCard, 'flex flex-col gap-3 px-4 py-3')}>
          {!fixedSsid && (
            <TextField label="Network name" value={ssid} autoFocus placeholder="Enter the SSID" onChange={setSsid} error={ssid && !ssidValid ? 'At most 32 bytes' : null} />
          )}
          {!fixedSsid && <SelectField label="Security" value={security} options={SECURITY_OPTIONS} onChange={setSecurity} />}
          {needsPassword && (
            <PasswordField label="Password" value={password} autoFocus={fixedSsid} onChange={setPassword} error={password ? pwError : null} />
          )}
          {security === 'wpa-eap' && <EapFields draft={eap} onChange={setEap} />}
        </div>

        <button
          type="button"
          className="flex items-center gap-1 self-start rounded px-1 text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          aria-expanded={advanced}
          onClick={() => setAdvanced((a) => !a)}
        >
          <ChevronDown className={cn('size-4.5 transition-transform motion-reduce:transition-none', advanced && 'rotate-180')} aria-hidden />
          Advanced options
        </button>
        {advanced && (
          <div className={cn(settingsCard, 'flex flex-col gap-3 px-4 py-3')}>
            {!fixedSsid && (
              <SwitchField label="Hidden network" description="Look for this network even when it doesn't broadcast its name." checked={hidden} onChange={setHidden} />
            )}
            <SelectField label="Metered" value={metered} options={METERED_OPTIONS} onChange={setMetered} />
            <ProxyFields draft={proxy} onChange={setProxy} />
            <IpFields draft={ip} onChange={setIp} />
            <SelectField label="Privacy" value={mac} options={MAC_OPTIONS} onChange={setMac} />
          </div>
        )}

        {error && <PanelError>{error}</PanelError>}
      </form>
    </PanelWindow>
  );
}

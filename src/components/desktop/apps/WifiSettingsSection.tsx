import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, EthernetPort, Globe, Loader2, Lock, Plus, RotateCw, Settings2, Trash2, Wifi, WifiOff } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { TorControls } from '@/components/desktop/TorControls';
import { VpnControls } from '@/components/desktop/VpnControls';
import { WifiSignalIcon } from '@/components/desktop/WifiIndicator';
import { DeviceRowButton } from '@/components/desktop/apps/DetailsPage';
import { WifiNetworkDetails } from '@/components/desktop/apps/WifiNetworkDetails';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useOpenChildWindow } from '@/hooks/useOpenChildWindow';
import { useConnectivityCheck, useOpenSignInPage, useSavedNetworks, useWifiMutations, useWifiNetworks, useWifiStatus } from '@/hooks/useWifi';
import { cn } from '@/lib/utils';
import { WIFI_ADD_NETWORK_APP_ID, wifiAddNetworkParams } from '@/lib/wifiWindows';
import {
  cleanWifiError,
  getWifiBridge,
  isEnterprise,
  isEthernetConnected,
  isSecured,
  portalSignInUrl,
  savedFor,
  scannedSecurity,
  SECURITY_LABELS,
} from '@/lib/wifi';
import type { SavedWifiNetwork, WifiNetwork, WifiSecurity } from '@/lib/wifi';
import { SettingsFallback as Fallback, SettingsSection, SettingsSubHeading as SubHeading } from '@/shared/settingsSection';
import { settingsAlert, settingsCard, settingsGroup, settingsRowButton } from '@/shared/settingsChromeStyles';
import { SettingsToken } from '@/shared/settingsChrome';

type View = { kind: 'list' } | { kind: 'saved' } | { kind: 'details'; uuid: string; from: 'list' | 'saved' };

/**
 * Settings → Wi-Fi, through NetworkManager (`window.dinos.wifi`; see
 * electron/network.mts). The list of networks nearby to join, Add network for
 * hidden ones and enterprise sign-in (a window of its own,
 * WifiAddNetworkWindow), Saved networks, and each saved network's own page
 * (WifiNetworkDetails) to change how it connects. `join` (from the menu bar)
 * opens the sign-in window for an enterprise network.
 */
export function WifiSettingsSection({ join }: { join?: { ssid: string; nonce: unknown } }) {
  const [view, setView] = useState<View>({ kind: 'list' });
  const openChild = useOpenChildWindow();
  const addNetwork = (initial: { ssid?: string; security?: WifiSecurity }) => openChild(WIFI_ADD_NETWORK_APP_ID, wifiAddNetworkParams(initial));
  const status = useWifiStatus();
  const radioEnabled = status.data?.radioEnabled ?? false;
  const hasAdapter = status.data?.device != null;
  const networks = useWifiNetworks(radioEnabled && hasAdapter, { scan: true });
  const saved = useSavedNetworks();

  const lastJoin = useRef<unknown>(undefined);
  useEffect(() => {
    if (join && join.nonce !== lastJoin.current) {
      lastJoin.current = join.nonce;
      setView({ kind: 'list' });
      openChild(WIFI_ADD_NETWORK_APP_ID, wifiAddNetworkParams({ ssid: join.ssid, security: 'wpa-eap' }));
    }
  }, [join, openChild]);

  if (!getWifiBridge()) {
    return (
      <Shell title="Wi-Fi">
        <Fallback>
          Wi-Fi settings need the Din desktop shell to talk to NetworkManager; they aren't available in a
          plain browser.
        </Fallback>
      </Shell>
    );
  }

  if (view.kind === 'details') {
    const network = saved.data?.find((n) => n.uuid === view.uuid);
    return (
      <WifiNetworkDetails
        key={view.uuid}
        uuid={view.uuid}
        scanned={network ? networks.data?.find((n) => n.ssid === network.ssid) : undefined}
        onBack={() => setView({ kind: view.from })}
      />
    );
  }

  if (view.kind === 'saved') {
    return (
      <SavedNetworksView
        saved={saved.data}
        loading={saved.isLoading}
        inRange={new Set(networks.data?.map((n) => n.ssid))}
        onBack={() => setView({ kind: 'list' })}
        onOpen={(uuid) => setView({ kind: 'details', uuid, from: 'saved' })}
      />
    );
  }

  return (
    <NetworkListView
      saved={saved.data}
      onDetails={(uuid) => setView({ kind: 'details', uuid, from: 'list' })}
      onSaved={() => setView({ kind: 'saved' })}
      onAdd={addNetwork}
    />
  );
}

function NetworkListView({
  saved,
  onDetails,
  onSaved,
  onAdd,
}: {
  saved: SavedWifiNetwork[] | undefined;
  onDetails: (uuid: string) => void;
  onSaved: () => void;
  onAdd: (initial: { ssid?: string; security?: WifiSecurity }) => void;
}) {
  const status = useWifiStatus();
  const radioEnabled = status.data?.radioEnabled ?? false;
  const hasAdapter = status.data?.device != null;
  const ethernet = isEthernetConnected(status.data);
  const networks = useWifiNetworks(radioEnabled && hasAdapter, { scan: true });
  const { connect, disconnect, forget, setRadio, rescan } = useWifiMutations();
  const canReset = status.data?.canReset ?? false;
  const signInUrl = portalSignInUrl(status.data);
  const openSignInPage = useOpenSignInPage();
  useConnectivityCheck(status.data?.available === true);
  const resetting = canReset && setRadio.isPending && setRadio.variables === true;

  // SSID whose inline password form is open, if any.
  const [joining, setJoining] = useState<string | null>(null);
  // Last failed operation, keyed to the SSID it concerned.
  const [opError, setOpError] = useState<{ ssid: string; message: string } | null>(null);

  const joinNetwork = (network: WifiNetwork, password?: string) => {
    setOpError(null);
    connect.mutate(
      { ssid: network.ssid, password },
      {
        onSuccess: () => setJoining(null),
        onError: (error) => setOpError({ ssid: network.ssid, message: cleanWifiError(error) }),
      },
    );
  };

  const forgetNetwork = (network: WifiNetwork, uuid: string) => {
    setOpError(null);
    forget.mutate(uuid, {
      onError: (error) => setOpError({ ssid: network.ssid, message: cleanWifiError(error) }),
    });
  };

  const select = (network: WifiNetwork) => {
    const known = savedFor(saved, network.ssid);
    setOpError(null);
    if (known && network.inUse) onDetails(known.uuid);
    else if (known) joinNetwork(network);
    else if (isEnterprise(network)) onAdd({ ssid: network.ssid, security: 'wpa-eap' });
    else if (isSecured(network)) setJoining(network.ssid);
    else joinNetwork(network);
  };

  const available = status.data?.available ?? false;
  const scanned = radioEnabled && hasAdapter ? (networks.data ?? []) : [];
  const connected = scanned.filter((n) => n.inUse);
  const others = scanned.filter((n) => !n.inUse);

  const networkRow = (network: WifiNetwork) => (
    <NetworkRow
      key={network.ssid}
      network={network}
      saved={savedFor(saved, network.ssid)}
      isJoining={joining === network.ssid}
      connectPending={connect.isPending && connect.variables?.ssid === network.ssid}
      disconnectPending={disconnect.isPending}
      error={opError?.ssid === network.ssid ? opError.message : null}
      onSelect={() => select(network)}
      onDetails={onDetails}
      onForget={(uuid) => forgetNetwork(network, uuid)}
      onCancelJoin={() => setJoining(null)}
      onConnect={(password) => joinNetwork(network, password)}
      onDisconnect={() => {
        setOpError(null);
        disconnect.mutate(undefined, {
          onError: (error) => setOpError({ ssid: network.ssid, message: cleanWifiError(error) }),
        });
      }}
    />
  );

  const power = (on: boolean) => {
    rescan.reset();
    setRadio.mutate(on);
  };

  return (
    <Shell
      title="Wi-Fi"
      actions={
        radioEnabled &&
        hasAdapter && (
          <Button
            variant="ghost"
            size="icon"
            aria-label="Rescan for networks"
            title="Rescan for networks"
            disabled={!radioEnabled || !hasAdapter || rescan.isPending || setRadio.isPending}
            onClick={() => rescan.mutate()}
          >
            <RotateCw strokeWidth={1.75} className={cn('size-4.5', (rescan.isPending || networks.isFetching) && 'animate-spin')} />
          </Button>
        )
      }
    >
      {setRadio.isError && (
        <p role="alert" className={cn(settingsAlert, 'px-4 py-2.5 text-xs text-destructive')}>
          {setRadio.variables && canReset
            ? `Couldn't reset the Wi-Fi adapter: ${cleanWifiError(setRadio.error)}`
            : cleanWifiError(setRadio.error)}
        </p>
      )}
      {rescan.isError && (
        <p role="alert" className={cn(settingsAlert, 'px-4 py-2.5 text-xs text-destructive')}>
          Couldn't refresh: {cleanWifiError(rescan.error)}. The networks below may be out of date.
        </p>
      )}
      {available && radioEnabled && hasAdapter && (
        <div className={cn(settingsCard, 'flex items-center gap-3 px-4 py-3')}>
          <SettingsToken icon={Wifi} active />
          <Label htmlFor="wifi-power" className="min-w-0 flex-1 cursor-pointer text-sm">
            Wi-Fi
          </Label>
          <Switch id="wifi-power" checked disabled={setRadio.isPending} onCheckedChange={power} />
        </div>
      )}
      {signInUrl !== null && (
        <div role="status" className={cn(settingsCard, 'flex items-center gap-3 px-4 py-3')}>
          <SettingsToken icon={Globe} active />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">
              Sign in to {status.data?.portalNetwork ?? 'this network'}
            </p>
            <p className="text-xs text-muted-foreground">
              This network needs you to sign in before it reaches the internet.
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={() => openSignInPage(signInUrl)}>
            Sign In
          </Button>
        </div>
      )}
      {(ethernet || connected.length > 0) && (
        <div className="flex flex-col gap-2">
          <SubHeading>Connected</SubHeading>
          <ul className={settingsGroup} aria-label="Connected">
            {ethernet && (
              <li className="flex items-center gap-3 px-4 py-2.5">
                <SettingsToken icon={EthernetPort} active />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground">Ethernet</p>
                  {status.data?.ethernet?.iface && (
                    <p className="truncate text-xs text-muted-foreground">
                      {status.data.ethernet.iface}
                      {status.data.ethernet.connection ? ` · ${status.data.ethernet.connection}` : ''}
                    </p>
                  )}
                </div>
              </li>
            )}
            {connected.map(networkRow)}
          </ul>
        </div>
      )}
      {status.isLoading ? (
        <NetworkListSkeleton />
      ) : status.isError ? (
        <Fallback>Could not read Wi-Fi state: {cleanWifiError(status.error)}</Fallback>
      ) : !available ? (
        <Fallback>NetworkManager is not available on this system, so Wi-Fi cannot be managed here.</Fallback>
      ) : resetting ? (
        <Fallback icon={Loader2} spin>
          Resetting the Wi-Fi adapter…
        </Fallback>
      ) : !hasAdapter ? (
        <Fallback
          icon={WifiOff}
          action={
            canReset && (
              <Button variant="outline" disabled={setRadio.isPending} onClick={() => power(true)}>
                Reset Wi-Fi Adapter
              </Button>
            )
          }
        >
          No Wi-Fi adapter was found on this system.
          {canReset && ' If this computer has one, resetting it may bring it back.'}
        </Fallback>
      ) : !radioEnabled ? (
        <Fallback
          icon={WifiOff}
          action={
            <Button disabled={setRadio.isPending} onClick={() => power(true)}>
              {setRadio.isPending && <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />}
              Turn Wi-Fi On
            </Button>
          }
        >
          Wi-Fi is off.
        </Fallback>
      ) : networks.isLoading ? (
        <NetworkListSkeleton />
      ) : networks.isError ? (
        <Fallback>Scan failed: {cleanWifiError(networks.error)}</Fallback>
      ) : scanned.length === 0 ? (
        <Fallback icon={Wifi}>No networks found nearby.</Fallback>
      ) : (
        <div className="flex flex-col gap-2">
          <SubHeading>Available networks</SubHeading>
          {others.length === 0 ? (
            <div className="px-4 py-6 text-center text-sm text-muted-foreground">
              No other networks found nearby.
            </div>
          ) : (
            <ul className={settingsGroup} aria-label="Available networks">
              {others.map(networkRow)}
            </ul>
          )}
        </div>
      )}

      {available && (
        <div className={settingsGroup}>
          <LinkRow icon={Plus} label="Add network" onClick={() => onAdd({})} />
          <LinkRow
            icon={Settings2}
            label="Saved networks"
            detail={saved ? `${saved.length} ${saved.length === 1 ? 'network' : 'networks'}` : undefined}
            onClick={onSaved}
          />
        </div>
      )}
      <VpnControls />
      <TorControls />
    </Shell>
  );
}

function LinkRow({
  icon: Icon,
  label,
  detail,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  detail?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={settingsRowButton}
    >
      <SettingsToken icon={Icon} />
      <span className="min-w-0 flex-1 text-sm text-foreground">{label}</span>
      {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

function NetworkRow({
  network,
  saved,
  isJoining,
  connectPending,
  disconnectPending,
  error,
  onSelect,
  onDetails,
  onForget,
  onCancelJoin,
  onConnect,
  onDisconnect,
}: {
  network: WifiNetwork;
  saved: SavedWifiNetwork | undefined;
  isJoining: boolean;
  connectPending: boolean;
  disconnectPending: boolean;
  error: string | null;
  onSelect: () => void;
  onDetails: (uuid: string) => void;
  onForget: (uuid: string) => void;
  onCancelJoin: () => void;
  onConnect: (password: string) => void;
  onDisconnect: () => void;
}) {
  const secured = isSecured(network);
  const securityText = secured || network.security ? network.security : 'Open';
  // Connect may open the password form; the closing menu mustn't take its focus.
  const keepFocus = useRef(false);

  return (
    <li>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <DeviceRowButton
            icon={<WifiSignalIcon signal={network.signal} />}
            name={network.ssid}
            connected={network.inUse}
            pending={connectPending || (network.inUse && disconnectPending)}
            disabled={connectPending || (network.inUse && !saved)}
            chevron={network.inUse && saved !== undefined}
            onClick={network.inUse && saved ? () => onDetails(saved.uuid) : onSelect}
            detail={
              connectPending ? (
                'Connecting…'
              ) : network.inUse && disconnectPending ? (
                'Disconnecting…'
              ) : (
                <>
                  {secured && <Lock className="size-3 shrink-0" aria-label="Secured" />}
                  <span>{securityText}</span>
                  {saved && !network.inUse && <span aria-hidden>·</span>}
                  {saved && !network.inUse && <span>Saved</span>}
                </>
              )
            }
            trailing={
              saved &&
              !network.inUse && (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Settings for ${network.ssid}`}
                  title="Network details"
                  onClick={() => onDetails(saved.uuid)}
                >
                  <Settings2 className="size-4.5" strokeWidth={1.75} />
                </Button>
              )
            }
          />
        </ContextMenuTrigger>
        <ContextMenuContent
          onCloseAutoFocus={(e) => {
            if (keepFocus.current) e.preventDefault();
            keepFocus.current = false;
          }}
        >
          {network.inUse ? (
            <ContextMenuItem disabled={disconnectPending} onSelect={onDisconnect}>
              <WifiOff aria-hidden />
              Disconnect
            </ContextMenuItem>
          ) : (
            <ContextMenuItem
              disabled={connectPending}
              onSelect={() => {
                keepFocus.current = true;
                onSelect();
              }}
            >
              <Wifi aria-hidden />
              Connect
            </ContextMenuItem>
          )}
          {saved && (
            <>
              <ContextMenuItem onSelect={() => onDetails(saved.uuid)}>
                <Settings2 aria-hidden />
                Network details
              </ContextMenuItem>
              <ContextMenuSeparator />
              <ContextMenuItem variant="destructive" onSelect={() => onForget(saved.uuid)}>
                <Trash2 aria-hidden />
                Forget
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      </ContextMenu>

      {isJoining && (
        <PasswordForm
          ssid={network.ssid}
          security={scannedSecurity(network)}
          pending={connectPending}
          onSubmit={onConnect}
          onCancel={onCancelJoin}
        />
      )}

      {error !== null && (
        <p role="alert" className="px-4 pb-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </li>
  );
}

/** Inline password entry for joining a secured network. */
function PasswordForm({
  ssid,
  security,
  pending,
  onSubmit,
  onCancel,
}: {
  ssid: string;
  security: WifiSecurity;
  pending: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState('');
  const valid = security === 'wep' ? password.length > 0 : password.length >= 8;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && !pending) onSubmit(password);
      }}
      className="flex items-center gap-2 px-4 pb-2.5"
    >
      <Input
        type="password"
        aria-label={`Password for ${ssid}`}
        placeholder="Network password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onCancel();
        }}
        disabled={pending}
        autoFocus
        autoComplete="off"
        className="h-8 flex-1"
      />
      <Button type="submit" size="sm" disabled={!valid || pending}>
        {pending ? (
          <>
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            Connecting…
          </>
        ) : (
          'Join'
        )}
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onCancel}>
        Cancel
      </Button>
    </form>
  );
}

function SavedNetworksView({
  saved,
  loading,
  inRange,
  onBack,
  onOpen,
}: {
  saved: SavedWifiNetwork[] | undefined;
  loading: boolean;
  inRange: Set<string>;
  onBack: () => void;
  onOpen: (uuid: string) => void;
}) {
  const { activate, disconnect, forget } = useWifiMutations();
  const [error, setError] = useState<string | null>(null);
  const onError = (e: unknown) => setError(cleanWifiError(e));

  return (
    <Shell title="Saved networks" onBack={onBack}>
      {error !== null && (
        <p role="alert" className={cn(settingsAlert, 'px-4 py-2.5 text-xs text-destructive')}>
          {error}
        </p>
      )}
      {loading ? (
        <NetworkListSkeleton />
      ) : !saved || saved.length === 0 ? (
        <Fallback icon={Wifi}>No saved networks. Networks you join are remembered here.</Fallback>
      ) : (
        <ul className={settingsGroup} aria-label="Saved networks">
          {saved.map((network) => (
            <li key={network.uuid}>
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onOpen(network.uuid)}
                    className={settingsRowButton}
                  >
                    <SettingsToken icon={network.active || inRange.has(network.ssid) ? Wifi : WifiOff} active={network.active} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm text-foreground">{network.ssid}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {network.active ? 'Connected' : SECURITY_LABELS[network.security]}
                        {!network.autoconnect && ' · Won’t auto-connect'}
                      </span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  {network.active ? (
                    <ContextMenuItem
                      disabled={disconnect.isPending}
                      onSelect={() => {
                        setError(null);
                        disconnect.mutate(undefined, { onError });
                      }}
                    >
                      <WifiOff aria-hidden />
                      Disconnect
                    </ContextMenuItem>
                  ) : (
                    <ContextMenuItem
                      disabled={activate.isPending || (!inRange.has(network.ssid) && !network.hidden)}
                      onSelect={() => {
                        setError(null);
                        activate.mutate(network.uuid, { onError });
                      }}
                    >
                      <Wifi aria-hidden />
                      Connect
                    </ContextMenuItem>
                  )}
                  <ContextMenuItem onSelect={() => onOpen(network.uuid)}>
                    <Settings2 aria-hidden />
                    Network details
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem
                    variant="destructive"
                    disabled={forget.isPending}
                    onSelect={() => {
                      setError(null);
                      forget.mutate(network.uuid, { onError });
                    }}
                  >
                    <Trash2 aria-hidden />
                    Forget
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
}

function Shell({
  title,
  actions,
  onBack,
  children,
}: {
  title: string;
  actions?: React.ReactNode;
  onBack?: () => void;
  children: React.ReactNode;
}) {
  return (
    <SettingsSection
      title={title}
      actions={actions}
      subpage={onBack !== undefined}
      leading={
        onBack && (
          <Button variant="ghost" size="icon" aria-label="Back to Wi-Fi" onClick={onBack}>
            <ArrowLeft className="size-4.5" strokeWidth={1.75} />
          </Button>
        )
      }
    >
      {children}
    </SettingsSection>
  );
}

function NetworkListSkeleton() {
  return (
    <div className={settingsGroup} aria-hidden>
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-4 py-2.5">
          <Skeleton className="size-5 rounded bg-foreground/10" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3.5 bg-foreground/10" style={{ width: `${30 + ((i * 23) % 35)}%` }} />
            <Skeleton className="h-3 w-16 bg-foreground/10" />
          </div>
        </div>
      ))}
    </div>
  );
}

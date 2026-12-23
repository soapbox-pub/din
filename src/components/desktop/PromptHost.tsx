import { useEffect, useState } from 'react';
import { Cable, Check, Loader2, Plug, Puzzle, Usb } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { getPromptHostBridge, type ShellPromptRequest } from '@/lib/promptBridge';
import { SITE_CAPABILITIES } from '@/lib/siteCapabilities';
import type { SiteDeviceType } from '@/lib/browser';
import { cn } from '@/lib/utils';

/** Match patterns that grant access to every site. */
const ALL_SITES = new Set(['<all_urls>', '*://*/*', 'http://*/*', 'https://*/*']);

/** A request origin as a readable host (`meet.example`), falling back to the raw string. */
function displayHost(origin: string): string {
  try {
    return new URL(origin).host || origin;
  } catch {
    return origin;
  }
}

/**
 * Desktop-lifetime host for questions the main process asks the user (see
 * electron/main.mts's askShell): web pages requesting the camera, microphone,
 * location, notifications or a device (the device chooser), and Chrome Web
 * Store extension installs. Shows one prompt at a time; dismissing a prompt
 * answers "no".
 *
 * Renders nothing outside the Electron shell.
 */
export function PromptHost() {
  const [queue, setQueue] = useState<ShellPromptRequest[]>([]);
  // The device picked in a chooser, by the chooser it was picked in.
  const [choice, setChoice] = useState<{ requestId: number; id: string } | null>(null);

  useEffect(() => {
    const bridge = getPromptHostBridge();
    if (!bridge) return;
    const offRequest = bridge.onRequest((request) => setQueue((q) => [...q, request]));
    const offCancel = bridge.onCancel((requestId) =>
      setQueue((q) => q.filter((r) => r.requestId !== requestId)),
    );
    // A chooser's devices as they're plugged in and out.
    const offUpdate = bridge.onUpdate(({ requestId, devices }) =>
      setQueue((q) => q.map((r) => (r.requestId === requestId && r.kind === 'device' ? { ...r, devices } : r))),
    );
    return () => {
      offRequest();
      offCancel();
      offUpdate();
    };
  }, []);

  const current = queue[0] ?? null;
  // What's picked in a chooser, while it's still there to pick.
  const picked =
    current?.kind === 'device' && choice?.requestId === current.requestId && current.devices.some((d) => d.id === choice.id)
      ? choice.id
      : null;

  const answer = (allow: boolean, dismissed = false) => {
    if (!current) return;
    getPromptHostBridge()?.respond({
      requestId: current.requestId,
      allow,
      dismissed,
      ...(allow && current.kind === 'device' && picked ? { choice: picked } : {}),
    });
    setQueue((q) => q.filter((r) => r.requestId !== current.requestId));
  };

  return (
    <Dialog
      open={current !== null}
      onOpenChange={(open) => {
        if (!open) answer(false, true);
      }}
    >
      {/* Keyed so consecutive prompts don't animate as one dialog morphing. */}
      <DialogContent key={current?.requestId} className="sm:max-w-md">
        {current?.kind === 'permission' && <PermissionPrompt request={current} />}
        {current?.kind === 'extension-install' && <ExtensionInstallPrompt request={current} />}
        {current?.kind === 'device' && (
          <DeviceChooser
            request={current}
            choice={picked}
            onChoose={(id) => setChoice({ requestId: current.requestId, id })}
            onConnect={() => answer(true)}
          />
        )}
        {current?.kind === 'extension-remove' && (
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Puzzle className="size-5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 break-words">Remove “{current.name}”?</span>
            </DialogTitle>
            <DialogDescription>The Chrome Web Store asks to remove it from the Web Browser.</DialogDescription>
          </DialogHeader>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={() => answer(false)}>
            {current?.kind === 'permission' ? 'Block' : current?.kind === 'extension-install' && current.more ? 'Don’t Allow' : 'Cancel'}
          </Button>
          <Button
            variant={current?.kind === 'extension-remove' ? 'destructive' : 'default'}
            disabled={current?.kind === 'device' && !picked}
            onClick={() => answer(true)}
          >
            {current?.kind === 'extension-remove'
              ? 'Remove'
              : current?.kind === 'device'
                ? 'Connect'
                : current?.kind === 'extension-install' && !current.more
                  ? 'Add extension'
                  : 'Allow'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PermissionPrompt({
  request,
}: {
  request: Extract<ShellPromptRequest, { kind: 'permission' }>;
}) {
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">{displayHost(request.origin)} wants to</DialogTitle>
        <DialogDescription>
          {request.remembered
            ? 'Din remembers your answer. Change it any time from the icon beside the address.'
            : 'Your answer applies until this private window closes.'}
        </DialogDescription>
      </DialogHeader>
      <ul className="space-y-2">
        {request.capabilities.map((capability) => {
          const { label, icon: Icon } = SITE_CAPABILITIES[capability];
          return (
            <li key={capability} className="flex items-center gap-3 text-sm">
              <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary">
                <Icon className="size-4 text-muted-foreground" aria-hidden />
              </span>
              {label}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** What a page asks for, by the API it asked with. */
const DEVICE_KINDS: Record<SiteDeviceType, { noun: string; icon: typeof Usb }> = {
  hid: { noun: 'a device', icon: Plug },
  usb: { noun: 'a USB device', icon: Usb },
  serial: { noun: 'a serial port', icon: Cable },
};

/**
 * Chrome's device chooser: the devices a page that called
 * navigator.hid/usb/serial.requestDevice() may have, as they're plugged in
 * and out, to pick one of (or none).
 */
function DeviceChooser({
  request,
  choice,
  onChoose,
  onConnect,
}: {
  request: Extract<ShellPromptRequest, { kind: 'device' }>;
  choice: string | null;
  onChoose: (id: string) => void;
  onConnect: () => void;
}) {
  const { noun, icon: Icon } = DEVICE_KINDS[request.deviceType];
  return (
    <>
      <DialogHeader>
        <DialogTitle className="break-all">
          {displayHost(request.origin)} wants to connect to {noun}
        </DialogTitle>
        <DialogDescription>
          It can use the one you choose until Din restarts. Forget it any time from the icon beside the address.
        </DialogDescription>
      </DialogHeader>
      {request.devices.length === 0 ? (
        <div className="flex items-center gap-3 rounded-xl border border-dashed px-4 py-6 text-sm text-muted-foreground">
          <Loader2 className="size-4.5 shrink-0 motion-safe:animate-spin" aria-hidden />
          Looking for devices. Plug one in, or turn it on.
        </div>
      ) : (
        <div role="radiogroup" aria-label="Devices" className="-mx-2 max-h-64 space-y-0.5 overflow-y-auto px-2 py-1">
          {request.devices.map((device) => {
            const chosen = device.id === choice;
            return (
              <button
                key={device.id}
                type="button"
                role="radio"
                aria-checked={chosen}
                onClick={() => onChoose(device.id)}
                onDoubleClick={() => {
                  onChoose(device.id);
                  onConnect();
                }}
                className={cn(
                  'flex w-full items-center gap-3 rounded-lg px-2 py-1.5 text-left outline-none',
                  'hover:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-ring/60',
                  chosen && 'bg-selected hover:bg-selected',
                )}
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-md bg-secondary">
                  <Icon className="size-4.5 text-ink-accent" strokeWidth={1.75} aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">{device.name}</span>
                  {device.detail && (
                    <span className="block truncate text-xs text-muted-foreground">{device.detail}</span>
                  )}
                </span>
                {chosen && <Check className="size-4.5 shrink-0 text-ink-accent" aria-hidden />}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

function ExtensionInstallPrompt({
  request,
}: {
  request: Extract<ShellPromptRequest, { kind: 'extension-install' }>;
}) {
  const allSites = request.hostPermissions.some((p) => ALL_SITES.has(p));
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <Puzzle className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 break-words">
            {request.more ? `“${request.name}” wants more access` : `Add “${request.name}”?`}
          </span>
        </DialogTitle>
        <DialogDescription>
          {request.more
            ? 'It asks for the access below, besides what it has. Allow it only if you trust it.'
            : 'Extensions run inside the Web Browser with the access listed below. Only add extensions you trust.'}
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3 text-sm">
        {allSites ? (
          <p className="font-medium">Read and change all your data on all websites</p>
        ) : request.hostPermissions.length > 0 ? (
          <div>
            <p className="font-medium">Read and change your data on:</p>
            <ul className="mt-1 max-h-32 overflow-y-auto text-muted-foreground">
              {request.hostPermissions.map((site) => (
                <li key={site} className="break-all">{site}</li>
              ))}
            </ul>
          </div>
        ) : null}
        {request.permissions.length > 0 && (
          <p className="text-muted-foreground">
            Also uses: {request.permissions.join(', ')}
          </p>
        )}
      </div>
    </>
  );
}

// Captive portals: the sign-in page a hotel's, airport's or café's network
// puts in front of the internet. Joining one gets an address and a link,
// and every page after that either never loads or turns into the network's
// login form, with nothing saying why. So Din checks, as macOS, Android and
// GNOME do: whenever the network changes it asks a fixed address for a known
// answer over plain HTTP. The answer coming back means the internet is
// there; a redirect, or some other page, means something on the network is
// standing in for it, and Din says so (a notification, the Wi-Fi menu,
// Settings → Wi-Fi), with the page to sign in on: wherever the redirect
// went, or else the probe's own address, which the portal answers instead.
//
// The probe is Mozilla's (Firefox's own), which keeps no more than any web
// server's log does. It goes out from Node, not Chromium, so the network's
// proxy (network.mts) is left out of it: behind a portal, the proxy is as
// unreachable as everything else. NetworkManager's own state decides
// whether there's any network to probe at all, without a request.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import http from 'node:http';
import { ipcMain } from 'electron';
import { closeSystemNotification } from './notifications.mts';
import type { SystemNotification } from './notifications.mts';
import { runCommand } from './system.mts';

type AssertSender = (event: Electron.IpcMainInvokeEvent) => void;

const PROBE_URL = 'http://detectportal.firefox.com/success.txt';
const PROBE_BODY = 'success';
const PROBE_TIMEOUT_MS = 8_000;
const PROBE_MAX_BYTES = 64 * 1024;

/** How soon to look again after a network change: DHCP and DNS settle first. */
const SETTLE_MS = 1_500;
/** While a portal stands in the way: often, so it's gone soon after signing in. */
const PORTAL_RECHECK_MS = 15_000;
/** Connected, but the probe got nowhere: DNS may still be coming up. */
const LIMITED_RECHECK_MS = 20_000;
/** Online: now and then, since a portal's session runs out (a day at a hotel). */
const ONLINE_RECHECK_MS = 10 * 60_000;

const NOTIFICATION_KEY = 'captive-portal';

/**
 * How far the network reaches: the internet (`full`), only a sign-in page
 * (`portal`), a network but not the internet (`limited`), no network
 * (`none`), or not yet known.
 */
export type Connectivity = 'full' | 'portal' | 'limited' | 'none' | 'unknown';

export interface ConnectivityState {
  connectivity: Connectivity;
  /** Where to sign in, while `portal`. */
  portalUrl: string | null;
  /** The network's name (the connection's), while `portal`. */
  portalNetwork: string | null;
}

let state: ConnectivityState = { connectivity: 'unknown', portalUrl: null, portalNetwork: null };
let sendToShell: (channel: string, payload?: unknown) => void = () => {};
let running: Promise<ConnectivityState> | null = null;
let again = false;
let timer: NodeJS.Timeout | null = null;

/** What the last check found. */
export function connectivityState(): ConnectivityState {
  return state;
}

/** A URL the network handed back, if it's one a browser tab may open. */
function safeUrl(location: string, base: string): string | null {
  if (location.length > 4096) return null;
  try {
    const url = new URL(location, base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Ask the probe address, and say what answered. */
function probe(): Promise<{ connectivity: 'full' | 'portal' | 'limited'; portalUrl: string | null }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: { connectivity: 'full' | 'portal' | 'limited'; portalUrl: string | null }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = http.get(
      PROBE_URL,
      {
        timeout: PROBE_TIMEOUT_MS,
        headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache', 'User-Agent': 'Din connectivity check' },
      },
      (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          const location = response.headers.location;
          done({ connectivity: 'portal', portalUrl: (location && safeUrl(location, PROBE_URL)) || PROBE_URL });
          return;
        }
        if (status === 511) {
          response.resume();
          done({ connectivity: 'portal', portalUrl: PROBE_URL });
          return;
        }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > PROBE_MAX_BYTES) response.destroy();
        });
        const finish = () => {
          if (status === 200 && body.trim() === PROBE_BODY) done({ connectivity: 'full', portalUrl: null });
          // Some other page in its place: the portal's, answering for every address.
          else if (status === 200) done({ connectivity: 'portal', portalUrl: PROBE_URL });
          else done({ connectivity: 'limited', portalUrl: null });
        };
        response.on('end', finish);
        response.on('close', finish);
        response.on('error', () => done({ connectivity: 'limited', portalUrl: null }));
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', () => done({ connectivity: 'limited', portalUrl: null }));
  });
}

/** NetworkManager's word on it, from what it already knows; null without NetworkManager. */
async function networkManagerConnectivity(): Promise<string | null> {
  try {
    return (await runCommand('nmcli', ['-t', 'networking', 'connectivity'], { timeout: 5_000 })).stdout.trim();
  } catch {
    return null;
  }
}

/** The name of the network the computer is on: its Wi-Fi's, else its wired one's. */
async function activeNetworkName(): Promise<string | null> {
  try {
    const { stdout } = await runCommand('nmcli', ['-t', '-f', 'NAME,TYPE', 'connection', 'show', '--active'], { timeout: 5_000 });
    const rows = stdout.split('\n').filter(Boolean).map((line) => {
      const colon = line.lastIndexOf(':');
      return [line.slice(0, colon).replace(/\\(.)/g, '$1'), line.slice(colon + 1)];
    });
    return (rows.find(([, type]) => type === '802-11-wireless') ?? rows.find(([, type]) => type === '802-3-ethernet'))?.[0] ?? null;
  } catch {
    return null;
  }
}

async function check(): Promise<ConnectivityState> {
  const nm = await networkManagerConnectivity();
  if (nm === 'none') return { connectivity: 'none', portalUrl: null, portalNetwork: null };
  const result = await probe();
  if (result.connectivity !== 'portal') return { ...result, portalNetwork: null };
  return { ...result, portalNetwork: await activeNetworkName() };
}

function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void checkConnectivity();
  }, ms);
}

function notifyPortal(next: ConnectivityState): void {
  const notification: SystemNotification = {
    id: `din:${NOTIFICATION_KEY}`,
    appName: 'Wi-Fi',
    appId: null,
    icon: null,
    image: null,
    title: next.portalNetwork ? `Sign in to ${next.portalNetwork}` : 'Sign in to this network',
    body: 'This network needs you to sign in before it reaches the internet. Click to open its sign-in page.',
    actions: [],
    urgency: 'normal',
    timeout: 0,
    resident: false,
    transient: false,
    guest: null,
    tag: '',
    site: null,
    worker: null,
    url: next.portalUrl ?? PROBE_URL,
  };
  sendToShell('notifications:show', notification);
}

function apply(next: ConnectivityState): void {
  const previous = state;
  state = next;
  const changed =
    previous.connectivity !== next.connectivity ||
    previous.portalUrl !== next.portalUrl ||
    previous.portalNetwork !== next.portalNetwork;
  if (next.connectivity === 'portal' && (previous.connectivity !== 'portal' || previous.portalNetwork !== next.portalNetwork)) {
    notifyPortal(next);
  } else if (previous.connectivity === 'portal' && next.connectivity !== 'portal') {
    closeSystemNotification(NOTIFICATION_KEY);
  }
  // Wi-Fi's status carries this, so the menu bar and Settings look again.
  if (changed) sendToShell('system:changed', 'network');
  schedule(
    next.connectivity === 'portal' ? PORTAL_RECHECK_MS
    : next.connectivity === 'limited' ? LIMITED_RECHECK_MS
    : ONLINE_RECHECK_MS,
  );
}

/** Check now (a check already under way is followed by a fresh one). */
export function checkConnectivity(): Promise<ConnectivityState> {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      let next: ConnectivityState;
      do {
        again = false;
        next = await check();
      } while (again);
      apply(next);
      return next;
    } finally {
      running = null;
    }
  })();
  return running;
}

/** The network changed (NetworkManager said so): look again once it's settled. */
export function captivePortalNetworkChanged(): void {
  schedule(SETTLE_MS);
}

export function registerCaptivePortal(options: {
  assertShellSender: AssertSender;
  sendToShell: (channel: string, payload?: unknown) => void;
}): void {
  sendToShell = options.sendToShell;
  ipcMain.handle('wifi:checkConnectivity', async (event) => {
    options.assertShellSender(event);
    return checkConnectivity();
  });
  schedule(SETTLE_MS);
}

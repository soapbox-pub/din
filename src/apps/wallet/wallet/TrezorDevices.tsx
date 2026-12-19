import { useState } from 'react';
import { AlertTriangle, Bluetooth, KeyRound, Link2, Loader2, RotateCcw, Settings2, ShieldCheck, Sparkles, Usb, WalletCards } from 'lucide-react';
import type { TrezorBackupType, TrezorDevice, TrezorState, TrezorWallet } from '@/lib/trezor';
import { cn } from '@/lib/utils';
import { EmptyState, PillButton, SegmentedControl, StatusPill } from '@/shared/appChrome';
import { appLink } from '@/shared/launch';
import { toast } from '@/shared/toast';
import { openWallet, trezorFailure } from '@/shared/trezorWallet';
import { useTrezorBridge } from './trezor';
import { TrezorConfirmBar } from './TrezorPrompts';
import { openWalletWindow } from './windows';

type Step = null | 'backup' | 'pin';

/** One Trezor: what it is, and what can be done with it from here. */
function DeviceCard({ device, state, onOpened }: { device: TrezorDevice; state: TrezorState; onOpened: (wallet: TrezorWallet) => void }) {
  const bridge = useTrezorBridge()!;
  const [working, setWorking] = useState<string | null>(null);
  const [step, setStep] = useState<Step>(null);
  const [backupType, setBackupType] = useState<TrezorBackupType>(device.model === 'T1B1' ? 'Bip39' : 'Slip39_Single_Extendable');
  const [wordCount, setWordCount] = useState<'12' | '18' | '24'>('24');
  const saved = state.wallets.find((w) => w.deviceId === device.deviceId && !w.hidden);
  const name = device.label ?? device.name;

  const act = async (label: string, work: () => Promise<void>) => {
    setWorking(label);
    try {
      await work();
    } catch (e) {
      toast(trezorFailure(e), { destructive: true });
    } finally {
      setWorking(null);
    }
  };

  const open = (hidden: boolean) =>
    act(hidden ? 'Opening the hidden wallet…' : 'Looking for accounts…', async () => {
      const wallet = await openWallet(bridge, state.server, device, {
        hidden,
        existing: state.wallets,
        onProgress: (p) => setWorking(p.stage === 'keys' ? 'Reading the wallet’s keys…' : `Looking for accounts… ${p.found} found`),
      });
      toast(`${wallet.name}: ${wallet.accounts.length === 1 ? '1 account' : `${wallet.accounts.length} accounts`}`);
      onOpened(wallet);
    });

  const create = () =>
    act('Making a new wallet…', async () => {
      await bridge.setup(device.id, { backupType, strength: 128 });
      setStep('backup');
    });

  const backup = () =>
    act('Backing up…', async () => {
      await bridge.backup(device.id);
      setStep(device.pinProtection ? null : 'pin');
    });

  const setPin = () =>
    act('Setting a PIN…', async () => {
      await bridge.changePin(device.id);
      setStep(null);
    });

  const recover = () =>
    act('Recovering…', async () => {
      await bridge.recover(device.id, device.model === 'T1B1' ? { wordCount: Number(wordCount) as 12 | 18 | 24 } : {});
      setStep(device.pinProtection ? null : 'pin');
    });

  const connect = () =>
    act(device.connection === 'bluetooth' ? 'Connecting over Bluetooth…' : 'Connecting…', async () => {
      await bridge.pair(device.id);
    });

  let body;
  if (device.connection === 'bluetooth' && !device.connected && !device.busy) {
    body = (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">It’s paired over Bluetooth, and not connected now. Turn it on nearby, and unlock it.</p>
        <PillButton variant="primary" onClick={() => void connect()} disabled={!!working}>
          <Bluetooth aria-hidden />
          Connect
        </PillButton>
      </div>
    );
  } else if (!device.firmware && !device.bootloader) {
    // Not read yet: connecting, or pairing over THP, or that was stopped.
    body = device.busy ? (
      <p className="text-sm text-muted-foreground">
        {device.pairing === 'unpaired' ? `Pairing with ${name}: follow the steps on it.` : `Connecting to ${name}…`}
      </p>
    ) : (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          {device.protocol === 'thp'
            ? `Din needs to pair with ${name} once: it shows a code to type here, and from then on Din connects by itself.`
            : `Din couldn’t read ${name}. Unlock it, and try again.`}
        </p>
        <PillButton variant="primary" onClick={() => void connect()} disabled={!!working}>
          <Link2 aria-hidden />
          {device.protocol === 'thp' ? 'Pair' : 'Try Again'}
        </PillButton>
      </div>
    );
  } else if (device.bootloader) {
    body = <p className="text-sm text-muted-foreground">It’s in bootloader mode. Unplug it and plug it back in without touching its screen to start it normally.</p>;
  } else if (!device.initialized && step === null) {
    body = (
      <div className="space-y-5">
        <p className="text-sm text-muted-foreground">There’s no wallet on it yet. Make a new one, or bring back one you already have from its backup.</p>
        {device.model !== 'T1B1' && (
          <div className="space-y-2">
            <span className="text-sm font-medium">Backup</span>
            <SegmentedControl
              label="Backup"
              size="md"
              value={backupType}
              onValueChange={setBackupType}
              options={[
                { value: 'Slip39_Single_Extendable', label: '20 words', title: 'One backup of 20 words, which can be split into shares later (recommended)' },
                { value: 'Bip39', label: '12 words', title: 'A 12-word backup, which other wallets can read' },
              ]}
            />
          </div>
        )}
        {device.model === 'T1B1' && (
          <div className="space-y-2">
            <span className="text-sm font-medium">Words in your backup, if you recover</span>
            <SegmentedControl
              label="Words in the backup"
              size="md"
              value={wordCount}
              onValueChange={setWordCount}
              options={[
                { value: '12', label: '12' },
                { value: '18', label: '18' },
                { value: '24', label: '24' },
              ]}
            />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <PillButton variant="primary" onClick={() => void create()} disabled={!!working}>
            <Sparkles aria-hidden />
            Create a New Wallet
          </PillButton>
          <PillButton onClick={() => void recover()} disabled={!!working}>
            <RotateCcw aria-hidden />
            Recover from Backup
          </PillButton>
        </div>
      </div>
    );
  } else if (step === 'backup' || (device.initialized && device.needsBackup && step === null)) {
    body = (
      <div className="space-y-4">
        <div className="flex gap-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm">
          <AlertTriangle className="mt-0.5 size-4.5 shrink-0 text-destructive" strokeWidth={1.75} aria-hidden />
          <p>
            The wallet isn’t backed up. If {name} is lost or breaks, only its backup brings the bitcoin back. It shows the words on its own screen: write them down on paper, and never
            type them into a computer or take a picture of them.
          </p>
        </div>
        <PillButton variant="primary" onClick={() => void backup()} disabled={!!working}>
          <ShieldCheck aria-hidden />
          Back Up Now
        </PillButton>
      </div>
    );
  } else if (step === 'pin') {
    body = (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">A PIN keeps anyone who picks up {name} from using it. Choose one on the Trezor.</p>
        <div className="flex flex-wrap gap-2">
          <PillButton variant="primary" onClick={() => void setPin()} disabled={!!working}>
            <KeyRound aria-hidden />
            Set a PIN
          </PillButton>
          <PillButton onClick={() => setStep(null)} disabled={!!working}>
            Not Now
          </PillButton>
        </div>
      </div>
    );
  } else {
    body = (
      <div className="space-y-4">
        {!device.pinProtection && (
          <p className="text-sm text-muted-foreground">
            It has no PIN, so anyone holding it can use it.{' '}
            <button type="button" className="font-medium text-ink-accent underline-offset-2 hover:underline" onClick={() => void setPin()} disabled={!!working}>
              Set a PIN
            </button>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <PillButton variant="primary" onClick={() => void open(false)} disabled={!!working}>
            <WalletCards aria-hidden />
            {saved ? 'Look for New Accounts' : 'Open Wallet'}
          </PillButton>
          {device.passphraseProtection && (
            <PillButton onClick={() => void open(true)} disabled={!!working}>
              Open Hidden Wallet
            </PillButton>
          )}
          <PillButton onClick={() => openWalletWindow({ window: 'device', device: device.id })}>
            <Settings2 aria-hidden />
            Settings
          </PillButton>
        </div>
      </div>
    );
  }

  return (
    <section aria-label={name} className="rounded-2xl bg-muted/40 p-5">
      <header className="mb-4 flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-foreground/[0.06] text-ink-accent">
          {device.connection === 'bluetooth' ? (
            <Bluetooth className="size-4.5" strokeWidth={1.75} aria-hidden />
          ) : (
            <Usb className="size-4.5" strokeWidth={1.75} aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-base font-semibold text-foreground">{name}</h3>
          <p className="truncate text-sm text-muted-foreground">
            {device.label ? `${device.name} · ` : ''}
            {device.firmware ? `firmware ${device.firmware}` : device.bootloader ? 'bootloader' : ''}
            {device.connection === 'bluetooth' ? `${device.firmware ? ' · ' : ''}Bluetooth` : ''}
          </p>
        </div>
        {device.initialized && device.unlocked === false && <StatusPill>Locked</StatusPill>}
      </header>
      {body}
      {working && (
        <p className="mt-4 flex items-center gap-2 text-sm text-muted-foreground" aria-live="polite">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {working}
        </p>
      )}
      {device.error && !working && <p className="mt-4 text-sm text-destructive">{device.error}</p>}
    </section>
  );
}

/** The Trezors plugged in: setting one up, and opening its wallets. */
export function TrezorDevicesView({ state, onOpened }: { state: TrezorState | undefined; onOpened: (wallet: TrezorWallet) => void }) {
  const devices = state?.devices ?? [];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-4 px-4 pt-8 pb-6 @2xl:px-8">
          <header className="px-1">
            <h2 className="font-[family-name:var(--font-title)] text-2xl font-semibold text-foreground">Trezor</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              A Trezor keeps its wallet’s keys to itself: Din sees the accounts, and the Trezor shows you each payment and signs it once you confirm on it.
            </p>
          </header>
          {!state ? null : devices.length === 0 ? (
            <EmptyState
              icon={Usb}
              title="Plug in your Trezor"
              className={cn('py-16')}
              action={
                <PillButton onClick={() => void window.open(appLink('settings', { section: 'bluetooth' }))}>
                  <Bluetooth aria-hidden />
                  Pair over Bluetooth
                </PillButton>
              }
            >
              Connect it to this computer with its USB cable and unlock it, or pair a Trezor Safe 7 in Settings → Bluetooth. Din works with the Trezor Model One, Model T, Safe 3,
              Safe 5 and Safe 7.
            </EmptyState>
          ) : (
            devices.map((device) => <DeviceCard key={device.id} device={device} state={state} onOpened={onOpened} />)
          )}
        </div>
      </div>
      <TrezorConfirmBar className="mx-4 mb-4" />
    </div>
  );
}

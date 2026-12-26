import { useState } from 'react';
import { Bluetooth, Clock, Eraser, KeyRound, Lock, ShieldCheck, Unlink, Usb, WalletCards } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { Switch } from '@/components/ui/switch';
import type { TrezorDevice, TrezorSettings } from '@/lib/trezor';
import { useWindowTitle } from '@/sdk/react';
import { PanelButton, PanelError, PanelGroup, PanelHero, PanelNote, PanelRow, PanelWindow, PanelField } from '@/shared/panelWindow';
import { toast } from '@/shared/toast';
import { TrezorIcon } from '@/shared/TrezorIcon';
import { trezorFailure } from '@/shared/trezorWallet';
import { useTrezorBridge, useTrezorState } from './trezor';
import { TrezorConfirmBar, TrezorPrompts } from './TrezorPrompts';
import { announce } from './windows';

const ICON = '/icons/apps/wallet.png';

const AUTO_LOCK = [1, 5, 10, 15, 30, 60, 240, 720].map((minutes) => ({
  ms: minutes * 60_000,
  label: minutes < 60 ? `After ${minutes} minute${minutes === 1 ? '' : 's'}` : `After ${minutes / 60} hour${minutes === 60 ? '' : 's'}`,
}));

function Settings({ device }: { device: TrezorDevice }) {
  const bridge = useTrezorBridge()!;
  const [name, setName] = useState(device.label ?? '');
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [erasing, setErasing] = useState(false);
  const [words, setWords] = useState<12 | 18 | 24>(24);

  const act = async (label: string, work: () => Promise<void>, done?: string) => {
    setWorking(label);
    setError(null);
    try {
      await work();
      announce({ type: 'device-changed' });
      if (done) toast(done);
    } catch (e) {
      setError(trezorFailure(e));
    } finally {
      setWorking(null);
    }
  };
  const apply = (settings: TrezorSettings, done?: string) => act('Confirm on the Trezor…', () => bridge.applySettings(device.id, settings), done);
  const busy = working !== null || device.busy;
  const title = device.label ?? device.name;

  return (
    <>
      <PanelHero
        icon={<TrezorIcon className="text-ink-accent" strokeWidth={1.5} />}
        title={title}
        subtitle={[device.label ? device.name : null, device.firmware ? `Firmware ${device.firmware}` : null].filter(Boolean).join(' · ')}
      />
      {error && <PanelError onDismiss={() => setError(null)}>{error}</PanelError>}

      <PanelGroup>
        <PanelField id="trezor-name" label="Name" hint="Shown on the Trezor when it starts, and in Wallet.">
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() !== (device.label ?? '')) void apply({ label: name.trim() }, 'Renamed');
            }}
          >
            <Input id="trezor-name" value={name} maxLength={32} onChange={(e) => setName(e.target.value)} disabled={busy} className="flex-1" />
            <PanelButton type="submit" disabled={busy || name.trim() === (device.label ?? '')}>
              Rename
            </PanelButton>
          </form>
        </PanelField>
      </PanelGroup>

      <PanelGroup heading="Security">
        <PanelRow icon={KeyRound} label="PIN" detail={device.pinProtection ? 'The Trezor asks for it when it starts.' : 'None: anyone holding the Trezor can use it.'}>
          {device.pinProtection ? (
            <div className="flex gap-2">
              <PanelButton size="sm" disabled={busy} onClick={() => void act('Change the PIN on the Trezor…', () => bridge.changePin(device.id), 'PIN changed')}>
                Change
              </PanelButton>
              <PanelButton size="sm" disabled={busy} onClick={() => void act('Confirm on the Trezor…', () => bridge.changePin(device.id, true), 'PIN removed')}>
                Remove
              </PanelButton>
            </div>
          ) : (
            <PanelButton size="sm" disabled={busy} onClick={() => void act('Choose a PIN on the Trezor…', () => bridge.changePin(device.id), 'PIN set')}>
              Set PIN
            </PanelButton>
          )}
        </PanelRow>
        <PanelRow
          icon={WalletCards}
          label="Hidden wallets"
          detail="A passphrase opens a wallet of its own. Lose the passphrase and that wallet’s bitcoin is gone."
          htmlFor="trezor-passphrase"
        >
          <Switch
            id="trezor-passphrase"
            checked={device.passphraseProtection}
            disabled={busy}
            onCheckedChange={(on) => void apply({ usePassphrase: on }, on ? 'Hidden wallets on' : 'Hidden wallets off')}
          />
        </PanelRow>
        {device.passphraseProtection && device.passphraseOnDevice && (
          <PanelRow label="Always type the passphrase on the Trezor" detail="Never on this computer." htmlFor="trezor-passphrase-device">
            <Switch
              id="trezor-passphrase-device"
              checked={device.passphraseAlwaysOnDevice}
              disabled={busy}
              onCheckedChange={(on) => void apply({ passphraseAlwaysOnDevice: on })}
            />
          </PanelRow>
        )}
        {device.autoLockDelayMs !== null && (
          <PanelRow icon={Clock} label="Lock" detail="When it’s been left alone this long, it asks for the PIN again." htmlFor="trezor-autolock">
            <NativeSelect
              id="trezor-autolock"
              value={String(AUTO_LOCK.find((o) => o.ms === device.autoLockDelayMs)?.ms ?? '')}
              disabled={busy || !device.pinProtection}
              onChange={(e) => void apply({ autoLockDelayMs: Number(e.target.value) })}
            >
              {!AUTO_LOCK.some((o) => o.ms === device.autoLockDelayMs) && <option value="">After {Math.round((device.autoLockDelayMs ?? 0) / 60_000)} minutes</option>}
              {AUTO_LOCK.map((o) => (
                <option key={o.ms} value={o.ms}>
                  {o.label}
                </option>
              ))}
            </NativeSelect>
          </PanelRow>
        )}
        {device.safetyChecks !== null && (
          <PanelRow
            icon={ShieldCheck}
            label="Safety checks"
            detail="Refuse keys and transactions that look wrong (unusual paths, absurd fees). Leave them on."
            htmlFor="trezor-safety"
          >
            <Switch
              id="trezor-safety"
              checked={device.safetyChecks === 'Strict'}
              disabled={busy}
              onCheckedChange={(on) => void apply({ safetyChecks: on ? 'Strict' : 'PromptTemporarily' })}
            />
          </PanelRow>
        )}
        {device.pinProtection && (
          <PanelRow icon={Lock} label="Lock now" detail="Until its PIN is entered again.">
            <PanelButton size="sm" disabled={busy} onClick={() => void act('Locking…', () => bridge.lock(device.id), 'Locked')}>
              Lock
            </PanelButton>
          </PanelRow>
        )}
      </PanelGroup>

      <PanelGroup heading="Backup">
        {device.needsBackup ? (
          <PanelRow icon={ShieldCheck} label="Not backed up" detail="Only a backup brings the bitcoin back if the Trezor is lost. It shows the words on its screen.">
            <PanelButton size="sm" variant="primary" disabled={busy} onClick={() => void act('Write down the words the Trezor shows…', () => bridge.backup(device.id), 'Backed up')}>
              Back Up
            </PanelButton>
          </PanelRow>
        ) : (
          <PanelRow icon={ShieldCheck} label="Check the backup" detail="Enter it on the Trezor, which says whether it’s this wallet’s. Nothing changes.">
            {/* Every other Trezor asks how long it is on its own screen. */}
            {device.model === 'T1B1' && (
              <NativeSelect aria-label="Words in the backup" value={String(words)} disabled={busy} onChange={(e) => setWords(Number(e.target.value) as 12 | 18 | 24)}>
                <option value="12">12 words</option>
                <option value="18">18 words</option>
                <option value="24">24 words</option>
              </NativeSelect>
            )}
            <PanelButton
              size="sm"
              disabled={busy || !device.initialized}
              onClick={() => void act('Enter your backup on the Trezor…', () => bridge.recover(device.id, { check: true, ...(device.model === 'T1B1' ? { wordCount: words } : {}) }), 'The backup is right')}
            >
              Check
            </PanelButton>
          </PanelRow>
        )}
      </PanelGroup>
      <PanelNote>Your backup is the only way back into the wallet. Never type it into a computer, and Trezor never asks for it anywhere but its own screen.</PanelNote>

      {device.protocol === 'thp' && (
        <PanelGroup heading="Connection">
          <PanelRow
            icon={device.connection === 'bluetooth' ? Bluetooth : Usb}
            label={device.connection === 'bluetooth' ? 'Over Bluetooth' : device.connection === 'emulator' ? 'The emulator' : 'Over USB'}
            detail={
              device.pairing === 'autoconnect'
                ? 'Paired: Din connects without the Trezor asking. The connection is encrypted.'
                : device.pairing === 'paired'
                  ? 'Paired: the Trezor asks on its screen before Din connects. The connection is encrypted.'
                  : device.pairing === 'unpaired'
                    ? 'Not paired with Din yet.'
                    : 'Not connected now.'
            }
          />
          {device.pairing && device.pairing !== 'unpaired' && (
            <PanelRow icon={Unlink} label="Forget pairing" detail="Din pairs with it again, with a new code, the next time it connects.">
              <PanelButton size="sm" disabled={busy} onClick={() => void act('Forgetting…', () => bridge.unpair(device.id), 'Pairing forgotten')}>
                Forget
              </PanelButton>
            </PanelRow>
          )}
        </PanelGroup>
      )}

      <PanelGroup heading="Erase">
        <PanelRow icon={Eraser} label="Erase this Trezor" detail="Takes the wallet off it. Without its backup, the bitcoin in it is gone for good.">
          <PanelButton size="sm" variant="destructive" disabled={busy || !device.initialized} onClick={() => setErasing(true)}>
            Erase
          </PanelButton>
        </PanelRow>
      </PanelGroup>

      {working && (
        <p className="px-1 text-sm text-muted-foreground" aria-live="polite">
          {working}
        </p>
      )}
      <TrezorConfirmBar />

      <AlertDialog open={erasing} onOpenChange={setErasing}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Erase {title}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its wallet comes off it, and only its backup brings the bitcoin back. The Trezor asks you to confirm on its screen too.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => void act('Confirm on the Trezor to erase it…', () => bridge.wipe(device.id), 'Erased')}
            >
              Erase
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** A Trezor's settings, in a window of their own. */
export function DeviceWindow({ deviceId }: { deviceId: string }) {
  const { data: state, isPending } = useTrezorState();
  const device = state?.devices.find((d) => d.id === deviceId);
  useWindowTitle(device ? `${device.label ?? device.name} Settings` : 'Trezor Settings');
  return (
    <PanelWindow title={device ? `${device.label ?? device.name}` : 'Trezor'} icon={ICON} footer={<PanelButton onClick={() => window.close()}>Done</PanelButton>}>
      {device ? (
        <Settings device={device} />
      ) : isPending ? null : (
        <PanelGroup label="Trezor">
          <PanelRow icon={Usb} label="It isn’t plugged in" detail="Plug the Trezor back in to change its settings." />
        </PanelGroup>
      )}
      <TrezorPrompts />
    </PanelWindow>
  );
}

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Delete, Eye, EyeOff, Smartphone } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { TrezorBridge, TrezorDevice, TrezorPrompt } from '@/lib/trezor';
import { cn } from '@/lib/utils';
import { PillButton } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { toast } from '@/shared/toast';
import { trezorFailure } from '@/shared/trezorWallet';
import { useTrezorBridge, useTrezorState } from './trezor';

/** What a device waiting on its own screen wants, in words. */
function buttonPromptText(device: TrezorDevice, code: string, standard?: boolean): string {
  const name = device.label ?? device.name;
  switch (code) {
    case 'ButtonRequest_Address':
      return `Check the address on ${name}: it should match the one here.`;
    case 'ButtonRequest_ConfirmOutput':
    case 'ButtonRequest_SignTx':
    case 'ButtonRequest_FeeOverThreshold':
    case 'ButtonRequest_ConfirmWord':
      return code === 'ButtonRequest_ConfirmWord' ? `Follow the steps on ${name}.` : `Check where the bitcoin goes on ${name}, and confirm there if it’s right.`;
    case 'ButtonRequest_PinEntry':
      return `Enter your PIN on ${name}.`;
    case 'ButtonRequest_PassphraseEntry':
      return standard ? `Leave the passphrase empty on ${name}, and confirm: that’s your standard wallet.` : `Type your passphrase on ${name}.`;
    case 'ButtonRequest_ResetDevice':
    case 'ButtonRequest_MnemonicInput':
    case 'ButtonRequest_RecoveryHomepage':
    case 'ButtonRequest_MnemonicWordCount':
      return `Follow the steps on ${name}.`;
    case 'ButtonRequest_WipeDevice':
      return `Confirm on ${name} to erase it, or cancel there.`;
    case 'ButtonRequest_ProtectCall':
      return `Confirm on ${name}.`;
    default:
      return `Look at ${name}, and confirm there.`;
  }
}

/**
 * While a Trezor waits on its own screen: what it's waiting for, and a way
 * to stop. Sits at the foot of the content.
 */
export function TrezorConfirmBar({ className }: { className?: string }) {
  const bridge = useTrezorBridge();
  const { data: state } = useTrezorState();
  const device = state?.devices.find((d) => d.prompt?.kind === 'button');
  if (!bridge || !device || device.prompt?.kind !== 'button') return null;
  return (
    <div role="status" className={cn('flex items-center gap-3 rounded-xl bg-selected px-4 py-3 text-sm text-foreground', className)}>
      <Smartphone className="size-4.5 shrink-0 text-ink-accent motion-safe:animate-pulse" strokeWidth={1.75} aria-hidden />
      <span className="min-w-0 flex-1">{buttonPromptText(device, device.prompt.code, device.prompt.standard)}</span>
      <PillButton size="sm" onClick={() => void bridge.cancel(device.id).catch((e: unknown) => toast(trezorFailure(e), { destructive: true }))}>
        Cancel
      </PillButton>
    </div>
  );
}

/** The grid a Model One's PIN is typed on: its screen shows which digit is where. */
const GRID = [7, 8, 9, 4, 5, 6, 1, 2, 3];

const PIN_TITLES: Record<string, string> = {
  PinMatrixRequestType_Current: 'Enter your PIN',
  PinMatrixRequestType_NewFirst: 'Choose a new PIN',
  PinMatrixRequestType_NewSecond: 'Enter the new PIN again',
  PinMatrixRequestType_WipeCodeFirst: 'Choose a wipe code',
  PinMatrixRequestType_WipeCodeSecond: 'Enter the wipe code again',
};

function PinDialog({ device, prompt, onAnswer, onCancel }: { device: TrezorDevice; prompt: Extract<TrezorPrompt, { kind: 'pin' }>; onAnswer: (pin: string) => void; onCancel: () => void }) {
  const [pin, setPin] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const add = (n: number) => setPin((p) => (p.length < 50 ? p + n : p));
  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (pin) onAnswer(pin);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^[1-9]$/.test(e.key)) add(Number(e.key));
      else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1));
      else if (e.key === 'Enter' && (!(e.target instanceof HTMLButtonElement) || e.target.dataset.pinPlace)) {
        // Enter is done, never another press of the place that has the focus.
        e.preventDefault();
        form.current?.requestSubmit();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-sm">
        <form ref={form} onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{PIN_TITLES[prompt.type] ?? 'Enter your PIN'}</DialogTitle>
            <DialogDescription>
              {device.label ?? device.name} shows the numbers in a shuffled grid. Click the same places here, or press the keys where they are on a number pad.
            </DialogDescription>
          </DialogHeader>
          <div className="flex h-11 items-center justify-between gap-2 rounded-full border border-border/70 px-4" aria-live="polite">
            <span className="font-mono text-xl tracking-[0.3em]" aria-label={`${pin.length} digits entered`}>
              {'•'.repeat(pin.length) || <span className="text-sm tracking-normal text-muted-foreground">No digits yet</span>}
            </span>
            <button type="button" aria-label="Delete the last digit" disabled={!pin} onClick={() => setPin((p) => p.slice(0, -1))} className={cn('grid size-8 place-items-center rounded-full hover:bg-foreground/[0.07] disabled:opacity-40', focusRing)}>
              <Delete className="size-4.5" strokeWidth={1.75} aria-hidden />
            </button>
          </div>
          <div className="mx-auto grid w-56 grid-cols-3 gap-2" role="group" aria-label="PIN grid">
            {GRID.map((n, i) => (
              <button
                key={n}
                type="button"
                data-pin-place={n}
                aria-label={`Row ${Math.floor(i / 3) + 1}, column ${(i % 3) + 1}`}
                onClick={() => add(n)}
                className={cn('grid h-14 place-items-center rounded-xl border border-border/70 bg-background clay hover:bg-foreground/[0.05] active:scale-95 motion-reduce:active:scale-100', focusRing)}
              >
                <span className="size-2.5 rounded-full bg-foreground/60" aria-hidden />
              </button>
            ))}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={!pin}>
              Enter
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The most a Trezor takes, in bytes. One that takes less says so. */
const MAX_PASSPHRASE = 128;

function PassphraseDialog({
  device,
  prompt,
  onAnswer,
  onDevice,
  onCancel,
}: {
  device: TrezorDevice;
  prompt: Extract<TrezorPrompt, { kind: 'passphrase' }>;
  onAnswer: (passphrase: string) => void;
  onDevice: () => void;
  onCancel: () => void;
}) {
  const [passphrase, setPassphrase] = useState('');
  const [shown, setShown] = useState(false);
  // Never cut short: a passphrase missing its end opens another wallet.
  const tooLong = new TextEncoder().encode(passphrase.normalize('NFKD')).length > MAX_PASSPHRASE;
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-md">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (passphrase && !tooLong) onAnswer(passphrase);
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>Open a hidden wallet</DialogTitle>
            <DialogDescription>
              Each passphrase opens a wallet of its own on {device.label ?? device.name}, and a mistyped one opens an empty wallet: type it exactly. Din doesn’t keep it.
            </DialogDescription>
          </DialogHeader>
          <div className="relative">
            <Input
              autoFocus
              aria-label="Passphrase"
              type={shown ? 'text' : 'password'}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={tooLong}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              className="h-11 rounded-full pr-12 pl-4"
            />
            <button
              type="button"
              aria-label={shown ? 'Hide the passphrase' : 'Show the passphrase'}
              onClick={() => setShown((s) => !s)}
              className={cn('absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded-full hover:bg-foreground/[0.07]', focusRing)}
            >
              {shown ? <EyeOff className="size-4.5" strokeWidth={1.75} aria-hidden /> : <Eye className="size-4.5" strokeWidth={1.75} aria-hidden />}
            </button>
          </div>
          {tooLong && (
            <p role="alert" className="px-1 text-sm text-destructive">
              That’s longer than a Trezor takes.
            </p>
          )}
          <DialogFooter className="gap-2 sm:justify-between">
            {prompt.onDevice ? (
              <Button type="button" variant="outline" onClick={onDevice}>
                Type It on the Trezor
              </Button>
            ) : (
              <span />
            )}
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
              <Button type="submit" disabled={!passphrase || tooLong}>
                Open
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** The last pick's grid: two columns, by the number pad's outer ones. */
const TWO_COLUMNS = [7, 9, 4, 6, 1, 3];

/**
 * A Model One's recovery: each word is picked in four steps on a grid whose
 * choices only its screen shows, shuffled every time, so the backup never
 * goes through this computer.
 */
function MatrixDialog({
  device,
  prompt,
  onAnswer,
  onCancel,
}: {
  device: TrezorDevice;
  prompt: Extract<TrezorPrompt, { kind: 'matrix' }>;
  onAnswer: (position: string) => void;
  onCancel: () => void;
}) {
  // One press a grid: the next waits for the Trezor to show the next.
  const step = `${prompt.word}:${prompt.pick}`;
  const [pressed, setPressed] = useState<string | null>(null);
  const waiting = pressed === step;
  const places = prompt.columns === 2 ? TWO_COLUMNS : GRID;
  const first = prompt.word === 1 && prompt.pick === 1;
  const press = (position: string) => {
    if (waiting || (position === 'back' && first)) return;
    setPressed(step);
    onAnswer(position);
  };
  const latest = useRef(press);
  useEffect(() => {
    latest.current = press;
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (/^[1-9]$/.test(e.key)) latest.current(e.key);
      else if (e.key === 'Backspace') latest.current('back');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Word {prompt.word} of your backup</DialogTitle>
          <DialogDescription>
            {device.label ?? device.name} shows the choices in a shuffled grid. Press the place here where yours is, or its key on a number pad. Four presses pick a word, and nothing on this
            computer learns which.
          </DialogDescription>
        </DialogHeader>
        <p className="text-center text-sm text-muted-foreground tabular-nums" aria-live="polite">
          Step {prompt.pick} of 4
        </p>
        <div className={cn('mx-auto grid w-56 gap-2', prompt.columns === 2 ? 'grid-cols-2' : 'grid-cols-3')} role="group" aria-label="Recovery grid">
          {places.map((n, i) => (
            <button
              key={`${prompt.columns}:${n}`}
              type="button"
              aria-label={`Row ${Math.floor(i / prompt.columns) + 1}, column ${(i % prompt.columns) + 1}`}
              aria-disabled={waiting}
              onClick={() => press(String(n))}
              className={cn(
                'grid h-14 place-items-center rounded-xl border border-border/70 bg-background clay hover:bg-foreground/[0.05] active:scale-95 motion-reduce:active:scale-100 aria-disabled:opacity-60',
                focusRing,
              )}
            >
              <span className="size-2.5 rounded-full bg-foreground/60" aria-hidden />
            </button>
          ))}
        </div>
        <DialogFooter className="gap-2 sm:justify-between">
          <Button type="button" variant="outline" disabled={first} onClick={() => press('back')}>
            <Delete aria-hidden />
            Undo
          </Button>
          <Button type="button" variant="outline" onClick={onCancel}>
            Stop
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Pairing with a Trezor Safe 7: the code on its screen, typed here, proves both ends are the ones the user sees. */
function PairingDialog({ device, onAnswer, onCancel }: { device: TrezorDevice; onAnswer: (code: string) => void; onCancel: () => void }) {
  const [code, setCode] = useState('');
  const digits = code.replace(/\D/g, '');
  return (
    <Dialog open onOpenChange={(o) => !o && onCancel()}>
      <DialogContent className="sm:max-w-sm">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (digits.length === 6) onAnswer(digits);
          }}
          className="space-y-4"
        >
          <DialogHeader>
            <DialogTitle>Pair with {device.label ?? device.name}</DialogTitle>
            <DialogDescription>Type the six-digit code its screen shows. Din pairs with it once, and connects to it by itself from then on.</DialogDescription>
          </DialogHeader>
          <Input
            autoFocus
            aria-label="Pairing code"
            inputMode="numeric"
            autoComplete="one-time-code"
            spellCheck={false}
            maxLength={7}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^\d ]/g, ''))}
            className="h-12 rounded-full px-4 text-center font-mono text-2xl tracking-[0.3em]"
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={digits.length !== 6}>
              Pair
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Answer a device, saying so if it didn't take the answer. */
function answer(bridge: TrezorBridge, id: string, value: Parameters<TrezorBridge['answer']>[1]) {
  void bridge.answer(id, value).catch((e: unknown) => toast(trezorFailure(e), { destructive: true }));
}

/**
 * What a Trezor asks of the host mid-call, wherever the call came from (this
 * window, another, or the Assistant's `din wallet`): a PIN, a passphrase or
 * a place on a recovery's grid or a pairing code, each a quick question in this window.
 */
export function TrezorPrompts() {
  const bridge = useTrezorBridge();
  const { data: state } = useTrezorState();
  const device = state?.devices.find((d) => d.prompt && d.prompt.kind !== 'button');
  if (!bridge || !device?.prompt) return null;
  const cancel = () => void bridge.cancel(device.id).catch(() => {});
  const prompt = device.prompt;
  if (prompt.kind === 'pin') return <PinDialog key={`${device.id}:${prompt.type}`} device={device} prompt={prompt} onAnswer={(pin) => answer(bridge, device.id, { pin })} onCancel={cancel} />;
  if (prompt.kind === 'passphrase') {
    return (
      <PassphraseDialog
        device={device}
        prompt={prompt}
        onAnswer={(passphrase) => answer(bridge, device.id, { passphrase })}
        onDevice={() => answer(bridge, device.id, { passphraseOnDevice: true })}
        onCancel={cancel}
      />
    );
  }
  if (prompt.kind === 'matrix') return <MatrixDialog device={device} prompt={prompt} onAnswer={(position) => answer(bridge, device.id, { position })} onCancel={cancel} />;
  if (prompt.kind === 'pairing') return <PairingDialog device={device} onAnswer={(code) => answer(bridge, device.id, { code })} onCancel={cancel} />;
  return null;
}

import { useMemo, useState } from 'react';
import { Copy } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useWindowTitle } from '@/sdk/react';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelNote, PanelWindow } from '@/shared/panelWindow';
import { toast } from '@/shared/toast';
import { accountKind, accountName, canSignMessages, deriveAddress, deviceFor, sessionFor, trezorFailure } from '@/shared/trezorWallet';
import { findAccount, useTrezorBridge, useTrezorState } from './trezor';
import { TrezorConfirmBar, TrezorPrompts } from './TrezorPrompts';

const ICON = '/icons/apps/wallet.png';

/**
 * Sign a message with one of an account's addresses (BIP-137), to show
 * someone the address is yours; the Trezor shows the message and signs once
 * confirmed on it.
 */
export function SignMessageWindow({ walletKey, accountPath, initialMessage = '' }: { walletKey: string; accountPath: string; initialMessage?: string }) {
  const bridge = useTrezorBridge();
  const { data: state } = useTrezorState();
  const found = findAccount(state, walletKey, accountPath);
  const [index, setIndex] = useState('0');
  const [message, setMessage] = useState(initialMessage);
  const [signed, setSigned] = useState<{ address: string; signature: string; message: string } | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useWindowTitle('Sign Message');

  const n = /^\d{1,6}$/.test(index) ? Number(index) : null;
  const address = useMemo(() => (found && n !== null ? deriveAddress(found.account, 0, n) : null), [found, n]);
  const device = found ? deviceFor(state, found.wallet) : undefined;

  const sign = async () => {
    if (!bridge || !found || !device || n === null || !message) return;
    setWorking(true);
    setError(null);
    try {
      const handle = await sessionFor(bridge, device, found.wallet);
      const result = await bridge.signMessage(device.id, handle, { path: `${found.account.path}/0/${n}`, scriptType: accountKind(found.account.type).input, message });
      if (result.address !== address) throw new Error('The Trezor signed with a different address than this account’s');
      setSigned({ ...result, message });
    } catch (e) {
      setError(trezorFailure(e));
    } finally {
      setWorking(false);
    }
  };

  const copy = (text: string, what: string) => void navigator.clipboard.writeText(text).then(() => toast(`${what} copied`));

  return (
    <PanelWindow
      title="Sign Message"
      icon={ICON}
      description={found ? `With an address of ${accountName(found.account)} on ${found.wallet.name}, to show it’s yours.` : undefined}
      footer={
        <>
          <PanelButton onClick={() => window.close()}>{signed ? 'Done' : 'Cancel'}</PanelButton>
          <PanelButton variant="primary" disabled={!device || !address || !message || working || (!!found && !canSignMessages(found.account))} onClick={() => void sign()}>
            {working ? 'Confirm on the Trezor…' : 'Sign'}
          </PanelButton>
        </>
      }
    >
      {!found ? (
        <PanelNote>That account isn’t in Wallet anymore.</PanelNote>
      ) : !canSignMessages(found.account) ? (
        <PanelNote>A Trezor doesn’t sign messages with a Taproot address. Use an account of another kind.</PanelNote>
      ) : (
        <>
          {error && <PanelError onDismiss={() => setError(null)}>{error}</PanelError>}
          <PanelGroup>
            <PanelField id="sign-index" label="Address" hint={address ? <span className="font-mono break-all">{address}</span> : 'A receiving address’s number, from 0'}>
              <Input id="sign-index" inputMode="numeric" value={index} onChange={(e) => setIndex(e.target.value)} className="w-32" />
            </PanelField>
            <PanelField id="sign-message" label="Message">
              <Textarea id="sign-message" value={message} maxLength={1024} rows={5} onChange={(e) => setMessage(e.target.value)} />
            </PanelField>
          </PanelGroup>
          {signed && (
            <PanelGroup heading="Signature">
              <PanelField id="sign-signature" label="Signature" hint={`By ${signed.address}`}>
                <div className="flex gap-2">
                  <Input id="sign-signature" readOnly value={signed.signature} className="flex-1 font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
                  <PanelButton size="sm" onClick={() => copy(signed.signature, 'Signature')}>
                    <Copy className="size-4" aria-hidden />
                    Copy
                  </PanelButton>
                </div>
              </PanelField>
            </PanelGroup>
          )}
          {!device && <PanelNote>Plug in the Trezor that holds {found.wallet.name} to sign.</PanelNote>}
          <TrezorConfirmBar />
        </>
      )}
      <TrezorPrompts />
    </PanelWindow>
  );
}

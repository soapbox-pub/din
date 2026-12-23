import { useId, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { FileSignature, Loader2, ShieldCheck } from 'lucide-react';
import { WindowControls, WindowDragRegion } from '@/components/desktop/WindowHeader';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useFilePicker } from '@/contexts/FilePickerContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { useOwnWindowHeader } from '@/contexts/WindowFrameContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import type { AppComponentProps } from '@/lib/apps';
import { getSignatureBridge, signatureMessage, visibleSignatureText, type FileSignaturesBridge } from '@/lib/fileSignatures';
import { cleanFsError, parentPath } from '@/lib/fs';
import { PASSWORDS_KEYS_PARAMS } from '@/shared/fileSignatures';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';

const pathClass = 'break-all font-mono text-xs text-muted-foreground';
const ICON = '/icons/apps/file-browser.png';

/** The panel both forms are drawn in: the desktop's own title bar and controls. */
function SignaturePanel({ title, description, footer, children }: { title: string; description: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <PanelWindow title={title} icon={ICON} region={WindowDragRegion} controls={<WindowControls />} description={description} footer={footer}>
      {children}
    </PanelWindow>
  );
}

function SignForm({ file, bridge, windowId }: { file: string; bridge: FileSignaturesBridge; windowId: string }) {
  const id = useId();
  const { close, open } = useWindowActions();
  const [selected, setSelected] = useState('');
  const request = useQuery({
    queryKey: ['file-signing-request', windowId, file],
    queryFn: async () => {
      const [version, keys] = await Promise.all([bridge.prepare(file), bridge.keys()]);
      return { version, keys };
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const approval = request.data;
  const fingerprint = selected || approval?.keys[0]?.fingerprint || '';
  const sign = useMutation({ mutationFn: ({ key, version }: { key: string; version: string }) => bridge.sign(file, key, version) });

  return (
    <SignaturePanel
      title="Sign File"
      description="Create a detached OpenPGP signature next to this file. The original stays unchanged."
      footer={
        <>
          <PanelButton onClick={() => close(windowId)}>{sign.isSuccess ? 'Done' : 'Cancel'}</PanelButton>
          {!sign.isSuccess && (
            <PanelButton
              variant="primary"
              disabled={!approval || !fingerprint || sign.isPending}
              onClick={() => approval && sign.mutate({ key: fingerprint, version: approval.version })}
            >
              {sign.isPending ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <FileSignature className="size-4.5" strokeWidth={1.75} aria-hidden />}
              {sign.isPending ? 'Signing…' : 'Sign File'}
            </PanelButton>
          )}
        </>
      }
    >
      <PanelGroup label="File">
        <PanelRow label="File" detail={<span className={pathClass}>{visibleSignatureText(file)}</span>} />
      </PanelGroup>
      {request.isPending && <Skeleton className="h-24 w-full rounded-xl" />}
      {request.error && <PanelError>{cleanFsError(request.error)}</PanelError>}
      {approval?.keys.length === 0 && (
        <PanelGroup label="Signing key" note="Make or import one in Passwords → Keys, then reopen Sign File.">
          <PanelRow label="No signing keys">
            <PanelButton size="sm" onClick={() => open('passwords', { ...PASSWORDS_KEYS_PARAMS, nonce: Date.now() })}>Open Keys</PanelButton>
          </PanelRow>
        </PanelGroup>
      )}
      {approval && approval.keys.length > 0 && (
        <PanelGroup label="Signing key">
          <PanelField id={id} label="Signing key" hint={<span className={pathClass}>{fingerprint}</span>}>
            <Select
              value={fingerprint}
              disabled={sign.isPending || sign.isSuccess}
              onValueChange={(value) => { setSelected(value); sign.reset(); }}
            >
              <SelectTrigger id={id} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {approval.keys.map(({ fingerprint, name }) => (
                  <SelectItem key={fingerprint} value={fingerprint}>
                    {name ? `${visibleSignatureText(name)} (${fingerprint.slice(-16)})` : fingerprint}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </PanelField>
        </PanelGroup>
      )}
      {sign.error && <PanelError>{cleanFsError(sign.error)}</PanelError>}
      {sign.data && (
        <PanelNote>
          <span role="status">Signature saved to <span className={pathClass}>{visibleSignatureText(sign.data)}</span>.</span>
        </PanelNote>
      )}
    </SignaturePanel>
  );
}

function VerifyForm({ initial, bridge, windowId }: { initial: string; bridge: FileSignaturesBridge; windowId: string }) {
  const { pickFile } = useFilePicker();
  const { close } = useWindowActions();
  const looksDetached = /\.(?:sig|asc)$/i.test(initial);
  const [file, setFile] = useState(looksDetached ? '' : initial);
  const [signature, setSignature] = useState(looksDetached ? initial : '');
  const verify = useMutation({ mutationFn: () => bridge.verify(file, signature) });

  const choose = async (kind: 'file' | 'signature') => {
    const from = kind === 'file' ? file || signature : signature || file;
    const chosen = await pickFile({ title: kind === 'file' ? 'Choose the Signed File' : 'Choose the Detached Signature', initialPath: parentPath(from) });
    if (!chosen) {
      return;
    }
    if (kind === 'file') {
      setFile(chosen);
    } else {
      setSignature(chosen);
    }
    verify.reset();
  };

  return (
    <SignaturePanel
      title="Verify Signature"
      description="Choose the original file and its detached OpenPGP signature."
      footer={
        <>
          <PanelButton onClick={() => close(windowId)}>Close</PanelButton>
          <PanelButton
            variant="primary"
            disabled={!file || !signature || file === signature || verify.isPending}
            onClick={() => verify.mutate()}
          >
            {verify.isPending ? <Loader2 className="size-4.5 animate-spin" aria-hidden /> : <ShieldCheck className="size-4.5" strokeWidth={1.75} aria-hidden />}
            {verify.isPending ? 'Verifying…' : 'Verify Signature'}
          </PanelButton>
        </>
      }
    >
      <PanelGroup label="Files">
        <PanelRow label="Signed file" detail={<span className={pathClass}>{file ? visibleSignatureText(file) : 'No file selected'}</span>}>
          <PanelButton size="sm" disabled={verify.isPending} onClick={() => void choose('file')}>Choose File…</PanelButton>
        </PanelRow>
        <PanelRow label="Detached signature" detail={<span className={pathClass}>{signature ? visibleSignatureText(signature) : 'No signature selected'}</span>}>
          <PanelButton size="sm" disabled={verify.isPending} onClick={() => void choose('signature')}>Choose Signature…</PanelButton>
        </PanelRow>
      </PanelGroup>
      {verify.error && <PanelError>{cleanFsError(verify.error)}</PanelError>}
      {verify.data && (
        <PanelNote className="break-words text-sm text-foreground">
          <span role="status">{signatureMessage(verify.data)}</span>
        </PanelNote>
      )}
    </SignaturePanel>
  );
}

/**
 * Files' Sign and Verify, in a window of its own under Files: a detached
 * OpenPGP signature made with one of GnuPG's keys, or one checked against
 * the file it signs (electron/file-signatures.mts).
 */
export function FileSignatureWindow({ params, windowId }: AppComponentProps) {
  const file = typeof params?.path === 'string' ? params.path : null;
  const operation = params?.operation;
  const bridge = getSignatureBridge();
  useWindowTitle(operation === 'sign' ? 'Sign File' : operation === 'verify' ? 'Verify Signature' : null);
  useOwnWindowHeader();

  if (!bridge || !file || (operation !== 'sign' && operation !== 'verify')) {
    return (
      <SignaturePanel title="File Signatures" description="Choose a file in Files first.">
        {null}
      </SignaturePanel>
    );
  }
  return operation === 'sign'
    ? <SignForm file={file} bridge={bridge} windowId={windowId} />
    : <VerifyForm initial={file} bridge={bridge} windowId={windowId} />;
}

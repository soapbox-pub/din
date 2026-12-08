import { useId, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Skeleton } from '@/components/ui/skeleton';
import { useFilePicker } from '@/contexts/FilePickerContext';
import { useWindowTitle } from '@/contexts/WindowTitleContext';
import type { AppComponentProps } from '@/lib/apps';
import { getSignatureBridge, signatureMessage, visibleSignatureText, type FileSignaturesBridge } from '@/lib/fileSignatures';
import { cleanFsError, parentPath } from '@/lib/fs';
import { ContentPane, PillButton } from '@/shared/appChrome';
import { focusRing } from '@/shared/appChromeStyles';
import { cn } from '@/lib/utils';

const pathClass = 'break-all font-mono text-xs text-muted-foreground';

function SignForm({ file, bridge, windowId }: { file: string; bridge: FileSignaturesBridge; windowId: string }) {
  const id = useId();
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
    <>
      <p>Create a detached OpenPGP signature next to this file. The original stays unchanged.</p>
      <p className={pathClass}>{visibleSignatureText(file)}</p>
      {request.isPending && <Skeleton className="h-9 w-full" />}
      {request.error && <p role="alert">{cleanFsError(request.error)}</p>}
      {approval?.keys.length === 0 && <p>No signing keys. Import or create one in GnuPG, then reopen this window.</p>}
      {approval && approval.keys.length > 0 && (
        <>
          <div className="flex flex-col gap-2">
            <label htmlFor={id} className="font-medium">Signing key</label>
            <select
              id={id}
              className={cn('h-9 w-full rounded-full border border-border bg-background px-3', focusRing)}
              value={fingerprint}
              disabled={sign.isPending || sign.isSuccess}
              onChange={(event) => { setSelected(event.target.value); sign.reset(); }}
            >
              {approval.keys.map(({ fingerprint, name }) => (
                <option key={fingerprint} value={fingerprint}>
                  {name ? `${visibleSignatureText(name)} (${fingerprint.slice(-16)})` : fingerprint}
                </option>
              ))}
            </select>
            <p className={pathClass}>{fingerprint}</p>
          </div>
          <PillButton
            className="self-end"
            variant="primary"
            disabled={!fingerprint || sign.isPending || sign.isSuccess}
            onClick={() => sign.mutate({ key: fingerprint, version: approval.version })}
          >
            {sign.isPending ? 'Signing…' : 'Sign File'}
          </PillButton>
        </>
      )}
      {sign.error && <p role="alert">{cleanFsError(sign.error)}</p>}
      {sign.data && <p role="status">Signature saved to <span className={pathClass}>{visibleSignatureText(sign.data)}</span>.</p>}
    </>
  );
}

function VerifyForm({ initial, bridge }: { initial: string; bridge: FileSignaturesBridge }) {
  const { pickFile } = useFilePicker();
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
    <>
      <p>Choose the original file and its detached OpenPGP signature.</p>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="font-medium">Signed file</p>
          <p className={pathClass}>{file ? visibleSignatureText(file) : 'No file selected'}</p>
        </div>
        <PillButton disabled={verify.isPending} onClick={() => void choose('file')}>Choose File…</PillButton>
      </div>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="font-medium">Detached signature</p>
          <p className={pathClass}>{signature ? visibleSignatureText(signature) : 'No signature selected'}</p>
        </div>
        <PillButton disabled={verify.isPending} onClick={() => void choose('signature')}>Choose Signature…</PillButton>
      </div>
      <PillButton
        className="self-end"
        variant="primary"
        disabled={!file || !signature || file === signature || verify.isPending}
        onClick={() => verify.mutate()}
      >
        {verify.isPending ? 'Verifying…' : 'Verify Signature'}
      </PillButton>
      {verify.error && <p role="alert">{cleanFsError(verify.error)}</p>}
      {verify.data && <p role="status" className="break-words">{signatureMessage(verify.data)}</p>}
    </>
  );
}

export function FileSignatureWindow({ params, windowId }: AppComponentProps) {
  const file = typeof params?.path === 'string' ? params.path : null;
  const operation = params?.operation;
  const bridge = getSignatureBridge();
  useWindowTitle(operation === 'sign' ? 'Sign File' : operation === 'verify' ? 'Verify Signature' : null);

  let body;
  if (!bridge || !file || (operation !== 'sign' && operation !== 'verify')) {
    body = <p>Choose a file in Files first.</p>;
  } else if (operation === 'sign') {
    body = <SignForm file={file} bridge={bridge} windowId={windowId} />;
  } else {
    body = <VerifyForm initial={file} bridge={bridge} />;
  }
  return (
    <ContentPane inset={false} className="h-full gap-4 overflow-y-auto p-4 text-sm">
      {body}
    </ContentPane>
  );
}

import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clipboard, Download, FileCheck2, FileSignature, RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from '@/components/ui/context-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useFilePicker } from '@/contexts/FilePickerContext';
import { useWindowActions } from '@/contexts/WindowManagerContext';
import { invalidateListings } from '@/hooks/useFileSystem';
import type { AppComponentProps } from '@/lib/apps';
import { getSignatureBridge, gpgKeyName, GPG_IMPORT_WARNING, GPG_REMOVE_WARNING, visibleSignatureText } from '@/lib/fileSignatures';
import { cleanFsError } from '@/lib/fs';
import { ContentPane, PillButton, StatusPill, ToolButton, Toolbar, ToolbarDivider } from '@/shared/appChrome';
import { toolIcon } from '@/shared/appChromeStyles';
import { NEW_GPG_KEY_APP_ID, SIGNATURE_WINDOW_APP_ID, type GpgImport, type GpgKey } from '@/shared/fileSignatures';

const KEYRING_QUERY = ['gpg-keyring'] as const;

type KeyAction =
  | { kind: 'choose-import' }
  | { kind: 'import'; file: string; digest: string }
  | { kind: 'export' | 'copy' | 'remove'; key: GpgKey }
  | { kind: 'sign' | 'verify' };

type Approval = { kind: 'import'; file: string; preview: GpgImport } | { kind: 'remove'; key: GpgKey };

export function GpgKeysWindow() {
  const bridge = getSignatureBridge()!;
  const client = useQueryClient();
  const { open } = useWindowActions();
  const { pickFile } = useFilePicker();
  const [approval, setApproval] = useState<Approval>();
  const keys = useQuery({ queryKey: KEYRING_QUERY, queryFn: () => bridge.keyring(), retry: false });
  const action = useMutation({
    mutationFn: async (task: KeyAction) => {
      switch (task.kind) {
        case 'choose-import': {
          const file = await pickFile({ title: 'Import OpenPGP Keys', confirmLabel: 'Review Keys' });
          if (file) {
            setApproval({ kind: 'import', file, preview: await bridge.prepareImport(file) });
          }
          return;
        }
        case 'import':
          await bridge.importKeys(task.file, task.digest);
          return 'Key file imported.';
        case 'export': {
          const file = await pickFile({
            title: 'Export Public Key', mode: 'save', confirmLabel: 'Export Key',
            currentName: `${task.key.fingerprint}.asc`,
          });
          if (!file) {
            return;
          }
          await bridge.exportKey(task.key.fingerprint, file);
          await invalidateListings(client, file);
          return `Public key saved to ${visibleSignatureText(file)}.`;
        }
        case 'copy':
          await navigator.clipboard.writeText(task.key.fingerprint);
          return 'Fingerprint copied.';
        case 'remove':
          await bridge.removeKey(task.key.fingerprint);
          return 'Key removed.';
        case 'sign':
        case 'verify': {
          const file = await pickFile({ title: task.kind === 'sign' ? 'Choose a File to Sign' : 'Choose a File or Signature' });
          if (file) {
            open(SIGNATURE_WINDOW_APP_ID, { path: file, operation: task.kind });
          }
          return;
        }
      }
    },
    onSettled: (_data, _error, task) => {
      if (task.kind === 'import' || task.kind === 'remove') {
        return client.invalidateQueries({ queryKey: KEYRING_QUERY });
      }
    },
  });
  const busy = action.isPending;
  const isRemoval = approval?.kind === 'remove';

  return (
    <ContentPane inset={false} className="h-full text-sm">
      <Toolbar aria-label="GPG Keys">
        <PillButton variant="primary" onClick={() => open(NEW_GPG_KEY_APP_ID)}>New Key</PillButton>
        <ToolButton label="Import keys" disabled={busy} onClick={() => action.mutate({ kind: 'choose-import' })}>
          <Upload {...toolIcon} />
        </ToolButton>
        <ToolButton label="Refresh keys" disabled={busy || keys.isFetching} onClick={() => void keys.refetch()}>
          <RefreshCw {...toolIcon} />
        </ToolButton>
        <ToolbarDivider />
        <ToolButton label="Sign File…" disabled={busy} onClick={() => action.mutate({ kind: 'sign' })}>
          <FileSignature {...toolIcon} />
        </ToolButton>
        <ToolButton label="Verify Signature…" disabled={busy} onClick={() => action.mutate({ kind: 'verify' })}>
          <FileCheck2 {...toolIcon} />
        </ToolButton>
      </Toolbar>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        {keys.isPending && <Skeleton className="h-20 w-full" />}
        {keys.error && <p role="alert" className="text-destructive">{cleanFsError(keys.error)}</p>}
        {keys.data?.length === 0 && (
          <div className="rounded-xl border border-dashed p-8 text-center">
            <h2 className="font-medium">No OpenPGP keys</h2>
            <p className="mt-2 text-muted-foreground">Create a signing key or import an existing key file.</p>
          </div>
        )}
        <ul aria-label="OpenPGP keys" className="divide-y divide-border/60">
          {keys.data?.map((key) => (
            <ContextMenu key={key.fingerprint}>
              <ContextMenuTrigger asChild>
                <li className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium">{gpgKeyName(key)}</p>
                    <p className="my-1 break-all font-mono text-xs text-muted-foreground">{key.fingerprint}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill>{key.hasSecret ? 'Personal key' : 'Public key'}</StatusPill>
                      {key.status !== 'active' && <StatusPill className="capitalize">{key.status}</StatusPill>}
                      {key.expiresAt !== null && key.status === 'active' && (
                        <span className="text-xs text-muted-foreground">Expires {new Date(key.expiresAt * 1000).toLocaleDateString()}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center">
                    <ToolButton label="Copy fingerprint" disabled={busy} onClick={() => action.mutate({ kind: 'copy', key })}>
                      <Clipboard {...toolIcon} />
                    </ToolButton>
                    <ToolButton label="Export public key" disabled={busy} onClick={() => action.mutate({ kind: 'export', key })}>
                      <Download {...toolIcon} />
                    </ToolButton>
                    <ToolButton label="Remove key" disabled={busy} onClick={() => setApproval({ kind: 'remove', key })}>
                      <Trash2 {...toolIcon} />
                    </ToolButton>
                  </div>
                </li>
              </ContextMenuTrigger>
              <ContextMenuContent>
                <ContextMenuItem disabled={busy} onSelect={() => action.mutate({ kind: 'copy', key })}>
                  <Clipboard /> Copy Fingerprint
                </ContextMenuItem>
                <ContextMenuItem disabled={busy} onSelect={() => action.mutate({ kind: 'export', key })}>
                  <Download /> Export Public Key…
                </ContextMenuItem>
                <ContextMenuItem disabled={busy} variant="destructive" onSelect={() => setApproval({ kind: 'remove', key })}>
                  <Trash2 /> Remove Key…
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </ul>
      </div>
      {action.error && <p role="alert" className="break-words px-4 pb-3 text-destructive">{cleanFsError(action.error)}</p>}
      {action.data && <p role="status" className="break-words px-4 pb-3 text-muted-foreground">{action.data}</p>}

      <AlertDialog open={!!approval} onOpenChange={(shown) => { if (!shown) { setApproval(undefined); } }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{isRemoval ? 'Remove this GPG key?' : 'Import OpenPGP keys?'}</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 break-words text-left">
                <p>{isRemoval ? GPG_REMOVE_WARNING : GPG_IMPORT_WARNING}</p>
                <ul className="max-h-48 space-y-2 overflow-auto">
                  {(isRemoval ? [approval.key] : approval?.preview.keys)?.map((key) => (
                    <li key={key.fingerprint}>
                      <p>{gpgKeyName(key)}{!isRemoval && key.hasSecret ? ' (private key data)' : ''}</p>
                      {!isRemoval && key.status !== 'active' && <p className="capitalize">{key.status} key</p>}
                      <p className="break-all font-mono text-xs">{key.fingerprint}</p>
                    </li>
                  ))}
                  {approval?.kind === 'import' && approval.preview.revocations.map((fingerprint) => (
                    <li key={`revocation-${fingerprint}`}>
                      <p>Revocation certificate</p>
                      <p className="break-all font-mono text-xs">{fingerprint}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant={isRemoval ? 'destructive' : 'default'} onClick={() => {
              if (isRemoval) {
                action.mutate(approval);
              } else if (approval) {
                action.mutate({ kind: 'import', file: approval.file, digest: approval.preview.digest });
              }
            }}>{isRemoval ? 'Remove Key' : 'Import Keys'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </ContentPane>
  );
}

export function NewGpgKeyWindow({ windowId }: AppComponentProps) {
  const bridge = getSignatureBridge()!;
  const client = useQueryClient();
  const { close } = useWindowActions();
  const create = useMutation({
    mutationFn: ({ name, email }: { name: string; email: string }) => bridge.createKey(name, email),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: KEYRING_QUERY });
      close(windowId);
    },
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!create.isPending) {
      const data = new FormData(event.currentTarget);
      create.mutate({ name: String(data.get('name')), email: String(data.get('email')) });
    }
  }

  return (
    <ContentPane inset={false} className="h-full overflow-auto p-4 text-sm">
      <form onSubmit={submit} className="flex flex-col gap-4" aria-label="New GPG key">
        <p>New keys can sign files and Git commits. They expire after two years. GnuPG asks for the passphrase separately.</p>
        <label className="grid gap-2 font-medium">
          Name
          <Input name="name" autoComplete="name" maxLength={100} required disabled={create.isPending} />
        </label>
        <label className="grid gap-2 font-medium">
          Email
          <Input name="email" type="email" autoComplete="email" maxLength={254} required disabled={create.isPending} />
        </label>
        {create.error && <p role="alert" className="break-words text-destructive">{cleanFsError(create.error)}</p>}
        <div className="flex justify-end gap-2">
          <PillButton onClick={() => close(windowId)} disabled={create.isPending}>Cancel</PillButton>
          <PillButton type="submit" variant="primary" disabled={create.isPending}>
            {create.isPending ? 'Waiting for GnuPG…' : 'Create Signing Key'}
          </PillButton>
        </div>
      </form>
    </ContentPane>
  );
}

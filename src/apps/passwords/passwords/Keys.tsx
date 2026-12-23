import { useMemo, useState, type FormEvent } from 'react';
import { CircleCheck, Copy, Download, FileKey, FileUp, Key, LoaderCircle, MoreHorizontal, Plus, Trash2 } from 'lucide-react';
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
import { Button } from '@/components/ui/button';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '@/components/ui/context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { EmptyState, ToolButton } from '@/shared/appChrome';
import { focusRing, listRowClass, toolIcon } from '@/shared/appChromeStyles';
import { fileTypes, pickFiles, pickSaveFile, writeFile } from '@/shared/fileHandles';
import { GPG_IMPORT_WARNING, GPG_REMOVE_WARNING, gpgKeyName, visibleSignatureText, type GpgImport, type GpgKey } from '@/shared/fileSignatures';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { settingsGroup } from '@/shared/settingsChromeStyles';
import { toast } from '@/shared/toast';
import {
  cleanGpgError,
  exportName,
  groupedFingerprint,
  keyExpiry,
  keyKind,
  keyStatus,
  matchesKey,
  openKeysWindow,
  splitUserId,
  useGpg,
  useKeyring,
} from './gpgKeys';

const ICON = '/icons/apps/passwords.png';
const KEY_TYPES = fileTypes([{ description: 'OpenPGP keys', extensions: ['.asc', '.gpg', '.pgp', '.key', '.pub'] }]);
// Grouped fingerprints wrap between their groups, never inside one.
const monoClass = 'font-mono text-xs break-words text-muted-foreground';

/** What can be done to a key, from its ⋯ menu and its right-click menu alike. */
interface KeyActions {
  exportPublic(key: GpgKey): void;
  copyFingerprint(key: GpgKey): void;
  /** Asks first. */
  remove(key: GpgKey): void;
}

function useKeyActions(onRemove: (key: GpgKey) => void): KeyActions {
  const gpg = useGpg();
  return useMemo(
    () => ({
      exportPublic: (key) => {
        if (!gpg) return;
        void (async () => {
          const target = await pickSaveFile({ suggestedName: exportName(key), types: KEY_TYPES, title: 'Export Public Key' });
          if (!target) return;
          await writeFile(target, await gpg.publicKey(key.fingerprint));
          toast('Public key exported', { body: target.name });
        })().catch((error: unknown) => toast('Couldn’t export the public key', { body: cleanGpgError(error), destructive: true }));
      },
      copyFingerprint: (key) =>
        void navigator.clipboard.writeText(key.fingerprint).then(
          () => toast('Fingerprint copied'),
          (error: unknown) => toast('Couldn’t copy the fingerprint', { body: cleanGpgError(error), destructive: true }),
        ),
      remove: onRemove,
    }),
    [gpg, onRemove],
  );
}

/** A key's menu items, for a DropdownMenu or a ContextMenu. */
function KeyMenuItems({ kind, keyItem, actions }: { kind: 'dropdown' | 'context'; keyItem: GpgKey; actions: KeyActions }) {
  const Item = kind === 'dropdown' ? DropdownMenuItem : ContextMenuItem;
  const Separator = kind === 'dropdown' ? DropdownMenuSeparator : ContextMenuSeparator;
  return (
    <>
      <Item onSelect={() => actions.exportPublic(keyItem)}>
        <Download className="size-4.5" strokeWidth={1.75} aria-hidden />
        Export Public Key…
      </Item>
      <Item onSelect={() => actions.copyFingerprint(keyItem)}>
        <Copy className="size-4.5" strokeWidth={1.75} aria-hidden />
        Copy Fingerprint
      </Item>
      <Separator />
      <Item variant="destructive" onSelect={() => actions.remove(keyItem)}>
        <Trash2 className="size-4.5" strokeWidth={1.75} aria-hidden />
        Delete Key…
      </Item>
    </>
  );
}

/** New Key… and Import Keys…: the Keys section's actions, beside Passwords' name or its search. */
export function KeysNewMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolButton label="New key" title="New key (Ctrl+N)">
          <Plus {...toolIcon} />
        </ToolButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => openKeysWindow('new-key')}>
          <Key className="size-4.5" strokeWidth={1.75} aria-hidden />
          New Key…
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openKeysWindow('import-keys')}>
          <FileUp className="size-4.5" strokeWidth={1.75} aria-hidden />
          Import Keys…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function KeyRow({ keyItem, active, onSelect, actions }: { keyItem: GpgKey; active: boolean; onSelect: () => void; actions: KeyActions }) {
  const { name, email } = splitUserId(keyItem.name);
  return (
    <li className="group relative">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <button
            type="button"
            data-fingerprint={keyItem.fingerprint}
            onClick={onSelect}
            onFocus={onSelect}
            aria-current={active ? 'true' : undefined}
            className={cn('flex w-full items-center gap-3 rounded-lg py-2 pr-10 pl-2 text-left', focusRing, listRowClass({ selected: active }))}
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06]">
              <Key className="size-4.5 text-ink-accent" strokeWidth={1.75} aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium">{name ? gpgKeyName({ ...keyItem, name }) : gpgKeyName(keyItem)}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {[email && visibleSignatureText(email), keyItem.hasSecret ? 'Secret key' : 'Public key', keyItem.status !== 'active' && keyStatus(keyItem)]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            </span>
          </button>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-56">
          <KeyMenuItems kind="context" keyItem={keyItem} actions={actions} />
        </ContextMenuContent>
      </ContextMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <ToolButton
            size="sm"
            label="Key actions"
            className="absolute top-1/2 right-1.5 -translate-y-1/2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
          >
            <MoreHorizontal {...toolIcon} />
          </ToolButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <KeyMenuItems kind="dropdown" keyItem={keyItem} actions={actions} />
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

function KeyDetail({ keyItem, actions }: { keyItem: GpgKey; actions: KeyActions }) {
  const { name, email } = splitUserId(keyItem.name);
  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-4 p-6">
      <div className="flex items-center gap-3">
        <span className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.06]">
          <Key className="size-6 text-ink-accent" strokeWidth={1.75} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-semibold">{name ? visibleSignatureText(name) : 'Unnamed key'}</h2>
          {email && <p className="truncate text-sm text-muted-foreground">{visibleSignatureText(email)}</p>}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ToolButton label="Key actions">
              <MoreHorizontal {...toolIcon} />
            </ToolButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <KeyMenuItems kind="dropdown" keyItem={keyItem} actions={actions} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <dl className={cn(settingsGroup, 'text-sm')}>
        <div className="flex items-start gap-2 px-4 py-2.5">
          <div className="min-w-0 flex-1">
            <dt className="text-xs text-muted-foreground">Fingerprint</dt>
            <dd className="font-mono text-sm break-words select-text">{groupedFingerprint(keyItem.fingerprint)}</dd>
          </div>
          <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label="Copy fingerprint" onClick={() => actions.copyFingerprint(keyItem)}>
            <Copy className="size-4.5" strokeWidth={1.75} />
          </Button>
        </div>
        <div className="px-4 py-2.5">
          <dt className="text-xs text-muted-foreground">Kind</dt>
          <dd>{keyKind(keyItem)}</dd>
        </div>
        <div className="px-4 py-2.5">
          <dt className="text-xs text-muted-foreground">Status</dt>
          <dd>{keyStatus(keyItem)}{keyItem.inactiveName && ' (its identity is no longer valid)'}</dd>
        </div>
        <div className="px-4 py-2.5">
          <dt className="text-xs text-muted-foreground">Expires</dt>
          <dd>{keyExpiry(keyItem)}</dd>
        </div>
      </dl>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => actions.exportPublic(keyItem)}>
          <Download className="size-4.5" strokeWidth={1.75} aria-hidden />
          Export Public Key…
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {keyItem.hasSecret
          ? 'Its secret half is in GnuPG’s keyring, protected by its own passphrase. Files signs with it, and Git can too.'
          : 'Only its public half is here: Files can check signatures made with it.'}
      </p>
    </div>
  );
}

function KeysSkeleton() {
  return (
    <div className="space-y-1 p-2">
      {Array.from({ length: 4 }, (_, i) => (
        <div key={i} className="flex items-center gap-3 px-2 py-2">
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-3.5 w-32" />
            <Skeleton className="h-3 w-20" />
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * The Keys section: GnuPG's keys, the one chosen beside them. Shown with
 * the vault unlocked (as a section of it) or locked (on its own), since the
 * vault's lock doesn't keep them.
 */
export function KeysPane({ search }: { search: string }) {
  const { data: keys, error, isLoading } = useKeyring();
  const gpg = useGpg();
  const [chosen, setChosen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<GpgKey | null>(null);
  const actions = useKeyActions(setRemoving);
  const shown = useMemo(() => (keys ?? []).filter((k) => matchesKey(k, search)), [keys, search]);
  const selected = shown.find((k) => k.fingerprint === chosen) ?? null;

  return (
    <>
      <section
        aria-label="Keys"
        className="relative flex min-w-0 flex-1 flex-col @2xl/passwords:w-72 @2xl/passwords:flex-none @2xl/passwords:after:absolute @2xl/passwords:after:inset-y-3 @2xl/passwords:after:right-0 @2xl/passwords:after:w-px @2xl/passwords:after:bg-border/70"
      >
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {isLoading ? (
            <KeysSkeleton />
          ) : error ? (
            <p role="alert" className="m-2 rounded-xl px-4 py-10 text-center text-sm text-destructive">{cleanGpgError(error)}</p>
          ) : shown.length === 0 ? (
            <div className="m-2 rounded-xl px-4 py-10 text-center">
              <p className="mx-auto max-w-xs text-sm text-muted-foreground">
                {search.trim() ? 'Nothing matches that.' : 'Your GnuPG keys appear here: the ones Files signs with and Git uses, and others’ public keys.'}
              </p>
              {!search.trim() && (
                <div className="mt-4 flex justify-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => openKeysWindow('new-key')}>
                    <Plus className="size-4.5" strokeWidth={1.75} aria-hidden />
                    New Key…
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => openKeysWindow('import-keys')}>
                    <FileUp className="size-4.5" strokeWidth={1.75} aria-hidden />
                    Import…
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <ul className="space-y-0.5">
              {shown.map((key) => (
                <KeyRow key={key.fingerprint} keyItem={key} active={key.fingerprint === selected?.fingerprint} onSelect={() => setChosen(key.fingerprint)} actions={actions} />
              ))}
            </ul>
          )}
        </div>
      </section>
      <main className="hidden min-w-0 flex-1 flex-col @2xl/passwords:flex">
        <div className="min-h-0 flex-1 overflow-y-auto">
          {selected ? (
            <KeyDetail keyItem={selected} actions={actions} />
          ) : (
            <EmptyState icon={Key} title={keys?.length === 1 ? '1 key' : `${keys?.length ?? 0} keys`} className="h-full">
              Kept by GnuPG, beside your passwords: locking Passwords doesn’t lock them.
            </EmptyState>
          )}
        </div>
      </main>

      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{removing ? gpgKeyName(removing) : ''}”?</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {GPG_REMOVE_WARNING}
              {removing && <span className={cn('mt-2 block', monoClass)}>{groupedFingerprint(removing.fingerprint)}</span>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                if (!removing || !gpg) return;
                const key = removing;
                gpg.removeKey(key.fingerprint).then(
                  () => toast('Key deleted', { body: gpgKeyName(key) }),
                  (error: unknown) => toast('Couldn’t delete the key', { body: cleanGpgError(error), destructive: true }),
                );
              }}
            >
              Delete Key
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** New Key, in a window of its own (`{ window: 'new-key' }`): a name and an address, and GnuPG asks for the passphrase. */
export function NewKeyWindow() {
  const gpg = useGpg();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = !!name.trim() && /^[^\s@<>]+@[^\s@<>]+$/.test(email.trim());

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!gpg || busy || !ready) return;
    setBusy(true);
    setError(null);
    gpg.createKey(name.trim(), email.trim()).then(
      () => {
        toast('Key created', { body: `${name.trim()} <${email.trim()}>` });
        window.close();
      },
      (err: unknown) => {
        setError(cleanGpgError(err));
        setBusy(false);
      },
    );
  };

  return (
    <form onSubmit={submit} className="contents">
      <PanelWindow
        icon={ICON}
        title="New Key"
        description="Make an OpenPGP key to sign files and Git commits with. GnuPG asks for a passphrase to protect it, in a window of its own."
        footer={
          <>
            <PanelButton type="button" onClick={() => window.close()} disabled={busy}>
              Cancel
            </PanelButton>
            <PanelButton variant="primary" type="submit" disabled={!gpg || busy || !ready}>
              {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
              {busy ? 'Creating…' : 'Create Key'}
            </PanelButton>
          </>
        }
      >
        <PanelGroup label="Who it’s for" note="Others see these in the key, and in what it signs. It lasts two years.">
          <PanelField id="gpg-name" label="Name">
            <Input id="gpg-name" autoFocus autoComplete="name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} disabled={busy} />
          </PanelField>
          <PanelField id="gpg-email" label="Email">
            <Input id="gpg-email" type="email" autoComplete="email" maxLength={254} value={email} onChange={(e) => setEmail(e.target.value)} disabled={busy} />
          </PanelField>
        </PanelGroup>
        {error && <PanelError>{error}</PanelError>}
      </PanelWindow>
    </form>
  );
}

type ImportStep =
  | { type: 'choose'; error?: string }
  | { type: 'review'; file: string; data: ArrayBuffer; preview: GpgImport; error?: string }
  | { type: 'done'; count: number };

/**
 * Import Keys, in a window of its own (`{ window: 'import-keys' }`): a key
 * file picked, every key in it shown, then imported once it's confirmed.
 * GnuPG reads the file in main; the app sees only what's in it.
 */
export function ImportKeysWindow() {
  const gpg = useGpg();
  const [step, setStep] = useState<ImportStep>({ type: 'choose' });
  const [busy, setBusy] = useState(false);

  const choose = async () => {
    if (!gpg) return;
    setBusy(true);
    try {
      const [handle] = await pickFiles({ title: 'Choose a Key File', types: KEY_TYPES, mode: 'read', confirmLabel: 'Choose' });
      if (!handle) return;
      const file = await handle.getFile();
      const data = await file.arrayBuffer();
      setStep({ type: 'review', file: file.name, data, preview: await gpg.previewKeyData(data) });
    } catch (error) {
      setStep({ type: 'choose', error: cleanGpgError(error) });
    } finally {
      setBusy(false);
    }
  };

  if (step.type === 'done') {
    return (
      <PanelWindow icon={ICON} title="Import Keys" footer={<PanelButton variant="primary" autoFocus onClick={() => window.close()}>Done</PanelButton>}>
        <EmptyState icon={CircleCheck} title="Imported" className="py-8">
          {step.count === 1 ? 'The key is in your keyring.' : `${step.count} keys and revocations are in your keyring.`}
        </EmptyState>
      </PanelWindow>
    );
  }

  if (step.type === 'review') {
    const { preview } = step;
    const secret = preview.keys.some((k) => k.hasSecret);
    const confirm = () => {
      if (!gpg) return;
      setBusy(true);
      gpg.importKeyData(step.data, preview.digest).then(
        () => {
          setBusy(false);
          setStep({ type: 'done', count: preview.keys.length + preview.revocations.length });
        },
        (error: unknown) => {
          setBusy(false);
          setStep({ ...step, error: cleanGpgError(error) });
        },
      );
    };
    return (
      <PanelWindow
        icon={ICON}
        title={`Import “${visibleSignatureText(step.file)}”`}
        description={`${GPG_IMPORT_WARNING}${secret ? ' It holds secret keys: GnuPG may ask for their passphrase.' : ''}`}
        footer={
          <>
            <PanelButton onClick={() => setStep({ type: 'choose' })} disabled={busy}>
              Back
            </PanelButton>
            <PanelButton variant="primary" onClick={confirm} disabled={busy} autoFocus>
              {busy && <LoaderCircle className="size-4 animate-spin" aria-hidden />}
              {preview.keys.length + preview.revocations.length === 1 ? 'Import Key' : 'Import Keys'}
            </PanelButton>
          </>
        }
      >
        {preview.keys.map((key) => (
          <PanelGroup key={key.fingerprint} heading={gpgKeyName(key)}>
            <PanelRow label="Fingerprint" detail={<span className={monoClass}>{groupedFingerprint(key.fingerprint)}</span>} />
            <PanelRow label="Kind" detail={key.hasSecret ? 'Secret and public key' : 'Public key'} />
            <PanelRow label="Status" detail={keyStatus(key)} />
            <PanelRow label="Expires" detail={keyExpiry(key)} />
          </PanelGroup>
        ))}
        {preview.revocations.map((fingerprint) => (
          <PanelGroup key={`rev-${fingerprint}`} heading="Revocation certificate">
            <PanelRow label="Revokes" detail={<span className={monoClass}>{groupedFingerprint(fingerprint)}</span>} />
          </PanelGroup>
        ))}
        {step.error && <PanelError>{step.error}</PanelError>}
      </PanelWindow>
    );
  }

  return (
    <PanelWindow
      icon={ICON}
      title="Import Keys"
      description="Add OpenPGP keys from a file: someone’s public key, to check what they sign, or a key of your own from another computer. You see what’s in it before anything changes."
      footer={
        <PanelButton variant="primary" onClick={() => void choose()} disabled={busy || !gpg} autoFocus>
          {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : <FileKey className="size-4.5" strokeWidth={1.75} aria-hidden />}
          Choose File…
        </PanelButton>
      }
    >
      <PanelNote>Key files usually end in .asc, .gpg, .pgp or .key.</PanelNote>
      {step.error && <PanelError>{step.error}</PanelError>}
    </PanelWindow>
  );
}

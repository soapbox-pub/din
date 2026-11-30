import { useState } from 'react';
import { Check } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { cleanFsError, getFsBridge, isValidEntryName } from '@/lib/fs';
import { cn } from '@/lib/utils';
import { useWindowTitle } from '@/sdk/react';
import { useParentLine } from '@/shared/childWindows';
import { FeatureInstallButton } from '@/shared/FeatureInstall';
import { windowLaunch } from '@/shared/launch';
import { PanelButton, PanelError, PanelField, PanelGroup, PanelWindow } from '@/shared/panelWindow';
import { settingsRowButton } from '@/shared/settingsChromeStyles';
import { useEscapeCloses } from '@/shared/useEscapeCloses';
import type { CompressMessage } from './childWindows';

const ARCHIVE_FORMATS = [
  { ext: '.zip', label: 'ZIP (.zip)', hint: 'Opens anywhere' },
  { ext: '.tar.gz', label: 'Tarball (.tar.gz)', hint: 'Keeps Linux permissions' },
  { ext: '.tar.xz', label: 'Tarball (.tar.xz)', hint: 'Smaller, slower' },
  { ext: '.tar.zst', label: 'Tarball (.tar.zst)', hint: 'Fast and small' },
];

/** The name a new archive of these starts with: the one item's, without its extensions, or "Archive". */
function defaultName(names: string[]): string {
  return names.length === 1 ? names[0].replace(/(\.[^.]+)+$/, '') || names[0] : 'Archive';
}

/**
 * Compress, in a window of its own (`{ window: 'compress', dir, names }`, on
 * its opener's line): the new archive's name and format; it makes the
 * archive in `dir` and tells the Files window that asked, which shows it
 * selected and can undo it.
 */
export function CompressWindow({ dir, names }: { dir: string; names: string[] }) {
  const line = useParentLine<CompressMessage, never>(windowLaunch().params);
  const [name, setName] = useState(() => defaultName(names));
  const [ext, setExt] = useState('.zip');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileName = `${name.trim()}${ext}`;
  const valid = name.trim() !== '' && isValidEntryName(fileName);
  const count = names.length === 1 ? `“${names[0]}”` : `${names.length} Items`;
  useWindowTitle(`Compress ${count}`);
  useEscapeCloses(!pending);

  const submit = () => {
    if (!valid || pending) return;
    setPending(true);
    setError(null);
    getFsBridge()!
      .compress(dir, names, fileName)
      .then(
        (path) => {
          line.post({ type: 'compressed', path });
          window.close();
        },
        (err: unknown) => {
          setError(cleanFsError(err));
          setPending(false);
        },
      );
  };

  return (
    <PanelWindow
      title={`Compress ${count}`}
      icon="/icons/apps/file-browser.png"
      footer={
        <>
          <PanelButton onClick={() => window.close()} disabled={pending}>
            Cancel
          </PanelButton>
          <PanelButton variant="primary" type="submit" form="files-compress" disabled={!valid || pending}>
            {pending ? 'Compressing…' : 'Create'}
          </PanelButton>
        </>
      }
    >
      <form
        id="files-compress"
        className="contents"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <PanelGroup label="Archive">
          <PanelField id="files-archive-name" label="Archive name" hint={`Made in ${dir}`}>
            <div className="flex items-center gap-2">
              <Input
                id="files-archive-name"
                value={name}
                onChange={(e) => setName(e.target.value)}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                spellCheck={false}
                autoComplete="off"
                disabled={pending}
                className="min-w-0 flex-1"
              />
              <span className="shrink-0 font-mono text-sm text-muted-foreground">{ext}</span>
            </div>
          </PanelField>
        </PanelGroup>
        <PanelGroup heading="Format">
          <div role="radiogroup" aria-label="Format" className="contents">
            {ARCHIVE_FORMATS.map((f) => (
              <button
                key={f.ext}
                type="button"
                role="radio"
                aria-checked={ext === f.ext}
                disabled={pending}
                onClick={() => setExt(f.ext)}
                className={cn(settingsRowButton, 'min-h-12')}
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-foreground">{f.label}</span>
                  <span className="block text-xs text-muted-foreground">{f.hint}</span>
                </span>
                <Check className={cn('size-4.5 shrink-0 text-ink-accent', ext !== f.ext && 'invisible')} strokeWidth={1.75} aria-hidden />
              </button>
            ))}
          </div>
        </PanelGroup>
        {error && <PanelError>{error}</PanelError>}
        {error && <FeatureInstallButton feature="archives" />}
      </form>
    </PanelWindow>
  );
}

import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Files } from 'lucide-react';
import { cleanFsError, formatBytes, getFsBridge, isKnownTime, joinPath, parentPath } from '@/lib/fs';
import type { FsDetails } from '@/lib/fs';
import { typeLabel } from '@/lib/fileTypes';
import { useDiskUsage, useFsDetails } from '@/hooks/useFileSystem';
import { useWindowTitle } from '@/sdk/react';
import { FileIcon } from '@/shared/FileIcon';
import { PanelButton, PanelError, PanelGroup, PanelHero, PanelNote, PanelRow, PanelWindow } from '@/shared/panelWindow';
import { useEscapeCloses } from '@/shared/useEscapeCloses';

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'medium' });

const ICON = '/icons/apps/file-browser.png';

const baseName = (path: string) => (path === '/' ? '/' : path.slice(path.lastIndexOf('/') + 1) || path);

/** One fact about the item: what it is, and what it says, at the row's end. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <PanelRow label={label} className="min-h-11">
      <span className="max-w-[65%] text-right text-sm break-words text-muted-foreground select-text">{children}</span>
    </PanelRow>
  );
}

const WHO = [
  { label: 'Owner', shift: 6 },
  { label: 'Group', shift: 3 },
  { label: 'Others', shift: 0 },
];
const ACCESS = [
  { label: 'Read', bit: 4 },
  { label: 'Write', bit: 2 },
  { label: 'Run', folderLabel: 'Open', bit: 1 },
];

/**
 * Properties, in a window of its own (opened with `{ window: 'properties',
 * dir, names }`), as Finder's Get Info: one item's icon, name and kind, then
 * what it is, where, when, whose, and who may do what with it (which its
 * owner can change here); for several, their totals. Each set of items has
 * a window of its own, so two can be compared side by side.
 */
export function PropertiesWindow({ dir, names }: { dir: string; names: string[] }) {
  const path = names.length === 1 ? joinPath(dir, names[0]) : names.length === 0 ? dir : null;
  useWindowTitle(path ? `${baseName(path)} Properties` : `${names.length} Items Properties`);
  useEscapeCloses();
  return (
    <PanelWindow
      title={path ? `${baseName(path)} Properties` : 'Properties'}
      icon={ICON}
      footer={
        <PanelButton variant="primary" onClick={() => window.close()} autoFocus>
          Done
        </PanelButton>
      }
    >
      {path ? <SingleProperties path={path} /> : <MultiProperties dir={dir} names={names} />}
    </PanelWindow>
  );
}

function SizeFact({ path, details }: { path: string; details: FsDetails }) {
  const usage = useDiskUsage(details.kind === 'directory' ? path : null);
  return (
    <Fact label="Size">
      {details.kind === 'directory'
        ? usage.data
          ? `${(usage.data.files + usage.data.dirs).toLocaleString()} items, ${formatBytes(usage.data.bytes)}${usage.data.truncated ? ' (or more)' : ''}`
          : usage.isError
            ? '—'
            : 'Counting…'
        : `${formatBytes(details.size)} (${details.size.toLocaleString()} bytes)`}
    </Fact>
  );
}

function SingleProperties({ path }: { path: string }) {
  const queryClient = useQueryClient();
  const details = useFsDetails(path);
  const d = details.data;
  const [chmodError, setChmodError] = useState<string | null>(null);
  const name = baseName(path);

  if (details.isLoading) return <PanelNote>Loading…</PanelNote>;
  if (details.isError || !d) return <PanelError>Couldn’t read this: {cleanFsError(details.error)}</PanelError>;

  const setMode = async (mode: number) => {
    setChmodError(null);
    try {
      await getFsBridge()!.chmod(path, mode);
    } catch (error) {
      setChmodError(cleanFsError(error));
    }
    void queryClient.invalidateQueries({ queryKey: ['fs', 'details', path] });
  };

  return (
    <>
      <PanelHero
        icon={<FileIcon path={path} name={name} kind={d.kind} size={d.size} mtimeMs={d.mtimeMs} symlink={d.symlink} px={80} />}
        title={<span className="select-text">{name}</span>}
        subtitle={typeLabel(name, d.kind)}
      />

      <PanelGroup label="General">
        <SizeFact path={path} details={d} />
        <Fact label="Location">{parentPath(path)}</Fact>
        {d.symlink && <Fact label="Link to">{d.linkTarget ?? 'Unknown'}</Fact>}
        {d.trashOrigin && <Fact label="Came from">{d.trashOrigin.path}</Fact>}
        {d.trashOrigin?.deletedAt && <Fact label="Trashed">{DATE_FORMAT.format(new Date(d.trashOrigin.deletedAt))}</Fact>}
        {d.free !== null && d.total !== null && (
          <Fact label="Free space">
            {formatBytes(d.free)} of {formatBytes(d.total)}
          </Fact>
        )}
      </PanelGroup>

      <PanelGroup label="Dates">
        <Fact label="Modified">{isKnownTime(d.mtimeMs) ? DATE_FORMAT.format(d.mtimeMs) : '—'}</Fact>
        <Fact label="Accessed">{isKnownTime(d.atimeMs) ? DATE_FORMAT.format(d.atimeMs) : '—'}</Fact>
        {d.birthtimeMs !== null && <Fact label="Created">{isKnownTime(d.birthtimeMs) ? DATE_FORMAT.format(d.birthtimeMs) : '—'}</Fact>}
      </PanelGroup>

      <PanelGroup
        heading="Sharing & Permissions"
        note={!d.isOwner ? `Only its owner (${d.owner}) can change these.` : undefined}
      >
        <Fact label="Owner">
          {d.owner} · group {d.group}
        </Fact>
        {WHO.map((w) => (
          <PanelRow key={w.shift} label={w.label} className="min-h-11">
            <div className="flex items-center gap-4">
              {ACCESS.map((a) => {
                const bit = a.bit << w.shift;
                const label = d.kind === 'directory' && a.folderLabel ? a.folderLabel : a.label;
                return (
                  <label key={a.bit} className="flex items-center gap-1.5 text-sm text-foreground">
                    <input
                      type="checkbox"
                      aria-label={`${w.label} ${label}`}
                      checked={(d.mode & bit) !== 0}
                      disabled={!d.isOwner}
                      onChange={(e) => void setMode(e.target.checked ? d.mode | bit : d.mode & ~bit)}
                      className="size-4 accent-primary disabled:opacity-50"
                    />
                    {label}
                  </label>
                );
              })}
            </div>
          </PanelRow>
        ))}
        <Fact label="Mode">
          <span className="font-mono">{d.mode.toString(8).padStart(4, '0')}</span>
        </Fact>
      </PanelGroup>
      {chmodError && <PanelError onDismiss={() => setChmodError(null)}>{chmodError}</PanelError>}
    </>
  );
}

function MultiProperties({ dir, names }: { dir: string; names: string[] }) {
  // What they are, from one listing of their folder.
  const listing = useQuery({
    queryKey: ['fs', 'properties-entries', dir, names],
    queryFn: async () => {
      const wanted = new Set(names);
      return (await getFsBridge()!.readdir(dir)).entries.filter((e) => wanted.has(e.name));
    },
    retry: false,
  });
  const entries = listing.data ?? [];
  const folders = entries.filter((e) => e.kind === 'directory');
  const fileBytes = entries.reduce((sum, e) => sum + (e.kind === 'file' ? (e.size ?? 0) : 0), 0);
  const usage = useQuery({
    queryKey: ['fs', 'du-many', dir, folders.map((f) => f.name)],
    queryFn: async () => {
      const results = await Promise.all(folders.map((f) => getFsBridge()!.du(joinPath(dir, f.name))));
      return results.reduce(
        (acc, r) => ({ items: acc.items + r.files + r.dirs, bytes: acc.bytes + r.bytes, truncated: acc.truncated || r.truncated }),
        { items: 0, bytes: 0, truncated: false },
      );
    },
    enabled: folders.length > 0,
    retry: false,
  });

  return (
    <>
      <PanelHero icon={<Files className="text-ink-accent" strokeWidth={1.5} aria-hidden />} title={`${names.length.toLocaleString()} Items`} subtitle={baseName(dir)} />
      {listing.isError ? (
        <PanelError>Couldn’t read them: {cleanFsError(listing.error)}</PanelError>
      ) : (
        <PanelGroup label="Totals">
          <Fact label="Selected">
            {names.length.toLocaleString()} items
            {folders.length > 0 && ` (${folders.length} folder${folders.length === 1 ? '' : 's'})`}
          </Fact>
          <Fact label="Total size">
            {listing.isLoading
              ? 'Counting…'
              : folders.length === 0
                ? formatBytes(fileBytes)
                : usage.data
                  ? `${formatBytes(fileBytes + usage.data.bytes)}${usage.data.truncated ? ' (or more)' : ''}, ${(entries.length - folders.length + usage.data.items).toLocaleString()} files and folders inside`
                  : usage.isError
                    ? '—'
                    : 'Counting…'}
          </Fact>
          <Fact label="Location">{dir}</Fact>
        </PanelGroup>
      )}
    </>
  );
}

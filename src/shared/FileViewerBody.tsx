import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileArchive, Folder } from 'lucide-react';
import { cleanFsError, fileUrl, formatBytes, getFsBridge } from '@/lib/fs';
import {
  fileCategory,
  isCursorTheme,
  isExtractable,
  isPlayableAudio,
  isPlayableVideo,
  isViewableImage,
  isViewableModel,
  typeLabel,
} from '@/lib/fileTypes';
import { useFileContent } from '@/hooks/useFileSystem';
import { Skeleton } from '@/components/ui/skeleton';
import { FeatureInstallButton } from '@/shared/FeatureInstall';
import { FileIcon } from '@/shared/FileIcon';
import { IsolatedFileView, type IsolatedKind } from '@/shared/IsolatedFileView';
import { decodeText, encodeText, isUtf16, type TextEncoding } from '@/shared/textEncoding';

/** Cap for text reads; bigger files show read-only, truncated. */
const TEXT_MAX_BYTES = 1024 * 1024;
/** Never render more text than this (keeps the DOM responsive). */
const TEXT_MAX_CHARS = 512 * 1024;

/** The cursor converter is big: it's loaded the first time a cursor theme is shown. */
const CursorThemeView = lazy(() => import('@/shared/CursorThemeView').then((m) => ({ default: m.CursorThemeView })));

export interface FileViewerBodyProps {
  path: string;
  /** Size and mtime from the listing, when known (for thumbnails, headers). */
  size?: number | null;
  mtimeMs?: number | null;
  /** Let text files be edited and saved (Ctrl+S). */
  editable?: boolean;
  /** Reports unsaved changes in the text editor. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Extract an archive being shown. */
  onExtract?: () => void;
  /** Install a cursor theme being shown and make it the pointer. */
  onUseCursor?: () => Promise<void>;
}

/**
 * What a file looks like inside: the picture, the video, the song, the
 * PDF, the 3D model, the text, the archive's listing, the cursor theme's cursors. Shared by the Preview window and Files'
 * Quick Look (Space).
 */
export function FileViewerBody({
  path,
  size = null,
  mtimeMs = null,
  editable,
  onDirtyChange,
  onExtract,
  onUseCursor,
}: FileViewerBodyProps) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const category = fileCategory(name, 'file');
  const base = useFileUrl(isViewableImage(name) || isPlayableVideo(name) || isPlayableAudio(name) || category === 'pdf' || isViewableModel(name) ? path : null);
  // Bust Chromium's media cache when the file changes under the same name.
  // Views are keyed by the file, not the version, so a changed file reloads
  // where it was (the page, the zoom, the time) rather than starting over.
  const url = base && `${base}${mtimeMs ? `?v=${Math.floor(mtimeMs)}` : ''}`;

  // What decodes the file runs in the file viewer's sandboxed frame, never
  // here (IsolatedFileView). One frame, told each file in turn, so stepping
  // through a folder doesn't load it again.
  const isolated: IsolatedKind | null = isViewableImage(name)
    ? 'image'
    : isPlayableVideo(name)
      ? 'video'
      : isPlayableAudio(name)
        ? 'audio'
        : category === 'pdf'
          ? 'pdf'
          : isViewableModel(name)
            ? 'model'
            : null;
  if (isolated === 'audio') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-6 p-6">
        <FileIcon path={path} name={name} kind="file" size={size} mtimeMs={mtimeMs} px={96} />
        <p className="max-w-full truncate text-lg font-medium text-foreground">{name}</p>
        {url && base && <IsolatedFileView kind="audio" url={url} name={name} viewKey={base} className="h-16 w-full max-w-md" />}
      </div>
    );
  }
  if (isolated) {
    if (!url || !base) return isolated === 'video' ? <div className="h-full bg-black" /> : null;
    return <IsolatedFileView kind={isolated} url={url} name={name} viewKey={base} />;
  }
  if (isCursorTheme(name)) {
    return (
      <Suspense fallback={null}>
        <CursorThemeView key={path} path={path} mtimeMs={mtimeMs} onUse={onUseCursor} />
      </Suspense>
    );
  }
  if (isExtractable(name)) return <ArchiveView path={path} mtimeMs={mtimeMs} onExtract={onExtract} />;
  if (category === 'document' || category === 'disk' || category === 'model' || category === 'program' || category === 'image' || category === 'video') {
    return <NoPreview path={path} name={name} size={size} mtimeMs={mtimeMs} />;
  }
  return (
    <TextView
      path={path}
      name={name}
      size={size}
      mtimeMs={mtimeMs}
      editable={editable}
      onDirtyChange={onDirtyChange}
    />
  );
}

/** A URL to load the file at `path` from, once there is one (fileUrl). */
function useFileUrl(path: string | null): string | null {
  const [got, setGot] = useState<{ path: string; url: string } | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    // A file that can't be reached gets a URL that fails, so the view says so.
    fileUrl(path).then((url) => live && setGot({ path, url }), () => live && setGot({ path, url: 'din-file://invalid/' }));
    return () => {
      live = false;
    };
  }, [path]);
  return got && got.path === path ? got.url : null;
}

function ArchiveView({ path, mtimeMs, onExtract }: { path: string; mtimeMs: number | null; onExtract?: () => void }) {
  const listing = useQuery({
    queryKey: ['fs', 'listArchive', path, mtimeMs],
    queryFn: () => getFsBridge()!.listArchive(path),
    enabled: getFsBridge() !== undefined,
    retry: false,
    // A new version of the archive replaces the old listing, not a skeleton.
    placeholderData: (previous, query) => (query?.queryKey[2] === path ? previous : undefined),
  });

  return (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 items-center gap-3 border-b border-border/60 px-4 py-3">
        <FileArchive className="size-8 shrink-0 text-warning" strokeWidth={1.5} aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-foreground">
            {path.slice(path.lastIndexOf('/') + 1)}
          </p>
          <p className="text-xs text-muted-foreground">
            {listing.data
              ? `${listing.data.total.toLocaleString()} item${listing.data.total === 1 ? '' : 's'} inside`
              : listing.isError
                ? 'Can’t read this archive'
                : 'Reading…'}
          </p>
        </div>
        {onExtract && (
          <button
            type="button"
            onClick={onExtract}
            className="h-8 shrink-0 rounded-md bg-pigment clay-pigment px-3 text-sm font-medium text-primary-foreground hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Extract Here
          </button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {listing.isLoading ? (
          <TextSkeleton />
        ) : listing.isError ? (
          <div className="flex flex-col items-start gap-3 p-4">
            <p className="text-sm text-muted-foreground">{cleanFsError(listing.error)}</p>
            <FeatureInstallButton feature="archives" onInstalled={() => void listing.refetch()} />
          </div>
        ) : (
          <ul>
            {listing.data!.entries.map((entry, i) => {
              const dir = entry.endsWith('/');
              const label = dir ? entry.slice(0, -1) : entry;
              return (
                <li key={i} className="flex items-center gap-2 px-4 py-0.5 font-mono text-xs text-foreground/90">
                  {dir ? (
                    <Folder className="size-3.5 shrink-0 text-ink-accent" aria-hidden />
                  ) : (
                    <span className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">{label}</span>
                </li>
              );
            })}
            {listing.data!.total > listing.data!.entries.length && (
              <li className="px-4 py-1 text-xs text-muted-foreground">
                …and {(listing.data!.total - listing.data!.entries.length).toLocaleString()} more
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}

function NoPreview({
  path,
  name,
  size,
  mtimeMs,
}: {
  path: string;
  name: string;
  size: number | null;
  mtimeMs: number | null;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <FileIcon path={path} name={name} kind="file" size={size} mtimeMs={mtimeMs} px={96} thumbnail={false} />
      <p className="max-w-full truncate text-base font-medium text-foreground">{name}</p>
      <p className="text-sm text-muted-foreground">
        {typeLabel(name, 'file')}
        {size !== null && ` · ${formatBytes(size)}`}
      </p>
      <p className="text-sm text-muted-foreground">There’s no preview for this kind of file.</p>
    </div>
  );
}

function TextView({
  path,
  name,
  size,
  mtimeMs,
  editable,
  onDirtyChange,
}: {
  path: string;
  name: string;
  size: number | null;
  mtimeMs: number | null;
  editable?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const content = useFileContent(path, TEXT_MAX_BYTES);
  // Read it again when it changes on disk; the editor decides what to do
  // with the new text.
  const queryClient = useQueryClient();
  const seen = useRef({ path, mtimeMs });
  useEffect(() => {
    const before = seen.current;
    seen.current = { path, mtimeMs };
    if (before.path !== path || before.mtimeMs === mtimeMs || before.mtimeMs === null) return;
    void queryClient.invalidateQueries({ queryKey: ['fs', 'readFile', path] });
  }, [path, mtimeMs, queryClient]);

  const text = useMemo(() => {
    if (!content.data) return null;
    const bytes = content.data.data;
    // A null byte near the start: it's binary (unless it's UTF-16, as Windows writes).
    if (!isUtf16(bytes) && bytes.subarray(0, Math.min(bytes.length, 8192)).includes(0)) return null;
    const decoded = decodeText(bytes);
    return { ...decoded, text: decoded.text.slice(0, TEXT_MAX_CHARS) };
  }, [content.data]);

  if (content.isLoading) return <TextSkeleton />;
  if (content.isError) {
    return (
      <p className="p-4 text-sm text-muted-foreground">
        Couldn’t read this file: {cleanFsError(content.error)}
      </p>
    );
  }
  if (text === null) return <NoPreview path={path} name={name} size={size} mtimeMs={mtimeMs} />;

  const truncated = content.data!.truncated || text.text.length >= TEXT_MAX_CHARS;
  if (editable && !truncated) {
    return <TextEditor key={path} path={path} initial={text.text} encoding={text.encoding} onDirtyChange={onDirtyChange} />;
  }
  return (
    <div className="h-full overflow-auto">
      {truncated && (
        <p className="border-b border-border/60 bg-warning/10 px-4 py-1.5 text-xs text-warning">
          This file is too big to show in full - here’s the beginning.
        </p>
      )}
      <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed text-foreground/90 select-text">
        {text.text}
      </pre>
    </div>
  );
}

/** A plain text editor: Ctrl+S saves. */
function TextEditor({
  path,
  initial,
  encoding,
  onDirtyChange,
}: {
  path: string;
  initial: string;
  /** The file's encoding, which saving keeps. */
  encoding: TextEncoding;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(initial);
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // The file's text on disk, when it changed there under unsaved edits.
  const [changed, setChanged] = useState<string | null>(null);
  const dirty = value !== saved;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<[number, number]>([0, 0]);
  const scrolled = useRef(0);

  // A new version on disk: taken quietly when nothing here is unsaved (the
  // caret kept), offered when something is.
  const [lastInitial, setLastInitial] = useState(initial);
  const [reloads, setReloads] = useState(0);
  if (initial !== lastInitial) {
    setLastInitial(initial);
    if (initial === saved) {
      setChanged(null);
    } else if (value === saved) {
      setSaved(initial);
      setValue(initial);
      setChanged(null);
      setReloads((n) => n + 1);
    } else {
      setChanged(initial);
    }
  }
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || reloads === 0) return;
    const [start, end] = selection.current;
    el.setSelectionRange(Math.min(start, el.value.length), Math.min(end, el.value.length));
    el.scrollTop = scrolled.current;
  }, [reloads]);

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setStatus(null);
    const contents = value;
    try {
      await getFsBridge()!.writeFile(path, encodeText(contents, encoding));
      setSaved(contents);
      setChanged(null);
      setStatus('Saved');
      void queryClient.invalidateQueries({ queryKey: ['fs', 'readFile', path] });
    } catch (error) {
      setStatus(`Couldn’t save: ${cleanFsError(error)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex h-full flex-col">
      {changed !== null && (
        <div role="alert" className="flex shrink-0 items-center gap-3 border-b border-border/60 bg-warning/10 px-3 py-1.5 text-xs text-foreground">
          <span className="min-w-0 flex-1">This file was changed by another app. Your edits aren’t saved.</span>
          <button
            type="button"
            onClick={() => setChanged(null)}
            className="h-7 rounded-full px-3 font-medium hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            Keep My Edits
          </button>
          <button
            type="button"
            onClick={() => {
              setSaved(changed);
              setValue(changed);
              setChanged(null);
              setStatus(null);
            }}
            className="h-7 rounded-full px-3 font-medium hover:bg-foreground/[0.07] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            Revert to Saved
          </button>
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={value}
        onScroll={(e) => {
          scrolled.current = e.currentTarget.scrollTop;
        }}
        onSelect={(e) => {
          selection.current = [e.currentTarget.selectionStart, e.currentTarget.selectionEnd];
        }}
        onChange={(e) => {
          setValue(e.target.value);
          setStatus(null);
        }}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
            e.preventDefault();
            e.stopPropagation();
            void save();
          } else if (e.key === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
            // Tab indents, as in any text editor.
            e.preventDefault();
            const el = e.currentTarget;
            el.setRangeText('\t', el.selectionStart, el.selectionEnd, 'end');
            setValue(el.value);
          }
        }}
        spellCheck={false}
        aria-label="File contents"
        className="min-h-0 flex-1 resize-none bg-transparent p-4 font-mono text-sm leading-relaxed text-foreground outline-none [tab-size:4]"
      />
      <div className="flex shrink-0 items-center gap-3 border-t border-border/60 bg-background/50 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate" role="status">
          {status ?? (dirty ? 'Edited' : '')}
        </span>
        <span className="hidden sm:inline">Ctrl+S to save</span>
        <button
          type="button"
          disabled={!dirty || saving}
          onClick={() => void save()}
          className="h-7 rounded-md bg-pigment clay-pigment px-3 font-medium text-primary-foreground hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
}

function TextSkeleton() {
  return (
    <div className="space-y-2 p-4" aria-hidden>
      <Skeleton className="h-4 w-3/4 bg-foreground/10" />
      <Skeleton className="h-4 w-full bg-foreground/10" />
      <Skeleton className="h-4 w-2/3 bg-foreground/10" />
    </div>
  );
}

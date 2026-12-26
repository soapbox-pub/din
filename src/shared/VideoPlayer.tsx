import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  AudioLines, Captions, FastForward, Gauge, Loader2, Maximize, Minimize, Pause, PictureInPicture2, Play, Repeat,
  RotateCcw, RotateCw, Settings, Type, Volume1, Volume2, VolumeX,
} from 'lucide-react';
import {
  ContextMenu, ContextMenuCheckboxItem, ContextMenuContent, ContextMenuItem, ContextMenuRadioGroup, ContextMenuRadioItem,
  ContextMenuSeparator, ContextMenuShortcut, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import type { ViewerAudioTrack, ViewerMedia, ViewerSubtitleTrack } from '@/shared/IsolatedFileView';

/**
 * Din's video player, in the file viewer's sandboxed frame (it decodes the
 * file, so it runs nowhere else): its own controls, which hide while it
 * plays, a right-click menu with what its buttons do, subtitles and
 * soundtracks, speed, loop, picture in picture, full screen and the keys
 * every player has.
 *
 * What the file holds comes from main (`media`, electron/media-transcode.mts),
 * since a <video> shows none of a Matroska file's subtitles and only its
 * first soundtrack. A soundtrack Chromium can't decode (AC-3, E-AC-3,
 * DTS…), or one other than the first, plays from a stream main converts
 * (`?transcode=<seconds>&audio=<n>`): a stream can't seek, so seeking loads
 * it again from there; its timestamps are the file's own. Subtitles are
 * converted to WebVTT by main, fetched by the app (this frame can't reach
 * din-file: URLs but as a media element's source) and drawn here above the
 * controls, from the track's cues.
 */

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const SUBTITLE_SIZES = [
  { value: 'small', label: 'Small', scale: 0.8 },
  { value: 'medium', label: 'Medium', scale: 1 },
  { value: 'large', label: 'Large', scale: 1.3 },
] as const;
type SubtitleSize = (typeof SUBTITLE_SIZES)[number]['value'];
/** The controls hide after this long without the pointer moving, while it plays. */
const IDLE_MS = 2500;
/** Seeks a converted stream waits for, so dragging or rewinding loads it once. */
const RESTREAM_MS = 150;

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const languages = (() => {
  try {
    return new Intl.DisplayNames([navigator.language, 'en'], { type: 'language' });
  } catch {
    return null;
  }
})();

function languageName(code: string | null): string | null {
  if (!code) return null;
  try {
    return languages?.of(code) ?? code;
  } catch {
    return code;
  }
}

const CHANNELS: Record<number, string> = { 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' };
const CODECS: Record<string, string> = {
  aac: 'AAC', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', truehd: 'Dolby TrueHD', dts: 'DTS',
  opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', mp3: 'MP3', alac: 'ALAC',
};

function audioLabel(track: ViewerAudioTrack, count: number): string {
  const parts = [languageName(track.language) ?? (count > 1 ? `Track ${track.index + 1}` : 'Soundtrack')];
  if (track.title && track.title !== parts[0]) parts.push(track.title);
  const channels = track.channels ? CHANNELS[track.channels] ?? `${track.channels} channels` : null;
  const codec = CODECS[track.codec] ?? (track.codec ? track.codec.toUpperCase() : null);
  const details = [channels, codec].filter(Boolean).join(' ');
  return details ? `${parts.join(' · ')} (${details})` : parts.join(' · ');
}

function subtitleLabel(track: ViewerSubtitleTrack, index: number): string {
  const language = languageName(track.language);
  const parts = [language ?? (track.id.startsWith('f:') ? track.title ?? 'File' : `Track ${index + 1}`)];
  if (track.title && track.title !== track.language && track.title !== parts[0]) parts.push(track.title);
  if (track.forced) parts.push('Forced');
  return parts.join(' · ');
}

/** The subtitle track to show at first: the file's default one, if it marks one. */
function initialSubtitle(media: ViewerMedia | null): string | null {
  return media?.subtitles.find((s) => s.default)?.id ?? null;
}

// ---- menus ----------------------------------------------------------------

/** A menu's entries, drawn by the settings and subtitles menus and the right-click menu alike. */
type Entry =
  | { kind: 'item'; label: string; icon?: ReactNode; shortcut?: string; disabled?: boolean; onSelect: () => void }
  | { kind: 'check'; label: string; icon?: ReactNode; checked: boolean; onChange: (checked: boolean) => void }
  | { kind: 'choice'; label: string; icon?: ReactNode; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }
  | { kind: 'radio'; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }
  | { kind: 'separator' };

interface MenuKit {
  Item: ComponentType<{ onSelect?: (event: Event) => void; disabled?: boolean; children?: ReactNode }>;
  CheckboxItem: ComponentType<{ checked?: boolean; onCheckedChange?: (checked: boolean) => void; children?: ReactNode }>;
  RadioGroup: ComponentType<{ value?: string; onValueChange?: (value: string) => void; children?: ReactNode }>;
  RadioItem: ComponentType<{ value: string; children?: ReactNode }>;
  Sub: ComponentType<{ children?: ReactNode }>;
  SubTrigger: ComponentType<{ children?: ReactNode }>;
  SubContent: ComponentType<{ className?: string; children?: ReactNode }>;
  Separator: ComponentType<object>;
  Shortcut: ComponentType<{ children?: ReactNode }>;
}

const CONTEXT_KIT: MenuKit = {
  Item: ContextMenuItem, CheckboxItem: ContextMenuCheckboxItem, RadioGroup: ContextMenuRadioGroup, RadioItem: ContextMenuRadioItem,
  Sub: ContextMenuSub, SubTrigger: ContextMenuSubTrigger, SubContent: ContextMenuSubContent, Separator: ContextMenuSeparator,
  Shortcut: ContextMenuShortcut,
};

const DROPDOWN_KIT: MenuKit = {
  Item: DropdownMenuItem, CheckboxItem: DropdownMenuCheckboxItem, RadioGroup: DropdownMenuRadioGroup, RadioItem: DropdownMenuRadioItem,
  Sub: DropdownMenuSub, SubTrigger: DropdownMenuSubTrigger, SubContent: DropdownMenuSubContent, Separator: DropdownMenuSeparator,
  Shortcut: DropdownMenuShortcut,
};

function MenuEntries({ entries, kit }: { entries: Entry[]; kit: MenuKit }) {
  const { Item, CheckboxItem, RadioGroup, RadioItem, Sub, SubTrigger, SubContent, Separator, Shortcut } = kit;
  return entries.map((entry, i) => {
    switch (entry.kind) {
      case 'separator':
        return <Separator key={i} />;
      case 'item':
        return (
          <Item key={i} disabled={entry.disabled} onSelect={entry.onSelect}>
            {entry.icon}
            {entry.label}
            {entry.shortcut && <Shortcut>{entry.shortcut}</Shortcut>}
          </Item>
        );
      case 'check':
        return (
          <CheckboxItem key={i} checked={entry.checked} onCheckedChange={entry.onChange}>
            {entry.label}
          </CheckboxItem>
        );
      case 'radio':
        return (
          <RadioGroup key={i} value={entry.value} onValueChange={entry.onChange}>
            {entry.options.map((o) => <RadioItem key={o.value} value={o.value}>{o.label}</RadioItem>)}
          </RadioGroup>
        );
      case 'choice': {
        const current = entry.options.find((o) => o.value === entry.value)?.label;
        return (
          <Sub key={i}>
            <SubTrigger>
              {entry.icon}
              <span className="flex-1">{entry.label}</span>
              {current && <span className="ml-4 max-w-40 truncate text-muted-foreground">{current}</span>}
            </SubTrigger>
            <SubContent className="max-h-96 overflow-y-auto">
              <RadioGroup value={entry.value} onValueChange={entry.onChange}>
                {entry.options.map((o) => <RadioItem key={o.value} value={o.value}>{o.label}</RadioItem>)}
              </RadioGroup>
            </SubContent>
          </Sub>
        );
      }
    }
  });
}

// ---- the bar's parts --------------------------------------------------------

function ControlButton({ label, onClick, children, className, ...rest }: { label: string; onClick?: () => void; children: ReactNode; className?: string } & React.ComponentProps<'button'>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'grid size-9 shrink-0 place-items-center rounded-full text-white outline-none transition-colors hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white/70 [&_svg]:size-5 [&_svg]:[stroke-width:1.75]',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/** A horizontal slider of 0 to 1: the seek bar's and the volume's. */
function Scrubber({
  value, buffered, label, valueText, onScrub, onStep, className, hoverLabel,
}: {
  value: number;
  buffered?: number;
  label: string;
  valueText: string;
  /** While dragging (`done` false) and once let go (`done` true). */
  onScrub: (fraction: number, done: boolean) => void;
  /** An arrow key: -1 or 1, ×10 with Page Up/Down. */
  onStep: (direction: number) => void;
  className?: string;
  /** What the point under the pointer is (the seek bar's time). */
  hoverLabel?: (fraction: number) => string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const fractionAt = (x: number) => {
    const rect = bar.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 0;
    return Math.min(1, Math.max(0, (x - rect.left) / rect.width));
  };
  const pct = `${Math.min(1, Math.max(0, value)) * 100}%`;
  return (
    <div
      ref={bar}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      aria-valuetext={valueText}
      className={cn('group/scrub relative flex h-5 cursor-pointer touch-none items-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white/70', className)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        onScrub(fractionAt(e.clientX), false);
      }}
      onPointerMove={(e) => {
        setHover(fractionAt(e.clientX));
        if (e.currentTarget.hasPointerCapture(e.pointerId)) onScrub(fractionAt(e.clientX), false);
      }}
      onPointerUp={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        e.currentTarget.releasePointerCapture(e.pointerId);
        onScrub(fractionAt(e.clientX), true);
      }}
      onPointerLeave={() => setHover(null)}
      onKeyDown={(e) => {
        const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[e.key];
        if (step === undefined) return;
        e.preventDefault();
        e.stopPropagation();
        onStep(step);
      }}
    >
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/25 transition-[height] group-hover/scrub:h-1.5">
        {buffered !== undefined && <div className="absolute inset-y-0 left-0 bg-white/35" style={{ width: `${Math.min(1, buffered) * 100}%` }} />}
        <div className="absolute inset-y-0 left-0 bg-primary" style={{ width: pct }} />
      </div>
      <div
        className="pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 scale-0 rounded-full bg-white shadow transition-transform group-hover/scrub:scale-100 group-focus-visible/scrub:scale-100"
        style={{ left: pct }}
      />
      {hover !== null && hoverLabel && (
        <span
          className="pointer-events-none absolute bottom-full mb-2 -translate-x-1/2 rounded-md bg-black/80 px-2 py-0.5 text-xs font-medium tabular-nums text-white"
          style={{ left: `${hover * 100}%` }}
        >
          {hoverLabel(hover)}
        </span>
      )}
    </div>
  );
}

// ---- the player ---------------------------------------------------------------

export function VideoPlayer({
  url, media, name, requestSubtitle,
}: {
  /** The file's din-file: URL. */
  url: string;
  media: ViewerMedia | null;
  name: string;
  /** A subtitle track's WebVTT, from main by way of the app. */
  requestSubtitle: (id: string) => Promise<string | null>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const cueBox = useRef<HTMLDivElement>(null);

  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [elDuration, setElDuration] = useState(NaN);
  const [buffered, setBuffered] = useState(0);
  const [waiting, setWaiting] = useState(true);
  const [ended, setEnded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [loop, setLoop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [pip, setPip] = useState(false);
  const [idle, setIdle] = useState(false);
  const [menuOpen, setMenuOpen] = useState(0);
  const [subtitle, setSubtitle] = useState<string | null>(() => initialSubtitle(media));
  const [subtitleSize, setSubtitleSize] = useState<SubtitleSize>('medium');
  const [subtitleError, setSubtitleError] = useState<string | null>(null);
  const [audio, setAudio] = useState(0);
  /** The subtitle track last shown, for C to bring back. */
  const lastSubtitle = useRef<string | null>(initialSubtitle(media) ?? media?.subtitles[0]?.id ?? null);

  const duration = Number.isFinite(elDuration) && elDuration > 0 ? elDuration : media?.duration ?? 0;
  /** Whether it plays from main's converted stream rather than the file. */
  const converted = !!media && (media.transcode || audio !== 0) && media.audio.length > 0;

  // ---- the source ----------------------------------------------------------

  /** Where a converted stream starts, while it loads (its clock reads 0 till then). */
  const streamStart = useRef(0);
  const restreamTimer = useRef<number | null>(null);
  const [src, setSrc] = useState(() => (converted ? streamUrl(url, 0, audio) : url));
  const first = useRef(true);

  function streamUrl(base: string, at: number, track: number): string {
    try {
      const u = new URL(base);
      u.searchParams.set('transcode', Math.max(0, at).toFixed(3));
      u.searchParams.set('audio', String(track));
      return u.href;
    } catch {
      return base;
    }
  }

  /** Load the source again from a time (a converted stream's seek, another soundtrack, a changed file). */
  const reload = useCallback((at: number, opts: { converted: boolean; audio: number; base: string }) => {
    const el = video.current;
    const wasPlaying = !!el && !el.paused && !el.ended;
    streamStart.current = at;
    setTime(at);
    setWaiting(true);
    if (opts.converted) {
      const next = streamUrl(opts.base, at, opts.audio);
      setSrc(next);
      // The picture, copied, starts at the keyframe before: on to the time asked for.
      if (el) el.addEventListener('loadeddata', () => {
        if (el.src === next && el.currentTime < at - 0.25) el.currentTime = at;
      }, { once: true });
    } else {
      setSrc(opts.base);
      if (el) el.addEventListener('loadedmetadata', () => (el.currentTime = at), { once: true });
    }
    if (el) el.addEventListener('loadeddata', () => wasPlaying && void el.play().catch(() => {}), { once: true });
  }, []);

  // A changed file (Preview reloads it under a new ?v=) plays on from where
  // it was: at once while paused, and once paused or ended while playing.
  const shownUrl = useRef(url);
  useEffect(() => {
    const el = video.current;
    if (!el || url === shownUrl.current) return;
    const swap = () => {
      shownUrl.current = url;
      reload(el.ended ? 0 : currentTime(), { converted, audio, base: url });
    };
    if (el.paused || el.ended) {
      swap();
      return;
    }
    el.addEventListener('pause', swap, { once: true });
    return () => el.removeEventListener('pause', swap);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new URL swaps it
  }, [url]);

  function currentTime(): number {
    const el = video.current;
    if (!el) return 0;
    if (converted && (restreamTimer.current !== null || el.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)) return streamStart.current;
    return el.currentTime;
  }

  const seek = useCallback((seconds: number) => {
    const el = video.current;
    if (!el) return;
    const at = Math.min(Math.max(0, seconds), duration > 0 ? Math.max(0, duration - 0.25) : seconds);
    setEnded(false);
    if (converted) {
      streamStart.current = at;
      setTime(at);
      if (restreamTimer.current !== null) clearTimeout(restreamTimer.current);
      restreamTimer.current = window.setTimeout(() => {
        restreamTimer.current = null;
        reload(at, { converted: true, audio, base: shownUrl.current });
      }, RESTREAM_MS);
      return;
    }
    el.currentTime = at;
    setTime(at);
  }, [audio, converted, duration, reload]);

  useEffect(() => () => {
    if (restreamTimer.current !== null) clearTimeout(restreamTimer.current);
  }, []);

  const chooseAudio = (index: number) => {
    if (index === audio) return;
    const at = currentTime();
    const willConvert = !!media && (media.transcode || index !== 0);
    setAudio(index);
    reload(at, { converted: willConvert, audio: index, base: shownUrl.current });
  };

  // ---- the element's state -------------------------------------------------------

  useEffect(() => {
    const el = video.current;
    if (!el) return;
    const sync = () => {
      setTime(currentTime());
      setPlaying(!el.paused && !el.ended);
      const ranges = el.buffered;
      const d = Number.isFinite(el.duration) ? el.duration : 0;
      setBuffered(!converted && d > 0 && ranges.length > 0 ? ranges.end(ranges.length - 1) / d : 0);
    };
    const events: [string, () => void][] = [
      ['timeupdate', sync], ['progress', sync], ['seeked', sync],
      ['play', () => { setEnded(false); sync(); }],
      ['pause', sync],
      ['playing', () => { setWaiting(false); sync(); }],
      ['waiting', () => setWaiting(true)],
      ['canplay', () => setWaiting(false)],
      ['loadstart', () => setFailed(false)],
      ['durationchange', () => setElDuration(el.duration)],
      ['ended', () => { setEnded(true); sync(); }],
      ['error', () => { setFailed(true); setWaiting(false); }],
      ['volumechange', () => { setVolume(el.volume); setMuted(el.muted); }],
      ['ratechange', () => setRate(el.playbackRate)],
      ['enterpictureinpicture', () => setPip(true)],
      ['leavepictureinpicture', () => setPip(false)],
    ];
    for (const [type, fn] of events) el.addEventListener(type, fn);
    return () => {
      for (const [type, fn] of events) el.removeEventListener(type, fn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- currentTime reads refs
  }, [converted]);

  // The element keeps the rate and loop across sources.
  useEffect(() => {
    const el = video.current;
    if (!el) return;
    el.playbackRate = rate;
    el.loop = loop && !converted;
  }, [rate, loop, converted, src]);

  // A converted stream can't loop by itself: start it over.
  useEffect(() => {
    if (ended && loop && converted) {
      reload(0, { converted: true, audio, base: shownUrl.current });
      const el = video.current;
      el?.addEventListener('loadeddata', () => void el.play().catch(() => {}), { once: true });
    }
  }, [ended, loop, converted, audio, reload]);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === root.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const togglePlay = useCallback(() => {
    const el = video.current;
    if (!el) return;
    if (el.paused || el.ended) {
      if (el.ended && !converted) el.currentTime = 0;
      if (el.ended && converted) {
        reload(0, { converted: true, audio, base: shownUrl.current });
        el.addEventListener('loadeddata', () => void el.play().catch(() => {}), { once: true });
        return;
      }
      void el.play().catch(() => {});
    } else el.pause();
  }, [audio, converted, reload]);

  const setVolumeTo = (v: number) => {
    const el = video.current;
    if (!el) return;
    el.volume = Math.min(1, Math.max(0, v));
    el.muted = el.volume === 0;
  };
  const toggleMute = () => {
    const el = video.current;
    if (!el) return;
    if (el.muted && el.volume === 0) el.volume = 0.5;
    el.muted = !el.muted;
  };
  const setSpeed = (r: number) => {
    setRate(r);
    if (video.current) video.current.playbackRate = r;
  };
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    else void root.current?.requestFullscreen().catch(() => {});
  }, []);
  const pipAvailable = typeof document !== 'undefined' && document.pictureInPictureEnabled;
  const togglePip = () => {
    const el = video.current;
    if (!el) return;
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {});
    else void el.requestPictureInPicture().catch(() => {});
  };

  // ---- subtitles ---------------------------------------------------------------

  const vttCache = useRef(new Map<string, Promise<string | null>>());
  const [loadedTrack, setLoadedTrack] = useState<{ id: string; url: string } | null>(null);
  /** The chosen subtitle track's WebVTT, as a blob: URL, once it's here. */
  const trackUrl = loadedTrack && loadedTrack.id === subtitle ? loadedTrack : null;

  const chooseSubtitle = useCallback((id: string | null) => {
    setSubtitle(id);
    setSubtitleError(null);
    if (id) lastSubtitle.current = id;
  }, []);

  useEffect(() => {
    if (!subtitle) return;
    let cancelled = false;
    let made: string | null = null;
    let pending = vttCache.current.get(subtitle);
    if (!pending) {
      pending = requestSubtitle(subtitle);
      vttCache.current.set(subtitle, pending);
    }
    void pending.then((vtt) => {
      if (cancelled) return;
      if (vtt === null) {
        vttCache.current.delete(subtitle);
        setSubtitleError('These subtitles couldn’t be read.');
        return;
      }
      made = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
      setLoadedTrack({ id: subtitle, url: made });
    });
    return () => {
      cancelled = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [subtitle, requestSubtitle]);

  // The cues, drawn by us above the controls rather than by Chromium under them.
  useEffect(() => {
    const el = video.current;
    const box = cueBox.current;
    if (!el || !box) return;
    const track = Array.from(el.textTracks).find((t) => t.label === trackUrl?.id) ?? null;
    for (const t of Array.from(el.textTracks)) t.mode = t === track ? 'hidden' : 'disabled';
    box.replaceChildren();
    if (!track) return;
    const draw = () => {
      const lines: Node[] = [];
      for (const cue of Array.from(track.activeCues ?? [])) {
        if (!(cue instanceof VTTCue)) continue;
        const line = document.createElement('span');
        line.className = 'din-cue';
        // The WebVTT parser's own DOM: text, <b>, <i>, <u>, <ruby> and spans, never markup of the file's.
        line.append(cue.getCueAsHTML());
        lines.push(line);
      }
      box.replaceChildren(...lines);
    };
    track.addEventListener('cuechange', draw);
    // A track that just loaded has its cues once the element has read it.
    const trackEl = el.querySelector<HTMLTrackElement>(`track[data-id="${CSS.escape(trackUrl!.id)}"]`);
    trackEl?.addEventListener('load', draw);
    draw();
    return () => {
      track.removeEventListener('cuechange', draw);
      trackEl?.removeEventListener('load', draw);
      box.replaceChildren();
    };
  }, [trackUrl]);

  // ---- showing and hiding the controls ------------------------------------------------

  const idleTimer = useRef<number | null>(null);
  const wake = useCallback(() => {
    setIdle(false);
    if (idleTimer.current !== null) clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
  }, []);
  useEffect(() => {
    idleTimer.current = window.setTimeout(() => setIdle(true), IDLE_MS);
    return () => {
      if (idleTimer.current !== null) clearTimeout(idleTimer.current);
    };
  }, []);
  const controlsShown = !playing || !idle || menuOpen > 0 || waiting || failed;
  const onMenuOpenChange = (open: boolean) => setMenuOpen((n) => Math.max(0, n + (open ? 1 : -1)));

  // ---- keys ---------------------------------------------------------------------

  const cycleSubtitle = useCallback(() => {
    if (!media?.subtitles.length) return;
    chooseSubtitle(subtitle ? null : lastSubtitle.current ?? media.subtitles[0].id);
  }, [chooseSubtitle, media, subtitle]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest('[role="menu"], input, textarea')) return;
      const el = video.current;
      if (!el) return;
      const at = currentTime();
      const actions: Record<string, () => void> = {
        ' ': togglePlay, k: togglePlay, K: togglePlay,
        ArrowLeft: () => seek(at - 5), ArrowRight: () => seek(at + 5),
        j: () => seek(at - 10), J: () => seek(at - 10), l: () => seek(at + 10), L: () => seek(at + 10),
        ArrowUp: () => setVolumeTo(el.volume + 0.05), ArrowDown: () => setVolumeTo(el.volume - 0.05),
        m: toggleMute, M: toggleMute, f: toggleFullscreen, F: toggleFullscreen, c: cycleSubtitle, C: cycleSubtitle,
        Home: () => seek(0), End: () => duration > 0 && seek(duration),
        '<': () => setSpeed(SPEEDS[Math.max(0, SPEEDS.indexOf(el.playbackRate) - 1)] ?? 1),
        '>': () => setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(el.playbackRate) + 1)] ?? 1),
      };
      if (/^[0-9]$/.test(e.key) && duration > 0) actions[e.key] = () => seek((duration * Number(e.key)) / 10);
      // A button's Space and Enter are its own.
      if ((e.key === ' ' || e.key === 'Enter') && target?.closest('button')) return;
      const action = actions[e.key];
      if (!action) return;
      e.preventDefault();
      wake();
      action();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- currentTime reads refs
  }, [togglePlay, seek, toggleFullscreen, cycleSubtitle, duration, wake]);

  // Plays by itself the first time only (not after a reload).
  useEffect(() => {
    const el = video.current;
    if (!el || !first.current) return;
    first.current = false;
    void el.play().catch(() => {});
  }, []);

  // ---- the menus ------------------------------------------------------------------

  const subtitleOptions = useMemo(
    () => [{ value: '', label: 'Off' }, ...(media?.subtitles ?? []).map((s, i) => ({ value: s.id, label: subtitleLabel(s, i) }))],
    [media],
  );
  const audioOptions = useMemo(
    () => (media?.audio ?? []).map((a) => ({ value: String(a.index), label: audioLabel(a, media?.audio.length ?? 1) })),
    [media],
  );
  const speedOptions = SPEEDS.map((s) => ({ value: String(s), label: s === 1 ? 'Normal' : `${s}×` }));
  const sizeOptions = SUBTITLE_SIZES.map((s) => ({ value: s.value, label: s.label }));

  const settingsEntries: Entry[] = [
    { kind: 'choice', label: 'Speed', icon: <Gauge />, value: String(rate), options: speedOptions, onChange: (v) => setSpeed(Number(v)) },
    ...(audioOptions.length > 1 ? [{ kind: 'choice', label: 'Audio', icon: <AudioLines />, value: String(audio), options: audioOptions, onChange: (v: string) => chooseAudio(Number(v)) } satisfies Entry] : []),
    ...(subtitleOptions.length > 1 ? [{ kind: 'choice', label: 'Subtitle size', icon: <Type />, value: subtitleSize, options: sizeOptions, onChange: (v: string) => setSubtitleSize(v as SubtitleSize) } satisfies Entry] : []),
    { kind: 'separator' },
    { kind: 'check', label: 'Loop', icon: <Repeat />, checked: loop, onChange: setLoop },
  ];

  const contextEntries: Entry[] = [
    { kind: 'item', label: playing ? 'Pause' : 'Play', icon: playing ? <Pause /> : <Play />, shortcut: 'Space', onSelect: togglePlay },
    { kind: 'item', label: muted ? 'Unmute' : 'Mute', icon: muted ? <Volume2 /> : <VolumeX />, shortcut: 'M', onSelect: toggleMute },
    { kind: 'check', label: 'Loop', checked: loop, onChange: setLoop },
    { kind: 'separator' },
    { kind: 'choice', label: 'Speed', icon: <Gauge />, value: String(rate), options: speedOptions, onChange: (v) => setSpeed(Number(v)) },
    ...(subtitleOptions.length > 1 ? [{ kind: 'choice', label: 'Subtitles', icon: <Captions />, value: subtitle ?? '', options: subtitleOptions, onChange: (v: string) => chooseSubtitle(v || null) } satisfies Entry] : []),
    ...(audioOptions.length > 1 ? [{ kind: 'choice', label: 'Audio', icon: <AudioLines />, value: String(audio), options: audioOptions, onChange: (v: string) => chooseAudio(Number(v)) } satisfies Entry] : []),
    ...(subtitleOptions.length > 1 ? [{ kind: 'choice', label: 'Subtitle size', icon: <Type />, value: subtitleSize, options: sizeOptions, onChange: (v: string) => setSubtitleSize(v as SubtitleSize) } satisfies Entry] : []),
    { kind: 'separator' },
    ...(pipAvailable ? [{ kind: 'item', label: pip ? 'Exit Picture in Picture' : 'Picture in Picture', icon: <PictureInPicture2 />, onSelect: togglePip } satisfies Entry] : []),
    { kind: 'item', label: fullscreen ? 'Exit Full Screen' : 'Full Screen', icon: fullscreen ? <Minimize /> : <Maximize />, shortcut: 'F', onSelect: toggleFullscreen },
  ];

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  const scale = SUBTITLE_SIZES.find((s) => s.value === subtitleSize)?.scale ?? 1;
  const progress = duration > 0 ? time / duration : 0;

  return (
    <ContextMenu onOpenChange={onMenuOpenChange}>
      <ContextMenuTrigger asChild>
        <div
          ref={root}
          className={cn('group/player relative isolate size-full overflow-hidden bg-black select-none', !controlsShown && 'cursor-none')}
          style={{ containerType: 'size' }}
          onPointerMove={wake}
          onPointerDown={wake}
        >
          <video
            ref={video}
            src={src}
            preload="auto"
            playsInline
            aria-label={name}
            className="size-full object-contain"
            onClick={togglePlay}
            onDoubleClick={toggleFullscreen}
          >
            {trackUrl && <track key={trackUrl.url} data-id={trackUrl.id} kind="subtitles" label={trackUrl.id} src={trackUrl.url} default />}
          </video>

          {/* Subtitles, above the controls while they show. */}
          <div
            ref={cueBox}
            aria-live="off"
            className={cn(
              'pointer-events-none absolute inset-x-[6%] flex flex-col items-center gap-1 text-center transition-[bottom] duration-200 motion-reduce:transition-none',
              '[&_.din-cue]:max-w-full [&_.din-cue]:rounded-md [&_.din-cue]:bg-black/75 [&_.din-cue]:px-[0.4em] [&_.din-cue]:py-[0.1em] [&_.din-cue]:whitespace-pre-line [&_.din-cue]:text-white',
              controlsShown ? 'bottom-24' : 'bottom-[6%]',
            )}
            style={{ fontSize: `max(${16 * scale}px, ${4.2 * scale}cqh)`, lineHeight: 1.3 }}
          />

          {/* Loading, and what went wrong. */}
          {waiting && !failed && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center">
              <Loader2 className="size-12 animate-spin text-white/90 motion-reduce:animate-none" aria-label="Loading" />
            </div>
          )}
          {failed && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center p-6">
              <p className="rounded-xl bg-black/70 px-4 py-3 text-center text-sm text-white">This video can’t be played.</p>
            </div>
          )}
          {!playing && !waiting && !failed && (
            <button
              type="button"
              aria-label={ended ? 'Play again' : 'Play'}
              onClick={togglePlay}
              className="absolute top-1/2 left-1/2 grid size-18 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full bg-black/55 text-white outline-none backdrop-blur-sm transition-transform hover:scale-105 focus-visible:ring-2 focus-visible:ring-white/70 motion-reduce:transition-none"
            >
              {ended ? <RotateCcw className="size-8" /> : <Play className="ml-1 size-8 fill-current" />}
            </button>
          )}

          {/* The controls. */}
          <div
            className={cn(
              'absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/45 to-transparent px-2 pt-12 pb-2 @md:px-4 transition-opacity duration-200 motion-reduce:transition-none',
              controlsShown ? 'opacity-100' : 'pointer-events-none opacity-0',
            )}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            <Scrubber
              value={progress}
              buffered={buffered}
              label="Seek"
              valueText={`${formatTime(time)} of ${formatTime(duration)}`}
              hoverLabel={(f) => formatTime(f * duration)}
              onScrub={(f) => duration > 0 && seek(f * duration)}
              onStep={(d) => seek(currentTime() + d * 5)}
            />
            <div className="flex items-center gap-1">
              <ControlButton label={playing ? 'Pause (Space)' : ended ? 'Play again' : 'Play (Space)'} onClick={togglePlay}>
                {playing ? <Pause className="fill-current" /> : ended ? <RotateCcw /> : <Play className="fill-current" />}
              </ControlButton>
              <ControlButton label="Back 10 seconds (J)" className="hidden @md:grid" onClick={() => seek(currentTime() - 10)}>
                <RotateCcw />
              </ControlButton>
              <ControlButton label="Forward 10 seconds (L)" className="hidden @md:grid" onClick={() => seek(currentTime() + 10)}>
                <RotateCw />
              </ControlButton>
              <div className="group/volume flex items-center">
                <ControlButton label={muted ? 'Unmute (M)' : 'Mute (M)'} onClick={toggleMute}>
                  <VolumeIcon />
                </ControlButton>
                <div className="w-0 overflow-hidden transition-[width] duration-200 group-focus-within/volume:w-24 group-hover/volume:w-24 motion-reduce:transition-none">
                  <Scrubber
                    className="mx-2"
                    value={muted ? 0 : volume}
                    label="Volume"
                    valueText={`${Math.round((muted ? 0 : volume) * 100)}%`}
                    onScrub={(f) => setVolumeTo(f)}
                    onStep={(d) => setVolumeTo((muted ? 0 : volume) + d * 0.05)}
                  />
                </div>
              </div>
              <span className="ml-2 text-sm font-medium whitespace-nowrap text-white tabular-nums">
                {formatTime(time)}
                <span className="hidden text-white/60 @sm:inline"> / {formatTime(duration)}</span>
              </span>
              {rate !== 1 && (
                <span className="ml-2 hidden @md:flex items-center gap-1 rounded-full bg-white/15 px-2 py-0.5 text-xs font-medium text-white">
                  <FastForward className="size-3.5" />
                  {rate}×
                </span>
              )}
              <span className="flex-1" />
              {subtitleError && <span className="mr-2 truncate text-xs text-white/80">{subtitleError}</span>}
              {subtitleOptions.length > 1 && (
                <DropdownMenu onOpenChange={onMenuOpenChange}>
                  <DropdownMenuTrigger asChild>
                    <ControlButton label="Subtitles (C)" aria-pressed={!!subtitle}>
                      <span className="relative">
                        <Captions />
                        {subtitle && <span className="absolute -bottom-1 left-1/2 h-0.5 w-4 -translate-x-1/2 rounded-full bg-primary" />}
                      </span>
                    </ControlButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent side="top" align="end" className="max-h-96 min-w-56 overflow-y-auto">
                    <MenuEntries kit={DROPDOWN_KIT} entries={[{ kind: 'radio', value: subtitle ?? '', options: subtitleOptions, onChange: (v) => chooseSubtitle(v || null) }]} />
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              <DropdownMenu onOpenChange={onMenuOpenChange}>
                <DropdownMenuTrigger asChild>
                  <ControlButton label="Settings">
                    <Settings />
                  </ControlButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="end" className="min-w-56">
                  <MenuEntries kit={DROPDOWN_KIT} entries={settingsEntries} />
                </DropdownMenuContent>
              </DropdownMenu>
              {pipAvailable && (
                <ControlButton label={pip ? 'Exit Picture in Picture' : 'Picture in Picture'} className="hidden @lg:grid" onClick={togglePip}>
                  <PictureInPicture2 />
                </ControlButton>
              )}
              <ControlButton label={fullscreen ? 'Exit Full Screen (F)' : 'Full Screen (F)'} onClick={toggleFullscreen}>
                {fullscreen ? <Minimize /> : <Maximize />}
              </ControlButton>
            </div>
          </div>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-56">
        <MenuEntries kit={CONTEXT_KIT} entries={contextEntries} />
      </ContextMenuContent>
    </ContextMenu>
  );
}


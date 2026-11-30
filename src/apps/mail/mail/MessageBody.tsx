import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { prepareHtml } from './sanitize';

/** The message frame's one script (public/mail-message-frame.js), by the absolute URL its CSP names. */
const FRAME_SCRIPT = new URL('/mail-message-frame.js', location.href).href;
/** No message is drawn taller than this, whatever its frame says. */
const MAX_HEIGHT = 1_000_000;

/**
 * An HTML message in a sandboxed frame that grows to its content's height.
 * The frame is an opaque origin in a process of its own (sanitize.ts), so
 * Mail can't reach into it: its helper script posts its height and its link
 * clicks, and only messages from that frame's window are heard.
 */
export function HtmlBody({ html, allowRemote, onRemote, onLink }: { html: string; allowRemote: boolean; onRemote: (has: boolean) => void; onLink: (href: string) => void }) {
  const prepared = useMemo(() => prepareHtml(html, allowRemote, FRAME_SCRIPT), [html, allowRemote]);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(200);
  const link = useRef(onLink);
  useLayoutEffect(() => {
    link.current = onLink;
  });

  useEffect(() => onRemote(prepared.hasRemote), [prepared.hasRemote, onRemote]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const iframe = frame.current;
      if (!iframe || e.source !== iframe.contentWindow) return;
      const data = (e.data ?? {}) as { type?: unknown; height?: unknown; href?: unknown };
      if (data.type === 'din-mail-height' && typeof data.height === 'number' && Number.isFinite(data.height)) {
        setHeight(Math.min(MAX_HEIGHT, Math.max(60, Math.ceil(data.height))));
      } else if (data.type === 'din-mail-link' && typeof data.href === 'string' && data.href.length <= 8192) {
        link.current(data.href);
      }
    };
    addEventListener('message', onMessage);
    return () => removeEventListener('message', onMessage);
  }, []);

  return (
    <iframe
      ref={frame}
      title="Message"
      sandbox="allow-scripts"
      srcDoc={prepared.html}
      referrerPolicy="no-referrer"
      className="block w-full rounded-lg border-0 bg-white"
      style={{ height }}
    />
  );
}

const URL_RE = /\b(https?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?])|\b(mailto:[^\s<>"')]+)/gi;

function linkify(text: string, onLink: (href: string) => void): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const href = m[0];
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <a
        key={m.index}
        href={href}
        onClick={(e) => {
          e.preventDefault();
          onLink(href);
        }}
        className="text-ink-accent underline-offset-2 hover:underline"
      >
        {href}
      </a>,
    );
    last = m.index + href.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A plain text message, links live and quoted lines under a bar, Apple Mail style. */
export function TextBody({ text, onLink }: { text: string; onLink: (href: string) => void }) {
  const blocks = useMemo(() => {
    const out: { depth: number; lines: string[] }[] = [];
    for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
      const depth = /^(\s*>)+/.exec(raw)?.[0].replace(/[^>]/g, '').length ?? 0;
      const line = depth ? raw.replace(/^(\s*>\s?)+/, '') : raw;
      const prev = out.at(-1);
      if (prev && prev.depth === depth) prev.lines.push(line);
      else out.push({ depth, lines: [line] });
    }
    return out;
  }, [text]);

  return (
    <div className="px-6 pt-5 pb-8 text-[15px] leading-relaxed break-words whitespace-pre-wrap select-text">
      {blocks.map((b, i) =>
        b.depth ? (
          <blockquote key={i} className="my-1 border-l-2 border-ink-accent/60 pl-3 text-muted-foreground" style={{ marginLeft: (b.depth - 1) * 12 }}>
            {linkify(b.lines.join('\n'), onLink)}
          </blockquote>
        ) : (
          <div key={i}>{linkify(b.lines.join('\n'), onLink)}</div>
        ),
      )}
    </div>
  );
}

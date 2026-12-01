import { useState } from 'react';
import { Box } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * A server's or an app's icon: its store's picture, or a box where it has
 * none (or it doesn't load). Umbrel's icons are squares meant to be shown
 * rounded.
 */
export function ServerIcon({ src, className, rounded = 'rounded-[22%]' }: { src: string | null; className?: string; rounded?: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) {
    return (
      <span aria-hidden className={cn('grid shrink-0 place-items-center bg-card clay', rounded, className)}>
        <Box className="size-1/2 text-ink-accent" strokeWidth={1.5} />
      </span>
    );
  }
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      draggable={false}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(src)}
      className={cn('shrink-0 bg-card object-cover', rounded, className)}
    />
  );
}

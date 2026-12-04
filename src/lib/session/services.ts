import type { SessionContext } from './context';

/**
 * Starts every session service (./services/), loading them first: they're
 * one chunk, kept out of what Din parses before its first frame. Returns
 * the stop, which also stops services still loading from starting.
 */
export function startSessionServices(ctx: SessionContext): () => void {
  let stopped = false;
  const stops: (() => void)[] = [];
  void import('./serviceList').then(({ services }) => {
    if (stopped) return;
    for (const start of services) stops.push(start(ctx));
  });
  return () => {
    stopped = true;
    for (const stop of stops.splice(0)) stop();
  };
}

/**
 * Calls `run` once the frame being drawn now has painted (a task after the
 * next animation frame); returns the cancel.
 */
export function afterFirstPaint(run: () => void): () => void {
  let timer = 0;
  const frame = requestAnimationFrame(() => {
    timer = window.setTimeout(run);
  });
  return () => {
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
  };
}

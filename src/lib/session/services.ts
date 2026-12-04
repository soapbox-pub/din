import type { SessionContext } from './context';

/**
 * Starts every session service (./services/), loading them first: they're
 * one chunk, kept out of what Din parses before its first frame. Each starts
 * on its own, so one that throws costs only itself (it's logged), never the
 * ones after it. Returns the stop, which also stops services still loading
 * from starting.
 */
export function startSessionServices(ctx: SessionContext): () => void {
  let stopped = false;
  const stops: { name: string; stop: () => void }[] = [];
  void import('./serviceList')
    .then(({ services }) => {
      if (stopped) return;
      for (const { name, start } of services) {
        try {
          stops.push({ name, stop: start(ctx) });
        } catch (error) {
          console.error(`The ${name} session service failed to start:`, error);
        }
      }
    })
    .catch((error: unknown) => console.error('The session services failed to load:', error));
  return () => {
    stopped = true;
    for (const { name, stop } of stops.splice(0)) {
      try {
        stop();
      } catch (error) {
        console.error(`The ${name} session service failed to stop:`, error);
      }
    }
  };
}

/**
 * The longest the session waits for its first frame: a document can draw
 * slowly (a window out of sight is given few frames), and the services, the
 * `din` command's among them, shouldn't wait on it for long.
 */
const PAINT_WAIT_MS = 2_000;

/**
 * Calls `run` once the frame being drawn now has painted (a task after the
 * next animation frame), at once in a hidden document, which draws no
 * frames at all (a background tab), and after PAINT_WAIT_MS whatever
 * happens; returns the cancel.
 */
export function afterFirstPaint(run: () => void): () => void {
  let frame = 0;
  let timer = 0;
  let backstop = 0;
  const cancel = () => {
    cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    window.clearTimeout(backstop);
  };
  // Whichever comes first cancels the others.
  const go = () => {
    cancel();
    run();
  };
  frame = requestAnimationFrame(() => {
    timer = window.setTimeout(go);
  });
  backstop = window.setTimeout(go, document.hidden ? 0 : PAINT_WAIT_MS);
  return cancel;
}

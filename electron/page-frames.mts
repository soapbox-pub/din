// Where a page Din draws itself has frames of other processes (cross-site
// iframes), for routing the user's pointer into them.
//
// The pointer's events go to an offscreen page over the DevTools protocol,
// and Chromium routes them to the frame under the pointer by hit-testing
// the page's compositor frames, which an offscreen page's never are: every
// press, move and wheel went to the page's own frame, and a cross-site
// iframe (a video player, a sign-in or payment form, a captcha) never got
// one (checked on Electron 45; sendInputEvent goes to the page's own widget
// alone, too). Each such frame has a session of its own (Target.setAutoAttach),
// and input sent there reaches it, in its own coordinates: so this keeps
// where each one is in the page (its iframe element's box, in its parent's
// coordinates, and its parent's place in turn), and finds the innermost
// one under a point. Keys need none of it: they go to the focused frame.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

/** Where a point goes: a frame's session (none for the page's own), and the point in that frame. */
export interface FrameRoute {
  session?: string;
  x: number;
  y: number;
}

interface Frame {
  /** The frame's id (its target's). */
  frameId: string;
  /** The session its iframe element is in (its parent's), once found: undefined is the page's own. */
  ownerSession?: string | undefined;
  ownerFound: boolean;
  /** Its viewport in its parent frame's CSS pixels, as last measured. */
  local: { x: number; y: number; width: number; height: number } | null;
}

/** How old a measure may get before a move has it measured again, in the background. */
const STALE_MS = 300;

export class PageFrames {
  #debugger: Electron.Debugger;
  /** The frames in other processes, by their session. */
  #frames = new Map<string, Frame>();
  #measuredAt = 0;
  #measuring: Promise<void> | null = null;

  constructor(dbg: Electron.Debugger) {
    this.#debugger = dbg;
  }

  /** Whether the page has any (most pages have none, and cost nothing). */
  get any(): boolean {
    return this.#frames.size > 0;
  }

  attach(session: string, frameId: string): void {
    this.#frames.set(session, { frameId, ownerFound: false, local: null });
    this.#measuredAt = 0;
  }

  detach(session: string): void {
    this.#frames.delete(session);
  }

  clear(): void {
    this.#frames.clear();
  }

  /** The measures are out of date (the page scrolled, or changed size). */
  stale(): void {
    this.#measuredAt = 0;
  }

  /** Measure where each frame is now. */
  measure(): Promise<void> {
    if (!this.any) return Promise.resolve();
    this.#measuring ??= this.#measure().finally(() => {
      this.#measuring = null;
      this.#measuredAt = Date.now();
    });
    return this.#measuring;
  }

  async #measure(): Promise<void> {
    const sessions = [undefined, ...this.#frames.keys()];
    await Promise.all(
      [...this.#frames.values()].map(async (frame) => {
        // Its iframe element: in its parent's session, which is found once.
        const tries = frame.ownerFound ? [frame.ownerSession] : sessions;
        for (const session of tries) {
          const owner = (await this.#debugger.sendCommand('DOM.getFrameOwner', { frameId: frame.frameId }, session).catch(() => null)) as
            | { backendNodeId?: number }
            | null;
          if (typeof owner?.backendNodeId !== 'number') continue;
          frame.ownerSession = session;
          frame.ownerFound = true;
          const box = (await this.#debugger
            .sendCommand('DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, session)
            .catch(() => null)) as { model?: { content?: number[] } } | null;
          const quad = box?.model?.content;
          if (!Array.isArray(quad) || quad.length < 8) {
            frame.local = null;
            return;
          }
          const xs = [quad[0], quad[2], quad[4], quad[6]];
          const ys = [quad[1], quad[3], quad[5], quad[7]];
          const left = Math.min(...xs);
          const top = Math.min(...ys);
          frame.local = { x: left, y: top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
          return;
        }
        frame.local = null;
      }),
    );
  }

  /** A frame's viewport in the page's own coordinates, through each frame it's in. */
  #placed(session: string, depth = 0): { x: number; y: number; width: number; height: number; depth: number } | null {
    const frame = this.#frames.get(session);
    if (!frame?.local || depth > 8) return null;
    if (frame.ownerSession === undefined) return { ...frame.local, depth: 1 };
    const parent = this.#placed(frame.ownerSession, depth + 1);
    if (!parent) return null;
    return { x: parent.x + frame.local.x, y: parent.y + frame.local.y, width: frame.local.width, height: frame.local.height, depth: parent.depth + 1 };
  }

  /**
   * Where a point in the page (its CSS pixels) goes: the innermost frame of
   * another process it's in, at the point in that frame, or the page's own.
   * A measure older than STALE_MS is taken again for the next.
   */
  route(x: number, y: number): FrameRoute {
    if (!this.any) return { x, y };
    if (Date.now() - this.#measuredAt > STALE_MS) void this.measure();
    let best: { session: string; x: number; y: number; depth: number } | null = null;
    for (const session of this.#frames.keys()) {
      const place = this.#placed(session);
      if (!place || x < place.x || y < place.y || x >= place.x + place.width || y >= place.y + place.height) continue;
      if (!best || place.depth > best.depth) best = { session, x: x - place.x, y: y - place.y, depth: place.depth };
    }
    return best ? { session: best.session, x: best.x, y: best.y } : { x, y };
  }

  /**
   * Where the cross-site frame with the focus is in the page (the innermost
   * one whose document has it), or null where none of them has it.
   */
  async focusedPlace(): Promise<{ x: number; y: number } | null> {
    if (!this.any) return null;
    await this.measure();
    let best: { x: number; y: number; depth: number } | null = null;
    for (const session of this.#frames.keys()) {
      const focus = (await this.#debugger
        .sendCommand('Runtime.evaluate', { expression: 'document.hasFocus()', returnByValue: true }, session)
        .catch(() => null)) as { result?: { value?: unknown } } | null;
      if (focus?.result?.value !== true) continue;
      const place = this.#placed(session);
      if (place && (!best || place.depth > best.depth)) best = place;
    }
    return best ? { x: best.x, y: best.y } : null;
  }

  /** Where a frame's viewport is in the page (undefined: the page's own), as last measured. */
  placeOf(session: string | undefined): { x: number; y: number } | null {
    if (session === undefined) return { x: 0, y: 0 };
    const place = this.#placed(session);
    return place ? { x: place.x, y: place.y } : null;
  }

  /** A point in the page, in a frame's coordinates (for a pointer held in it as it leaves). */
  into(session: string | undefined, x: number, y: number): FrameRoute {
    if (session === undefined) return { x, y };
    const place = this.#placed(session);
    return place ? { session, x: x - place.x, y: y - place.y } : { session, x: -1, y: -1 };
  }
}

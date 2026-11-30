/**
 * Go Live is a window of Studio's own (`window: 'go-live'`), a child of the
 * Studio window that opened it, on a line of their own (useChildLine /
 * useParentLine): it keeps the places to stream itself, and Studio, which
 * holds the picture and the microphone, does the streaming.
 */

/** What Studio tells its Go Live window. */
export type StudioToGoLive =
  | { type: 'state'; selected: string; recordWhileLive: boolean; recording: boolean }
  | { type: 'went' }
  | { type: 'failed'; error: string };

/** What the Go Live window tells Studio. */
export type GoLiveToStudio =
  | { type: 'ready' }
  | { type: 'select'; destination: string }
  | { type: 'recordWhileLive'; on: boolean }
  | { type: 'go'; destination: string };

export const GO_LIVE_WINDOW = { window: 'go-live' } as const;
export const GO_LIVE_SIZE = { width: 480, height: 620 };

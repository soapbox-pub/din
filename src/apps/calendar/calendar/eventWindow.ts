import type { Draft } from './model';
import type { Shown } from './menu';
import type { Source, SourceId } from './sources';

/**
 * The event editor is a window of its own, a child of the Calendar window
 * that opened it, on its line (`useChildLine`): launched with `{ window:
 * 'event', id, draft, editing }`, it asks for what it offers (`ready`), and
 * hands the draft back to be saved (`save`), which the Calendar window does
 * as it always has, answering `done` so it closes or `failed` so it stays.
 */

/** What the editor needs to know of the event it changes; null for a new one. */
export interface EditingInfo {
  kind: Shown['kind'];
  allDay: boolean;
  tzid?: string;
}

/** A calendar the event can go in. */
export interface EditorSource {
  id: SourceId;
  title: string;
  /** On this computer. */
  local: boolean;
}

/** What the Calendar window offers its editors: the calendars, and the Nostr ones. */
export interface EditorOffer {
  sources: EditorSource[];
  /** Someone is signed in to publish to Nostr as. */
  canPublish: boolean;
  /** The user's NIP-52 calendars, for a Nostr event. */
  nostrLists: { coord: string; title: string }[];
}

export type ToEditor = ({ type: 'offer' } & EditorOffer) | { type: 'done'; id: string } | { type: 'failed'; id: string };
export type FromEditor = { type: 'ready' } | { type: 'save'; id: string; draft: Draft };

export const EVENT_WINDOW_SIZE = { width: 520, height: 720 };

export function editingInfo(s: Shown | null): EditingInfo | null {
  return s ? { kind: s.kind, allDay: s.e.allDay, tzid: s.e.tzid } : null;
}

export function editorSources(sources: Source[]): EditorSource[] {
  return sources.map((s) => ({ id: s.id, title: s.title, local: !!s.local }));
}

function isEditing(v: unknown): v is EditingInfo {
  return typeof v === 'object' && v !== null && ((v as EditingInfo).kind === 'local' || (v as EditingInfo).kind === 'nostr');
}

function isDraft(v: unknown): v is Draft {
  const d = v as Draft;
  return typeof v === 'object' && v !== null && typeof d.start === 'number' && typeof d.end === 'number' && typeof d.target === 'string' && Array.isArray(d.participants) && Array.isArray(d.locations);
}

/** The editor this window is, by its launch params, or null for a Calendar window. */
export function eventWindowOf(params: Record<string, unknown>): { id: string; draft: Draft; editing: EditingInfo | null } | null {
  if (params.window !== 'event' || typeof params.id !== 'string' || !isDraft(params.draft)) return null;
  return { id: params.id, draft: params.draft, editing: isEditing(params.editing) ? params.editing : null };
}

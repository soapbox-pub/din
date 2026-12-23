/** How long an app can be muted for, as its menus and `din notifications mute` offer. */
export const MUTE_DURATIONS = [
  { id: '1h', label: '1 hour', hours: 1 },
  { id: '8h', label: '8 hours', hours: 8 },
  { id: '1d', label: '1 day', hours: 24 },
  { id: '1w', label: '1 week', hours: 24 * 7 },
  { id: 'always', label: 'Always', hours: Infinity },
] as const;

export type MuteDuration = (typeof MUTE_DURATIONS)[number]['id'];

/** When a mute that starts now ends, in Unix ms (Infinity for always). */
export function muteUntil(duration: MuteDuration): number {
  return Date.now() + MUTE_DURATIONS.find((d) => d.id === duration)!.hours * 3_600_000;
}

/** "Muted until 5:00 PM", with the day when it isn't today, or "Muted" for always. */
export function mutedLabel(until: number): string {
  if (until === Infinity) return 'Muted';
  const end = new Date(until);
  const time = { hour: 'numeric', minute: '2-digit' } as const;
  return `Muted until ${
    end.toDateString() === new Date().toDateString()
      ? end.toLocaleTimeString([], time)
      : end.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', ...time })
  }`;
}

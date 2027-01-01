import type { Decision } from '@/lib/signerPermissions';

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** "3 days ago", "just now". */
export function ago(ms: number): string {
  const seconds = Math.round((ms - Date.now()) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['week', 604_800],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relativeTime.format(Math.round(seconds / size), unit);
  }
  return 'just now';
}

export function summary(rules: readonly { decision: Decision }[]): string {
  if (rules.length === 0) return 'Asks before signing anything';
  const allowed = rules.filter((r) => r.decision === 'allow').length;
  const denied = rules.length - allowed;
  return [allowed && `${allowed} allowed without asking`, denied && `${denied} always refused`].filter(Boolean).join(' · ');
}

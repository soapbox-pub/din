import type { Activity } from '@/shared/esplora';
import { toast } from '@/shared/toast';

/** What a transaction did, in a word, in the activity list and on its own page. */
export function activityTitle({ net, confirmed }: Pick<Activity, 'net' | 'confirmed'>): string {
  if (net >= 0) return confirmed ? 'Received' : 'Receiving';
  return confirmed ? 'Sent' : 'Sending';
}

export function copyText(text: string, what: string): void {
  void navigator.clipboard.writeText(text).then(
    () => toast(`${what} copied`),
    () => toast(`Couldn’t copy the ${what.toLowerCase()}`, { destructive: true }),
  );
}

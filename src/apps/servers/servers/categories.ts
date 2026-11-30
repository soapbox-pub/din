import type { CatalogApp } from '@/lib/servers';

/** Umbrel's categories, as Din names them. */
const CATEGORY_NAMES: Record<string, string> = {
  files: 'Files & Productivity',
  bitcoin: 'Bitcoin',
  crypto: 'Crypto',
  finance: 'Finance',
  media: 'Media',
  networking: 'Networking',
  social: 'Social',
  ai: 'AI',
  automation: 'Home & Automation',
  developer: 'Developer Tools',
};

export function categoryName(id: string): string {
  return CATEGORY_NAMES[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** An app's key: its store and id. */
export const appKey = (app: Pick<CatalogApp, 'store' | 'id'>) => `${app.store}\u0000${app.id}`;

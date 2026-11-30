import type { PackageType } from '@/lib/themePackages';

/**
 * Publish to Nostr… for an installed cursor theme, icon theme, Media Player
 * skin or browser extension: a window of its own (PublishThemePackageWindow),
 * a child of the window it's published from, under that window's tile in the
 * Dock. One window; publishing something else starts it over (`at`).
 */
export const PUBLISH_PACKAGE_APP_ID = 'publish-package';

/** A theme to publish: which kind, its directory name, and what it's called. */
export interface PublishTarget {
  type: PackageType;
  id: string;
  name: string;
  /** A description to start from (an extension's own). */
  summary?: string;
}

/** Where the window's View button goes once it's published, when not the App Store's page. */
export interface PublishView {
  label: string;
  open: (naddr: string) => void;
}

const views = new Map<number, PublishView>();
let next = 1;

/** The window's launch params, for this target, with a View button of the opener's own. */
export function publishPackageParams(target: PublishTarget, view?: PublishView): Record<string, unknown> {
  let viewId: number | undefined;
  if (view) {
    viewId = next++;
    views.set(viewId, view);
  }
  return { ...target, view: viewId, at: Date.now() };
}

/** The target a window's launch params name, if they name one. */
export function publishTargetFrom(params: Record<string, unknown> | undefined): PublishTarget | null {
  const type = params?.type;
  if (type !== 'cursor' && type !== 'icon' && type !== 'skin' && type !== 'extension') return null;
  if (typeof params?.id !== 'string' || typeof params.name !== 'string') return null;
  return { type, id: params.id, name: params.name, summary: typeof params.summary === 'string' ? params.summary : undefined };
}

/** The opener's View button its launch params name, while the opener's still there to ask. */
export function publishViewFrom(params: Record<string, unknown> | undefined): PublishView | undefined {
  return typeof params?.view === 'number' ? views.get(params.view) : undefined;
}

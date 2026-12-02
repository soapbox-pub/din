import { getBrowserBridge } from '@/lib/browser';

/**
 * The Web Browser's search engine: where the address bar sends what isn't an
 * address, and where a page's right-click "Search … for" goes. One setting
 * for every account and window, kept on this device in localStorage; main
 * hears of it (`installSearchEngine`, `setSearchEngine`) for that right-click
 * item, which it builds.
 */
export interface SearchEngine {
  id: string;
  name: string;
  /** Its results page, with `%s` where the query goes. */
  url: string;
}

export const SEARCH_ENGINES = [
  { id: 'duckduckgo', name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=%s' },
  { id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s' },
  { id: 'bing', name: 'Bing', url: 'https://www.bing.com/search?q=%s' },
  { id: 'brave', name: 'Brave Search', url: 'https://search.brave.com/search?q=%s' },
  { id: 'startpage', name: 'Startpage', url: 'https://www.startpage.com/sp/search?query=%s' },
  { id: 'ecosia', name: 'Ecosia', url: 'https://www.ecosia.org/search?q=%s' },
  { id: 'kagi', name: 'Kagi', url: 'https://kagi.com/search?q=%s' },
] as const satisfies readonly SearchEngine[];

export type SearchEngineId = (typeof SEARCH_ENGINES)[number]['id'];

const DEFAULT_ENGINE: SearchEngine = SEARCH_ENGINES[0];
const KEY = 'din:browser:search-engine';
const listeners = new Set<() => void>();
let current: SearchEngine | null = null;

export function searchEngineById(id: string): SearchEngine | undefined {
  return SEARCH_ENGINES.find((engine) => engine.id === id);
}

/** The chosen search engine (DuckDuckGo until one is chosen). */
export function getSearchEngine(): SearchEngine {
  if (current === null) {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(KEY);
    } catch {
      // No storage: the default.
    }
    current = (saved && searchEngineById(saved)) || DEFAULT_ENGINE;
  }
  return current;
}

export function setSearchEngine(id: SearchEngineId): void {
  const engine = searchEngineById(id);
  if (!engine) return;
  current = engine;
  try {
    localStorage.setItem(KEY, id);
  } catch (error) {
    console.warn('Failed to save the search engine:', error);
  }
  getBrowserBridge()?.setSearchEngine(engine.name, engine.url);
  for (const listener of listeners) listener();
}

export function subscribeSearchEngine(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tell main the chosen engine, once the desktop starts. */
export function installSearchEngine(): void {
  const engine = getSearchEngine();
  getBrowserBridge()?.setSearchEngine(engine.name, engine.url);
}

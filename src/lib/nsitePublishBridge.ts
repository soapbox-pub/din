import type { NostrEvent } from '@nostrify/nostrify';

/**
 * Typed access to `window.dinos.nsitePublish` (electron/preload.cjs), the
 * main process's half of publishing a folder as an nsite
 * (electron/nsite-publish.mts): it walks and hashes the folder's files, asks
 * Blossom servers which they have, and uploads the rest with authorizations
 * signed here. Absent outside the Electron shell.
 */

export interface ScannedFile {
  /** The path the site serves it at, `/index.html`. */
  path: string;
  sha256: string;
  size: number;
  type: string;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

/** nsyte's `.nsite/config.json`, as far as publishing reads it. */
export interface NsiteSiteConfig {
  id?: string;
  title?: string;
  description?: string;
  source?: string;
  fallback?: string;
  servers?: string[];
  relays?: string[];
  gateways?: string[];
}

export interface ScanResult {
  id: string;
  root: string;
  files: ScannedFile[];
  skipped: SkippedFile[];
  ignoreFile: string | null;
  configFile: string | null;
  config: NsiteSiteConfig | null;
}

export interface UploadTask {
  server: string;
  sha256: string;
  authorization: string;
}

export interface UploadReport {
  stored: { server: string; sha256: string }[];
  failures: { server: string; sha256: string; error: string }[];
}

export interface NsitePublishProgress {
  job: string;
  done: number;
  total: number;
}

export interface NsitePublishBridge {
  /** Walk a folder into a site's files; `config` null reads no nsyte config, a path reads that one. */
  scan(dir: string, options: { cwd?: string; config?: string | null }): Promise<ScanResult>;
  /** Which blobs each server lacks. */
  missing(servers: string[], hashes: string[], concurrency: number | undefined, job: string): Promise<{ server: string; sha256: string }[]>;
  /** Upload a scan's blobs. */
  upload(scanId: string, tasks: UploadTask[], concurrency: number | undefined, job: string): Promise<UploadReport>;
  /** Forget a scan's files. */
  release(scanId: string): Promise<void>;
  /** Hand a just-published manifest to Din's nsite store, so nsite:// shows it here at once. */
  accept(manifest: NostrEvent, servers: string[]): Promise<boolean>;
  onProgress(callback: (progress: NsitePublishProgress) => void): () => void;
}

declare global {
  interface Dinos {
    nsitePublish?: NsitePublishBridge;
  }
}

export function getNsitePublishBridge(): NsitePublishBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return window.dinos?.nsitePublish;
}

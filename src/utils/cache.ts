import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import type { IAnalysisResult } from '../types.js';
import { toLocalPath } from './url-detector.js';

interface CacheEntry {
  value: IAnalysisResult;
  expiresAt: number;
  createdAt: number;
  /** Frees resources backing `value` (its frame temp dir) once it leaves the cache. */
  release?: () => void;
  /** Removes the entry at `expiresAt`, so an idle server frees it on time. */
  timer: NodeJS.Timeout;
}

interface CacheOptions {
  /** Time-to-live in milliseconds (default: 600_000 = 10 minutes) */
  ttlMs?: number;
  /** Maximum number of cached entries (default: 50) */
  maxEntries?: number;
}

interface CacheStats {
  size: number;
  hits: number;
  misses: number;
}

export class AnalysisCache {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;

  constructor(options?: CacheOptions) {
    this.ttlMs = options?.ttlMs ?? 600_000;
    this.maxEntries = options?.maxEntries ?? 50;
  }

  get(key: string): IAnalysisResult | undefined {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }

    if (Date.now() > entry.expiresAt) {
      this.remove(key);
      this.misses++;
      return undefined;
    }

    this.hits++;
    return entry.value;
  }

  /**
   * Store `value`. `release` is called exactly once when the entry leaves the
   * cache — expiry, capacity eviction, replacement under the same key, or
   * `clear()` — so the caller can free whatever backs it on disk once the
   * cache can no longer serve it.
   */
  set(key: string, value: IAnalysisResult, release?: () => void): void {
    if (this.cache.has(key)) {
      this.remove(key);
    } else if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.findOldestKey();
      if (oldestKey) this.remove(oldestKey);
    }

    const entry: CacheEntry = {
      value,
      expiresAt: Date.now() + this.ttlMs,
      createdAt: Date.now(),
      release,
      // Unref'd so a pending expiry never keeps the process alive.
      timer: setTimeout(() => {
        if (this.cache.get(key) === entry) this.remove(key);
      }, this.ttlMs).unref(),
    };
    this.cache.set(key, entry);
  }

  has(key: string): boolean {
    const entry = this.cache.get(key);
    if (!entry) return false;

    if (Date.now() > entry.expiresAt) {
      this.remove(key);
      return false;
    }

    return true;
  }

  clear(): void {
    for (const key of [...this.cache.keys()]) this.remove(key);
    this.hits = 0;
    this.misses = 0;
  }

  stats(): CacheStats {
    return {
      size: this.cache.size,
      hits: this.hits,
      misses: this.misses,
    };
  }

  private remove(key: string): void {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    clearTimeout(entry.timer);
    entry.release?.();
  }

  private findOldestKey(): string | undefined {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;

    for (const [key, entry] of this.cache) {
      if (entry.createdAt < oldestTime) {
        oldestTime = entry.createdAt;
        oldestKey = key;
      }
    }

    return oldestKey;
  }
}

/**
 * Generate a deterministic cache key from a URL and optional parameters.
 *
 * For local file paths, mixes in `mtime` and `size` from `stat` so editing
 * the file invalidates cached analysis. URL inputs are unaffected.
 */
export function cacheKey(url: string, params?: Record<string, unknown>): string {
  const stamp = localFileStamp(url);
  const base = stamp ? `${url}|${stamp}` : url;
  const input = params ? base + JSON.stringify(sortKeys(params)) : base;
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

function localFileStamp(input: string): string | null {
  const path = toLocalPath(input);
  if (!path) return null;
  try {
    const stat = statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function sortKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    sorted[key] = obj[key];
  }
  return sorted;
}

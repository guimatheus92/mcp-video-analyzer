import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IAnalysisResult } from '../types.js';
import { AnalysisCache, cacheKey } from './cache.js';

function createMockResult(title = 'Test Video'): IAnalysisResult {
  return {
    metadata: {
      platform: 'loom',
      title,
      duration: 120,
      durationFormatted: '2:00',
      url: 'https://www.loom.com/share/test123',
    },
    transcript: [{ time: '0:05', text: 'Hello world' }],
    frames: [],
    comments: [],
    chapters: [],
    ocrResults: [],
    timeline: [],
    warnings: [],
  };
}

describe('AnalysisCache', () => {
  let cache: AnalysisCache;

  beforeEach(() => {
    vi.useFakeTimers();
    cache = new AnalysisCache({ ttlMs: 10_000, maxEntries: 3 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores and retrieves a value', () => {
    const result = createMockResult();
    cache.set('key1', result);
    expect(cache.get('key1')).toEqual(result);
  });

  it('returns undefined for missing keys', () => {
    expect(cache.get('nonexistent')).toBeUndefined();
  });

  it('expires entries after TTL', () => {
    cache.set('key1', createMockResult());
    expect(cache.get('key1')).toBeDefined();

    vi.advanceTimersByTime(10_001);
    expect(cache.get('key1')).toBeUndefined();
  });

  it('has() respects TTL', () => {
    cache.set('key1', createMockResult());
    expect(cache.has('key1')).toBe(true);

    vi.advanceTimersByTime(10_001);
    expect(cache.has('key1')).toBe(false);
  });

  it('has() returns false for missing keys', () => {
    expect(cache.has('nonexistent')).toBe(false);
  });

  it('evicts oldest entry when maxEntries reached', () => {
    cache.set('key1', createMockResult('Video 1'));
    vi.advanceTimersByTime(1);
    cache.set('key2', createMockResult('Video 2'));
    vi.advanceTimersByTime(1);
    cache.set('key3', createMockResult('Video 3'));
    vi.advanceTimersByTime(1);

    // Adding a 4th should evict key1 (oldest)
    cache.set('key4', createMockResult('Video 4'));

    expect(cache.get('key1')).toBeUndefined();
    expect(cache.get('key2')).toBeDefined();
    expect(cache.get('key3')).toBeDefined();
    expect(cache.get('key4')).toBeDefined();
  });

  it('does not evict when updating existing key', () => {
    cache.set('key1', createMockResult('Video 1'));
    cache.set('key2', createMockResult('Video 2'));
    cache.set('key3', createMockResult('Video 3'));

    // Updating key1 should not evict anything
    cache.set('key1', createMockResult('Video 1 Updated'));

    expect(cache.get('key1')?.metadata.title).toBe('Video 1 Updated');
    expect(cache.get('key2')).toBeDefined();
    expect(cache.get('key3')).toBeDefined();
  });

  it('tracks hit and miss stats', () => {
    cache.set('key1', createMockResult());

    cache.get('key1'); // hit
    cache.get('key1'); // hit
    cache.get('missing'); // miss

    const stats = cache.stats();
    expect(stats.hits).toBe(2);
    expect(stats.misses).toBe(1);
    expect(stats.size).toBe(1);
  });

  it('counts expired lookups as misses', () => {
    cache.set('key1', createMockResult());
    vi.advanceTimersByTime(10_001);

    cache.get('key1'); // miss (expired)

    expect(cache.stats().misses).toBe(1);
    expect(cache.stats().hits).toBe(0);
  });

  it('clear() resets everything', () => {
    cache.set('key1', createMockResult());
    cache.get('key1'); // hit

    cache.clear();

    expect(cache.stats()).toEqual({ size: 0, hits: 0, misses: 0 });
    expect(cache.get('key1')).toBeUndefined(); // miss after clear
  });

  it('uses default options when none provided', () => {
    const defaultCache = new AnalysisCache();
    defaultCache.set('key1', createMockResult());
    expect(defaultCache.get('key1')).toBeDefined();
  });
});

describe('cacheKey', () => {
  it('returns a deterministic hex string', () => {
    const key1 = cacheKey('https://example.com/video.mp4');
    const key2 = cacheKey('https://example.com/video.mp4');
    expect(key1).toBe(key2);
    expect(key1).toHaveLength(16);
    expect(key1).toMatch(/^[a-f0-9]{16}$/);
  });

  it('produces different keys for different URLs', () => {
    const key1 = cacheKey('https://example.com/video1.mp4');
    const key2 = cacheKey('https://example.com/video2.mp4');
    expect(key1).not.toBe(key2);
  });

  it('produces different keys for different params', () => {
    const key1 = cacheKey('https://example.com/video.mp4', { detail: 'brief' });
    const key2 = cacheKey('https://example.com/video.mp4', { detail: 'detailed' });
    expect(key1).not.toBe(key2);
  });

  it('produces same key regardless of param order', () => {
    const key1 = cacheKey('https://example.com/video.mp4', { a: 1, b: 2 });
    const key2 = cacheKey('https://example.com/video.mp4', { b: 2, a: 1 });
    expect(key1).toBe(key2);
  });

  it('treats an undefined maxFrames as absent (adaptive-default identity)', () => {
    const url = 'https://example.com/video.mp4';
    expect(cacheKey(url, { detail: 'standard', maxFrames: undefined })).toBe(
      cacheKey(url, { detail: 'standard' }),
    );
  });

  it('keys an explicit maxFrames separately from the adaptive default', () => {
    const url = 'https://example.com/video.mp4';
    expect(cacheKey(url, { detail: 'standard', maxFrames: 20 })).not.toBe(
      cacheKey(url, { detail: 'standard' }),
    );
  });

  it('handles URL without params', () => {
    const key = cacheKey('https://example.com/video.mp4');
    expect(key).toHaveLength(16);
  });

  describe('local file inputs', () => {
    let tmp: string;
    let videoPath: string;

    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), 'cache-key-'));
      videoPath = join(tmp, 'clip.mp4');
      writeFileSync(videoPath, 'a');
    });

    afterEach(() => {
      rmSync(tmp, { recursive: true, force: true });
    });

    it('produces a different key when the file size changes', () => {
      const before = cacheKey(videoPath);
      writeFileSync(videoPath, 'aaaa');
      const after = cacheKey(videoPath);
      expect(after).not.toBe(before);
    });

    it('produces a different key when only mtime changes', () => {
      const before = cacheKey(videoPath);
      // Bump mtime by 5 seconds without changing size
      const future = new Date(Date.now() + 5000);
      utimesSync(videoPath, future, future);
      const after = cacheKey(videoPath);
      expect(after).not.toBe(before);
    });

    it('produces the same key for the same file across calls', () => {
      const a = cacheKey(videoPath);
      const b = cacheKey(videoPath);
      expect(a).toBe(b);
    });

    it('falls back to path-only key when the file is missing', () => {
      const missing = join(tmp, 'does-not-exist.mp4');
      const key = cacheKey(missing);
      expect(key).toHaveLength(16);
    });
  });
});

describe('AnalysisCache release', () => {
  // `release` frees the frame temp dir backing an entry. It must run exactly
  // once, when — and only when — the cache can no longer serve that entry.
  let cache: AnalysisCache;

  beforeEach(() => {
    vi.useFakeTimers();
    cache = new AnalysisCache({ ttlMs: 10_000, maxEntries: 2 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is not called while the entry is still served', () => {
    const release = vi.fn();
    cache.set('a', createMockResult(), release);
    expect(cache.get('a')).toBeDefined();
    expect(cache.has('a')).toBe(true);
    expect(release).not.toHaveBeenCalled();
  });

  it('is called when the entry expires and is read', () => {
    const release = vi.fn();
    cache.set('a', createMockResult(), release);
    vi.advanceTimersByTime(10_001);
    expect(cache.get('a')).toBeUndefined();
    expect(release).toHaveBeenCalledOnce();
  });

  it('is called at expiry with no further cache access (idle server)', () => {
    const release = vi.fn();
    cache.set('a', createMockResult(), release);
    vi.advanceTimersByTime(9_999);
    expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(release).toHaveBeenCalledOnce();
    expect(cache.stats().size).toBe(0);
  });

  it('is called at the expiry of each entry, not on a shared sweep tick', () => {
    const releaseA = vi.fn();
    const releaseB = vi.fn();
    cache.set('a', createMockResult(), releaseA);
    vi.advanceTimersByTime(3_000);
    cache.set('b', createMockResult(), releaseB);
    vi.advanceTimersByTime(7_000); // t = 10s: a's deadline
    expect(releaseA).toHaveBeenCalledOnce();
    expect(releaseB).not.toHaveBeenCalled();
    vi.advanceTimersByTime(3_000); // t = 13s: b's deadline
    expect(releaseB).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(60_000);
    expect(releaseA).toHaveBeenCalledOnce();
    expect(releaseB).toHaveBeenCalledOnce();
  });

  it('does not expire a replacement entry at the old deadline', () => {
    const release = vi.fn();
    cache.set('a', createMockResult(), release);
    vi.advanceTimersByTime(5_000);
    cache.set('a', createMockResult('Refreshed'));
    expect(release).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(5_000); // the first entry's deadline
    expect(cache.get('a')?.metadata.title).toBe('Refreshed');
  });

  it('is called on capacity eviction, for the evicted entry only', () => {
    const releaseA = vi.fn();
    const releaseB = vi.fn();
    cache.set('a', createMockResult(), releaseA);
    vi.advanceTimersByTime(1);
    cache.set('b', createMockResult(), releaseB);
    cache.set('c', createMockResult());
    expect(releaseA).toHaveBeenCalledOnce();
    expect(releaseB).not.toHaveBeenCalled();
  });

  it('is called when the key is replaced (forceRefresh)', () => {
    const release = vi.fn();
    cache.set('a', createMockResult(), release);
    cache.set('a', createMockResult('Refreshed'));
    expect(release).toHaveBeenCalledOnce();
    expect(cache.get('a')?.metadata.title).toBe('Refreshed');
  });

  it('is called for every entry on clear()', () => {
    const releaseA = vi.fn();
    const releaseB = vi.fn();
    cache.set('a', createMockResult(), releaseA);
    cache.set('b', createMockResult(), releaseB);
    cache.clear();
    expect(releaseA).toHaveBeenCalledOnce();
    expect(releaseB).toHaveBeenCalledOnce();
  });
});

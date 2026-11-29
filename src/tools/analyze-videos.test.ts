import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureToolExecute,
  generateTestClip,
  imageCount,
  noProgress,
  recordingAdapter,
} from '../../test/helpers/index.js';
import { clearAdapters, registerAdapter } from '../adapters/adapter.interface.js';
import type { IVideoAdapter } from '../adapters/adapter.interface.js';
import type { IAdapterCapabilities } from '../types.js';
import { resolveAnalyzeParams } from './analyze-core.js';
import { registerAnalyzeVideo } from './analyze-video.js';
import { runBatch } from './analyze-videos.js';

/** Adapter that only handles URLs containing "good"; anything else is unsupported. */
function selectiveAdapter(): IVideoAdapter {
  const capabilities: IAdapterCapabilities = {
    transcript: true,
    metadata: true,
    comments: false,
    chapters: false,
    aiSummary: false,
    videoDownload: false,
  };
  return {
    name: 'loom',
    capabilities,
    canHandle: (url: string) => url.includes('good'),
    getMetadata: vi.fn().mockResolvedValue({
      platform: 'loom',
      title: 'Mock',
      duration: 10,
      durationFormatted: '0:10',
      url: 'mock',
    }),
    getTranscript: vi.fn().mockResolvedValue([{ time: '0:01', text: 'hello' }]),
    getComments: vi.fn().mockResolvedValue([]),
    getChapters: vi.fn().mockResolvedValue([]),
    getAiSummary: vi.fn().mockResolvedValue(null),
    downloadVideo: vi.fn().mockResolvedValue(null),
  };
}

describe('runBatch', () => {
  beforeEach(() => clearAdapters());
  afterEach(() => clearAdapters());

  it('captures per-item failures without aborting the batch and aggregates a summary', async () => {
    registerAdapter(selectiveAdapter());
    const params = resolveAnalyzeParams({ detail: 'brief' });

    const sources = [
      'https://www.loom.com/share/good-1',
      'https://www.loom.com/share/bad-x',
      'https://www.loom.com/share/good-2',
    ];
    const { summary, results } = await runBatch(sources, params, undefined, 2);

    expect(summary).toEqual({ total: 3, ok: 2, failed: 1, concurrency: 2 });

    // Order is preserved.
    expect(results.map((r) => r.source)).toEqual(sources);

    // The unsupported source fails structurally; the others succeed.
    const bad = results[1];
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/unsupported/i);

    const good = results[0];
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.title).toBe('Mock');
      expect(good.transcriptEntries).toBe(1);
      expect(good.frameCount).toBe(0); // brief → no frames
    }
  });

  it('includes field-filtered data only when fields are requested', async () => {
    registerAdapter(selectiveAdapter());
    const params = resolveAnalyzeParams({ detail: 'brief' });

    const withoutFields = await runBatch(
      ['https://www.loom.com/share/good-nofields'],
      params,
      undefined,
      1,
    );
    const w0 = withoutFields.results[0];
    expect(w0.ok && w0.data).toBeUndefined();

    const withFields = await runBatch(
      ['https://www.loom.com/share/good-fields'],
      params,
      ['metadata'],
      1,
    );
    const f0 = withFields.results[0];
    expect(f0.ok).toBe(true);
    if (f0.ok) expect(f0.data?.metadata?.title).toBe('Mock');
  });
});

describe('batch results stay servable from the cache', () => {
  let clip: string;

  beforeAll(async () => {
    clip = join(mkdtempSync(join(tmpdir(), 'batch-cache-')), 'clip.mp4');
    await generateTestClip(clip, 3);
  });

  afterEach(() => {
    clearAdapters();
  });

  it('a later analyze_video of a batched source still gets its images', async () => {
    // The batch used to delete each item's frame dir as soon as it finished,
    // while the cache entry pointing at those frames lived on — so this cache
    // hit returned frameCount N with zero images.
    const { adapter, tempDirs } = recordingAdapter(clip);
    registerAdapter(adapter);
    const source = `/videos/batch-${Date.now()}.mp4`;
    const options = { ocrLanguage: 'eng' };

    const { results } = await runBatch([source], resolveAnalyzeParams(options), undefined, 1);
    expect(results[0].ok).toBe(true);

    const single = await captureToolExecute(registerAnalyzeVideo)(
      { url: source, options },
      noProgress,
    );
    expect(tempDirs).toHaveLength(1); // the second call was a cache hit
    expect(imageCount(single)).toBeGreaterThan(0);

    // The kept dir holds only the emitted frames: no video, no audio.wav.
    expect(existsSync(tempDirs[0])).toBe(true);
    const files = readdirSync(tempDirs[0]);
    expect(files.length).toBe(imageCount(single));
    expect(files.every((f) => f.endsWith('.jpg'))).toBe(true);
    expect(files).not.toContain('clip.mp4');
  });
});

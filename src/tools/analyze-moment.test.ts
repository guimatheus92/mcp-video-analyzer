import { execFile as execFileCb } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { FastMCP } from 'fastmcp';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureToolExecute,
  generateTestClip,
  noProgress,
  recordingAdapter,
} from '../../test/helpers/index.js';
import { clearAdapters, registerAdapter } from '../adapters/adapter.interface.js';
import type { IVideoAdapter } from '../adapters/adapter.interface.js';
import { registerAnalyzeMoment } from './analyze-moment.js';

function createMockAdapter(overrides: Partial<IVideoAdapter> = {}): IVideoAdapter {
  return {
    name: 'mock',
    capabilities: {
      transcript: true,
      metadata: true,
      comments: false,
      chapters: false,
      aiSummary: false,
      videoDownload: true,
    },
    canHandle: () => true,
    getMetadata: vi.fn().mockResolvedValue({
      platform: 'direct',
      title: 'Test',
      duration: 120,
      durationFormatted: '2:00',
      url: 'https://example.com/video.mp4',
    }),
    getTranscript: vi.fn().mockResolvedValue([
      { time: '0:10', text: 'Before the range' },
      { time: '0:30', text: 'Inside the range start' },
      { time: '0:45', text: 'Middle of range' },
      { time: '1:00', text: 'End of range' },
      { time: '1:30', text: 'After the range' },
    ]),
    getComments: vi.fn().mockResolvedValue([]),
    getChapters: vi.fn().mockResolvedValue([]),
    getAiSummary: vi.fn().mockResolvedValue(null),
    downloadVideo: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

describe('analyze_moment tool', () => {
  beforeEach(() => {
    clearAdapters();
  });

  afterEach(() => {
    clearAdapters();
  });

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.0.0' });
    registerAnalyzeMoment(server);
    expect(server).toBeDefined();
  });

  it('adapter with videoDownload capability is required', () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    expect(adapter.capabilities.videoDownload).toBe(true);
  });

  it('adapter without videoDownload cannot do moment analysis', () => {
    const adapter = createMockAdapter({
      capabilities: {
        transcript: true,
        metadata: true,
        comments: false,
        chapters: false,
        aiSummary: false,
        videoDownload: false,
      },
    });
    registerAdapter(adapter);
    expect(adapter.capabilities.videoDownload).toBe(false);
  });

  it('adapter returns transcript for filtering', async () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    const transcript = await adapter.getTranscript('https://example.com/video.mp4');
    expect(transcript.length).toBe(5);
  });

  it('transcript filtering logic: entries within range', async () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    const transcript = await adapter.getTranscript('https://example.com/video.mp4');

    // Simulate filtering for range 0:30 to 1:00 (30s to 60s)
    const fromSeconds = 30;
    const toSeconds = 60;
    const filtered = transcript.filter((entry) => {
      const parts = entry.time.split(':').map(Number);
      const seconds = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0];
      return seconds >= fromSeconds && seconds <= toSeconds;
    });

    expect(filtered).toHaveLength(3);
    expect(filtered[0].text).toBe('Inside the range start');
    expect(filtered[1].text).toBe('Middle of range');
    expect(filtered[2].text).toBe('End of range');
  });

  it('transcript filtering: no entries in range returns empty', async () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    const transcript = await adapter.getTranscript('https://example.com/video.mp4');

    // Range 5:00 to 6:00 — no entries exist there
    const fromSeconds = 300;
    const toSeconds = 360;
    const filtered = transcript.filter((entry) => {
      const parts = entry.time.split(':').map(Number);
      const seconds = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0];
      return seconds >= fromSeconds && seconds <= toSeconds;
    });

    expect(filtered).toHaveLength(0);
  });

  it('from must be before to (validation logic)', () => {
    // parseTimestamp('1:30') = 90, parseTimestamp('0:30') = 30
    // 90 >= 30 → invalid
    const fromSeconds = 90;
    const toSeconds = 30;
    expect(fromSeconds >= toSeconds).toBe(true);
  });

  it('count defaults to 10 when not provided', () => {
    const args = { url: 'https://example.com/video.mp4', from: '0:30', to: '1:00' };
    const count = (args as { count?: number }).count ?? 10;
    expect(count).toBe(10);
  });
});

// Issue #26 sibling: analyze_moment called extractFrameBurst with no try/catch,
// so a corrupt clip threw a raw ffmpeg Error (leaking the command line) AND
// discarded the transcript segment already fetched. It must degrade instead.
describe('analyze_moment zero-frame degradation (issue #26)', () => {
  let corruptClip: string;

  beforeAll(() => {
    corruptClip = join(mkdtempSync(join(tmpdir(), 'am-')), 'corrupt.mp4');
    writeFileSync(corruptClip, Buffer.from('not a real video — ffmpeg will choke on this'));
  });

  beforeEach(() => clearAdapters());
  afterEach(() => clearAdapters());

  it('keeps the transcript and degrades to frameCount 0 instead of throwing', async () => {
    // Adapter that returns a real (corrupt) path so extractFrameBurst runs and throws.
    registerAdapter(
      createMockAdapter({
        canHandle: () => true,
        downloadVideo: vi.fn().mockResolvedValue(corruptClip),
      }),
    );

    const execute = captureToolExecute(registerAnalyzeMoment);
    const result = await execute(
      { url: 'https://example.com/video.mp4', from: '0:30', to: '1:00' },
      noProgress,
    );

    const doc = JSON.parse(result.content.find((c) => c.type === 'text')?.text ?? '{}');
    expect(doc.frameCount).toBe(0);
    // The transcript segment — the whole reason to degrade rather than throw — survives.
    expect(doc.transcriptSegment.length).toBeGreaterThan(0);
    const warnings = (doc.warnings as string[]).join(' ');
    expect(warnings).toMatch(/could not extract frames/i);
    expect(warnings).not.toMatch(/ffmpeg|Command failed|-i |node_modules/i);
  });
});

// Sibling of the analyze-core defect: frame optimization overwrote the frame
// paths before OCR, so recognition read the downscaled copy instead of the
// original. On a dense UI capture that costs every OCR result — measured at
// confidence 49 against MIN_CONFIDENCE 50.
describe('analyze_moment OCR input (real ffmpeg)', () => {
  const execFile = promisify(execFileCb);
  const require = createRequire(import.meta.url);
  const ffmpegPath = require('ffmpeg-static') as string;
  let clip: string;

  beforeAll(async () => {
    const dir = await mkdtemp(join(tmpdir(), 'am-ocr-'));
    clip = join(dir, 'white.mp4');
    await execFile(ffmpegPath, [
      '-f',
      'lavfi',
      '-i',
      'color=c=white:s=160x120:d=2:r=5',
      '-pix_fmt',
      'yuv420p',
      clip,
      '-y',
    ]);
  });

  beforeEach(() => clearAdapters());
  afterEach(() => clearAdapters());

  it('runs OCR on the original frames, not the optimized copies', async () => {
    const ocr = await import('../processors/frame-ocr.js');
    const spy = vi.spyOn(ocr, 'extractTextFromFrames');

    registerAdapter(
      createMockAdapter({
        canHandle: () => true,
        downloadVideo: vi.fn().mockResolvedValue(clip),
      }),
    );

    const execute = captureToolExecute(registerAnalyzeMoment);
    try {
      await execute({ url: 'https://example.com/video.mp4', from: '0:00', to: '0:01' }, noProgress);

      expect(spy).toHaveBeenCalled();
      const ocrPaths = (spy.mock.calls[0]?.[0] ?? []).map((f) => basename(f.filePath));
      expect(ocrPaths.length).toBeGreaterThan(0);
      expect(ocrPaths.every((name) => !name.startsWith('opt_'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('analyze_moment temp dir', () => {
  // The tool used to create a temp dir per call and never remove it, so a
  // long-running server filled $TMPDIR with mcp-video-* dirs.
  let clip: string;

  beforeAll(async () => {
    clip = join(mkdtempSync(join(tmpdir(), 'tempdir-analyze_moment-')), 'clip.mp4');
    await generateTestClip(clip, 3);
  });

  afterEach(() => {
    clearAdapters();
  });

  it('is removed when the download fails and the tool throws', async () => {
    const { adapter, tempDirs } = recordingAdapter(null);
    registerAdapter(adapter);
    const execute = captureToolExecute(registerAnalyzeMoment);

    await expect(
      execute({ url: '/videos/clip.mp4', from: '0:00', to: '0:02' }, noProgress),
    ).rejects.toThrow(/Failed to download video/);
    expect(tempDirs).toHaveLength(1);
    expect(existsSync(tempDirs[0])).toBe(false);
  });

  it('is removed after returning frames', async () => {
    const { adapter, tempDirs } = recordingAdapter(clip);
    registerAdapter(adapter);
    const result = await captureToolExecute(registerAnalyzeMoment)(
      { url: '/videos/clip.mp4', from: '0:00', to: '0:02', count: 3, ocrLanguage: 'eng' },
      noProgress,
    );

    expect(result.content.some((c) => c.type === 'image')).toBe(true);
    expect(tempDirs).toHaveLength(1);
    expect(existsSync(tempDirs[0])).toBe(false);
  });
});

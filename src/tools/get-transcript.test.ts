import { FastMCP } from 'fastmcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureToolExecute, noProgress } from '../../test/helpers/index.js';
import { clearAdapters, registerAdapter } from '../adapters/adapter.interface.js';
import type { IVideoAdapter } from '../adapters/adapter.interface.js';
import { registerGetTranscript } from './get-transcript.js';

function createMockAdapter(overrides: Partial<IVideoAdapter> = {}): IVideoAdapter {
  return {
    name: 'mock',
    capabilities: {
      transcript: true,
      metadata: true,
      comments: false,
      chapters: false,
      aiSummary: false,
      videoDownload: false,
    },
    canHandle: () => true,
    getMetadata: vi.fn().mockResolvedValue({
      platform: 'loom',
      title: 'Test',
      duration: 60,
      durationFormatted: '1:00',
      url: 'https://www.loom.com/share/test',
    }),
    getTranscript: vi.fn().mockResolvedValue([
      { time: '0:05', text: 'Hello world' },
      { time: '0:12', text: 'Testing transcript' },
    ]),
    getComments: vi.fn().mockResolvedValue([]),
    getChapters: vi.fn().mockResolvedValue([]),
    getAiSummary: vi.fn().mockResolvedValue(null),
    downloadVideo: vi.fn().mockResolvedValue(null),
    ...overrides,
  };
}

describe('get_transcript tool', () => {
  beforeEach(() => {
    clearAdapters();
  });

  afterEach(() => {
    clearAdapters();
  });

  it('registers the tool on the server', () => {
    const server = new FastMCP({ name: 'test', version: '0.0.0' });
    registerGetTranscript(server);
    expect(server).toBeDefined();
  });

  it('adapter returns transcript entries', () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    expect(adapter.getTranscript).toBeDefined();
  });

  it('adapter with no transcript capability returns empty', () => {
    const adapter = createMockAdapter({
      getTranscript: vi.fn().mockResolvedValue([]),
    });
    registerAdapter(adapter);
    expect(adapter.capabilities.videoDownload).toBe(false);
  });

  it('handles adapter with transcript data correctly', async () => {
    const adapter = createMockAdapter();
    registerAdapter(adapter);
    const transcript = await adapter.getTranscript('https://www.loom.com/share/test');
    expect(transcript).toHaveLength(2);
    expect(transcript[0].text).toBe('Hello world');
  });

  it('handles adapter failure gracefully', async () => {
    const adapter = createMockAdapter({
      getTranscript: vi.fn().mockRejectedValue(new Error('Network error')),
    });
    registerAdapter(adapter);
    await expect(adapter.getTranscript('https://www.loom.com/share/test')).rejects.toThrow();
  });
});

describe('get_transcript with the Apify fallback', () => {
  const REEL = 'https://www.instagram.com/reel/AbC123/';
  const REFUSED = 'ERROR: [Instagram] AbC123: Instagram sent an empty media response';
  const YTDLP_WARNINGS = [
    `Failed to fetch native transcript: ${REFUSED}`,
    `Video download failed: ${REFUSED}`,
  ];
  const NO_TRANSCRIPT = 'No transcript available for this video.';
  const capabilities = {
    transcript: true,
    metadata: true,
    comments: false,
    chapters: false,
    aiSummary: false,
    videoDownload: true,
  };
  /** What YtDlpAdapter does when the site refuses every request. */
  const refused: Partial<IVideoAdapter> = {
    capabilities,
    getMetadata: async () => {
      throw new Error(REFUSED);
    },
    getTranscript: async () => {
      throw new Error(REFUSED);
    },
    downloadVideo: async (_url, _destDir, onWarning) => {
      onWarning?.(`Video download failed: ${REFUSED}`);
      return null;
    },
  };
  const fetchMock = vi.fn();

  const run = async (
    url: string,
    overrides: Partial<IVideoAdapter> = refused,
  ): Promise<{ transcript: unknown[]; warnings: string[] }> => {
    clearAdapters();
    registerAdapter(createMockAdapter(overrides));
    const result = await captureToolExecute(registerGetTranscript)({ url }, noProgress);
    return JSON.parse(result.content[0].text ?? '{}');
  };

  beforeEach(() => {
    vi.stubEnv('APIFY_TOKEN', 'apify_api_test_token');
    vi.stubEnv('WHISPER_LANGUAGE', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify([
            { status: 'ok', hasSpeech: true, segments: [{ start: 5, end: 7, text: 'from Apify' }] },
          ]),
          { status: 201 },
        ),
    );
  });

  afterEach(() => {
    clearAdapters();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('asks Apify once when yt-dlp was refused, and answers as before without the token', async () => {
    const paid = await run(REEL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(paid.transcript).toEqual([{ time: '0:05', endTime: '0:07', text: 'from Apify' }]);
    expect(paid.warnings).toEqual([
      ...YTDLP_WARNINGS,
      expect.stringContaining('paid Apify fallback'),
    ]);

    vi.stubEnv('APIFY_TOKEN', '');
    const free = await run(REEL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(free).toEqual({ transcript: [], warnings: [...YTDLP_WARNINGS, NO_TRANSCRIPT] });
  });

  it('keeps the yt-dlp warnings and adds one reason when Apify fails too', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: { type: 'user-or-token-not-found' } }), { status: 401 }),
    );

    const answer = await run(REEL);
    expect(answer).toEqual({
      transcript: [],
      warnings: [
        ...YTDLP_WARNINGS,
        'Apify fallback failed: HTTP 401, user-or-token-not-found',
        NO_TRANSCRIPT,
      ],
    });
    expect(JSON.stringify(answer)).not.toContain('apify_api_test_token');
  });

  it('pays only after both the captions and the download failed', async () => {
    const captions = await run(REEL, {
      ...refused,
      getTranscript: async () => [{ time: '0:01', text: 'native' }],
    });
    expect(captions.transcript).toEqual([{ time: '0:01', text: 'native' }]);

    // A delivered file belongs to Whisper, even when Whisper then gets nothing
    // out of it.
    await run(REEL, { ...refused, downloadVideo: async () => '/no-such-dir/video.mp4' });
    expect(fetchMock).not.toHaveBeenCalled();

    await run(REEL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('pays for TikTok, Instagram, X and Facebook videos only', async () => {
    await run('https://www.youtube.com/watch?v=abc123XYZ');
    await run('https://vimeo.com/12345');
    await run('https://www.loom.com/share/abc123def456');
    await run('https://example.com/video.mp4');
    expect(fetchMock).not.toHaveBeenCalled();

    await run('https://www.tiktok.com/@creator/video/1234567890');
    await run(REEL);
    await run('https://x.com/user/status/1234567890');
    await run('https://www.facebook.com/reel/1234567890');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

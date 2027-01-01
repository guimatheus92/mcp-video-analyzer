import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITranscriptEntry } from '../types.js';
import { apifyFallback, apifyFallbackApplies } from './apify.js';

const TOKEN = 'apify_api_test_token';
const REEL = 'https://www.instagram.com/reel/AbC123/';

function jsonResponse(body: unknown, status = 201): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const okRow = {
  status: 'ok',
  hasSpeech: true,
  segments: [
    { start: 0, end: 3.2, text: 'Three things I changed' },
    { start: 65.5, end: 67, text: ' to sleep\nbetter ' },
  ],
};

describe('apifyFallbackApplies', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is true for a supported video once the token is set', () => {
    vi.stubEnv('APIFY_TOKEN', TOKEN);
    expect(apifyFallbackApplies(REEL)).toBe(true);
  });

  it('is false for a source the Actor is not used for', () => {
    vi.stubEnv('APIFY_TOKEN', TOKEN);
    expect(apifyFallbackApplies('https://www.youtube.com/watch?v=abc123XYZ')).toBe(false);
  });

  it('is false when the token is unset, empty, or whitespace-only', () => {
    vi.stubEnv('APIFY_TOKEN', '');
    expect(apifyFallbackApplies(REEL)).toBe(false);
    vi.stubEnv('APIFY_TOKEN', '   ');
    expect(apifyFallbackApplies(REEL)).toBe(false);
    delete process.env.APIFY_TOKEN;
    expect(apifyFallbackApplies(REEL)).toBe(false);
  });
});

describe('apifyFallback', () => {
  const fetchMock = vi.fn();
  let warnings: string[];

  const ask = (language?: string): Promise<ITranscriptEntry[]> =>
    apifyFallback(REEL, language, (w) => warnings.push(w));
  const sentInput = (call: number): unknown => {
    const [, init] = fetchMock.mock.calls[call] as [string, RequestInit];
    return JSON.parse(String(init.body));
  };

  beforeEach(() => {
    warnings = [];
    vi.stubEnv('APIFY_TOKEN', `  ${TOKEN}  `);
    vi.stubEnv('WHISPER_LANGUAGE', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('starts one capped run for one video, with the token only in the Authorization header', async () => {
    fetchMock.mockResolvedValue(jsonResponse([okRow]));

    await ask();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://api.apify.com/v2/actors/aemon~video-to-text-for-ai/run-sync-get-dataset-items?timeout=180&maxTotalChargeUsd=0.05',
    );
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(init.redirect).toBe('error');
    expect(sentInput(0)).toEqual({ urls: [REEL], maxVideosPerUrl: 1 });
  });

  it('maps segments to transcript entries and says that the source was paid', async () => {
    fetchMock.mockResolvedValue(jsonResponse([okRow]));

    await expect(ask()).resolves.toEqual([
      { time: '0:00', endTime: '0:03', text: 'Three things I changed' },
      { time: '1:05', endTime: '1:07', text: 'to sleep better' },
    ]);
    expect(warnings).toEqual([
      'Transcript generated via the paid Apify fallback because yt-dlp could not fetch this video. Updating yt-dlp or setting YTDLP_COOKIES may fix that for free.',
    ]);
  });

  it('keeps a segment without a usable end and drops segments without text or start', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        {
          ...okRow,
          segments: [
            { start: 4, end: 4, text: 'no length' },
            { start: 5, text: '   ' },
            { start: '6', end: 7, text: 'start is not a number' },
            { start: -1, end: 1, text: 'negative' },
            { text: 'no start' },
            null,
          ],
        },
      ]),
    );

    await expect(ask()).resolves.toEqual([{ time: '0:04', text: 'no length' }]);
  });

  it('passes on the per-call language, then WHISPER_LANGUAGE, and only one the Actor knows', async () => {
    vi.stubEnv('WHISPER_LANGUAGE', 'pt');
    fetchMock.mockImplementation(async () => jsonResponse([okRow]));

    await ask('DE');
    await ask();
    await ask('klingon');

    expect(sentInput(0)).toEqual({ urls: [REEL], maxVideosPerUrl: 1, language: 'de' });
    expect(sentInput(1)).toEqual({ urls: [REEL], maxVideosPerUrl: 1, language: 'pt' });
    expect(sentInput(2)).toEqual({ urls: [REEL], maxVideosPerUrl: 1 });
  });

  it('reports a video without speech as that, not as a failure', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([{ status: 'ok', hasSpeech: false, text: '', segments: [] }]),
    );

    await expect(ask()).resolves.toEqual([]);
    expect(warnings).toEqual(['Apify fallback: this video has no speech.']);
  });

  it.each([
    [
      'a rejected token',
      jsonResponse({ error: { type: 'user-or-token-not-found', message: TOKEN } }, 401),
      'HTTP 401, user-or-token-not-found',
    ],
    [
      'no credit left',
      jsonResponse({ error: { type: 'not-enough-usage-to-run-paid-actor' } }, 402),
      'HTTP 402, not-enough-usage-to-run-paid-actor',
    ],
    [
      'an error type that is not a slug',
      jsonResponse({ error: { type: 'a b\nc' } }, 400),
      'HTTP 400',
    ],
    ['an HTML error page', new Response('<html>502</html>', { status: 502 }), 'HTTP 502'],
    [
      'malformed JSON',
      new Response('[{"status":"ok"', { status: 201 }),
      'HTTP 201 with a non-JSON body',
    ],
    ['a reply that is no list', jsonResponse({ data: [] }), 'the reply was not a list of results'],
    ['a run stopped by its spending limit', jsonResponse([]), 'the run ended without a result'],
    [
      'an error row',
      jsonResponse([{ status: 'error', errorCode: 'PRIVATE', error: 'The video is private.' }]),
      'PRIVATE: The video is private.',
    ],
    [
      'an error row without a reason',
      jsonResponse([{ status: 'error' }]),
      'the video could not be read',
    ],
    ['a row without a status', jsonResponse([{ text: 'hi' }]), 'the result had no known status'],
    ['an empty row', jsonResponse([null]), 'the result had no known status'],
    [
      'speech without segments',
      jsonResponse([{ status: 'ok', hasSpeech: true, text: 'hi' }]),
      'the result had no readable segments',
    ],
  ])('turns %s into one warning and no transcript, without a retry', async (_case, reply, why) => {
    fetchMock.mockResolvedValue(reply);

    await expect(ask()).resolves.toEqual([]);
    expect(warnings).toEqual([`Apify fallback failed: ${why}`]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps remote error text on one bounded line', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        {
          status: 'error',
          errorCode: 'DOWNLOAD_FAILED',
          error: `refused\r\nFAKE LOG LINE\u0000 ${'x'.repeat(500)}`,
        },
      ]),
    );

    await ask();
    expect(warnings[0]).toContain('DOWNLOAD_FAILED: refused FAKE LOG LINE xxx');
    expect(warnings[0].length).toBeLessThan(220);
  });

  it('surfaces a transport failure', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(ask()).resolves.toEqual([]);
    expect(warnings).toEqual(['Apify fallback failed: fetch failed']);
  });

  it('gives up on a stalled run after 210 seconds, not before', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fetchMock.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      );

      const pending = ask();
      await vi.advanceTimersByTimeAsync(209_999);
      expect(warnings).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toEqual([]);
      expect(warnings).toEqual(['Apify fallback failed: no reply within 210 seconds']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never sends or prints a token that fetch would quote in its own error', async () => {
    vi.stubEnv('APIFY_TOKEN', 'apify_api_first\nsecond');

    await expect(ask()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnings).toEqual(['Apify fallback failed: APIFY_TOKEN contains invalid characters']);
  });

  it('sends nothing without a token', async () => {
    vi.stubEnv('APIFY_TOKEN', '');

    await expect(ask()).resolves.toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(warnings).toEqual(['Apify fallback failed: APIFY_TOKEN is not set']);
  });
});

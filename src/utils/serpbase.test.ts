import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SerpBaseError,
  fetchSerpBaseTranscript,
  serpBaseApiKey,
  serpBaseFailureNote,
} from './serpbase.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('serpBaseApiKey', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('is undefined when unset, empty, or whitespace-only', () => {
    vi.stubEnv('SERPBASE_API_KEY', '');
    delete process.env.SERPBASE_API_KEY;
    expect(serpBaseApiKey()).toBeUndefined();
    vi.stubEnv('SERPBASE_API_KEY', '');
    expect(serpBaseApiKey()).toBeUndefined();
    vi.stubEnv('SERPBASE_API_KEY', '   ');
    expect(serpBaseApiKey()).toBeUndefined();
  });

  it('trims the configured key', () => {
    vi.stubEnv('SERPBASE_API_KEY', '  sb_live_abc  ');
    expect(serpBaseApiKey()).toBe('sb_live_abc');
  });
});

describe('fetchSerpBaseTranscript', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubEnv('SERPBASE_API_KEY', 'sb_test_key');
    vi.stubEnv('SERPBASE_TIMEOUT_MS', '');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('posts the video id to /youtube/transcripts with the key in a header', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 0,
        request_id: 'r-abc',
        credits_charged: 2,
        transcript: [
          { start_seconds: 1.36, duration_seconds: 1.68, language: 'en', text: '[♪♪♪]' },
          { start_seconds: 65.5, duration_seconds: 2, language: 'en', text: ' real line ' },
        ],
      }),
    );

    const entries = await fetchSerpBaseTranscript('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.serpbase.dev/youtube/transcripts');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'X-API-Key': 'sb_test_key',
    });
    expect(init.redirect).toBe('error');
    expect(JSON.parse(String(init.body))).toEqual({ id: 'dQw4w9WgXcQ', hl: 'en' });

    expect(entries).toEqual([
      { time: '0:01', endTime: '0:03', text: '[♪♪♪]' },
      { time: '1:05', endTime: '1:07', text: 'real line' },
    ]);
  });

  it.each([
    ['https://www.youtube.com/watch?v=abc123XYZ', 'abc123XYZ'],
    ['https://m.youtube.com/watch?feature=share&v=abc123XYZ', 'abc123XYZ'],
    ['https://www.youtube.com/shorts/abc123XYZ', 'abc123XYZ'],
    ['https://www.youtube.com/live/abc123XYZ', 'abc123XYZ'],
    ['https://youtu.be/abc123XYZ?t=42', 'abc123XYZ'],
  ])('extracts the video id from %s', async (url, expectedId) => {
    fetchMock.mockImplementation(() => jsonResponse({ status: 0, transcript: [] }));

    await fetchSerpBaseTranscript(url);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ id: expectedId, hl: 'en' });
  });

  it.each([
    'https://vimeo.com/12345',
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/embed/abc123XYZ',
  ])('rejects %s before any billed request', async (url) => {
    await expect(fetchSerpBaseTranscript(url)).rejects.toThrow('single YouTube videos only');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('treats HTTP 200 with a non-zero envelope status as a failure, exposing status and request id', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 1001,
        error: 'invalid API key',
        credits_charged: 0,
        request_id: 'r-123',
      }),
    );

    const error = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ').catch((e) => e);

    expect(error).toBeInstanceOf(SerpBaseError);
    expect(error.message).toMatch(/status 1001.*invalid API key.*request_id r-123/);
    expect(error.message).not.toContain('sb_test_key');
    expect(error.envelopeStatus).toBe(1001);
    expect(error.requestId).toBe('r-123');
    expect(serpBaseFailureNote(error)).toBe('status 1001, request_id r-123');
  });

  it('reports an out-of-credits envelope instead of an empty transcript', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 1020, error: 'no credits left' }));

    const error = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ').catch((e) => e);
    expect(error.message).toContain('status 1020');
    expect(serpBaseFailureNote(error)).toBe('status 1020');
  });

  it('sanitizes remote error text and drops an invalid request id', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 1500,
        error: `rate limit\r\nFAKE LOG LINE ${'x'.repeat(200)}`,
        request_id: '../../etc/passwd',
      }),
    );

    const error = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ').catch((e) => e);
    expect(error.message).not.toMatch(/[\r\n]/);
    expect(error.message).not.toContain('etc/passwd');
    expect(error.message.length).toBeLessThan(200);
    expect(serpBaseFailureNote(error)).toBe('status 1500');
  });

  it('rejects a status-0 reply whose transcript array is missing', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 0, request_id: 'r-9' }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ')).rejects.toThrow(
      'no transcript array',
    );
  });

  it('asks for WHISPER_LANGUAGE first, then en when that track is unreadable', async () => {
    vi.stubEnv('WHISPER_LANGUAGE', 'pt');
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ status: 1502, error: 'internal server error' }))
      .mockResolvedValueOnce(
        jsonResponse({ status: 0, transcript: [{ start_seconds: 1, text: 'hello' }] }),
      );

    await expect(fetchSerpBaseTranscript('https://youtu.be/dQw4w9WgXcQ')).resolves.toHaveLength(1);
    const sent = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).hl);
    expect(sent).toEqual(['pt', 'en']);
  });

  it('does not try a second language after an account error', async () => {
    vi.stubEnv('WHISPER_LANGUAGE', 'pt');
    fetchMock.mockResolvedValue(jsonResponse({ status: 1001, error: 'invalid API key' }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/dQw4w9WgXcQ')).rejects.toThrow('1001');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('joins multi-line cues with a space, like the VTT path', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 0,
        transcript: [{ start_seconds: 1, text: 'front of the\nelephants' }],
      }),
    );

    const [entry] = await fetchSerpBaseTranscript('https://youtu.be/dQw4w9WgXcQ');
    expect(entry.text).toBe('front of the elephants');
  });

  it('surfaces a non-JSON error body', async () => {
    fetchMock.mockResolvedValue(new Response('<html>500</html>', { status: 500 }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ')).rejects.toThrow(
      'HTTP 500 with a non-JSON body',
    );
  });

  it('surfaces a transport failure instead of calling it a non-JSON body', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ')).rejects.toThrow(
      'fetch failed',
    );
  });

  it('aborts a stalled request after SERPBASE_TIMEOUT_MS', async () => {
    vi.stubEnv('SERPBASE_TIMEOUT_MS', '20');
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );

    const error = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ').catch((e) => e);
    expect(error.message).toBe('SerpBase request timed out after 20ms');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('coerces string counters, keeps a zero start, and drops malformed rows', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 0,
        transcript: [
          { start_seconds: '12.5', duration_seconds: '2', text: 'from strings' },
          { start_seconds: 0, duration_seconds: 0, text: 'at zero' },
          { start_seconds: 4, duration_seconds: 'abc', text: 'bad dur' },
          { start_seconds: 3, text: '' },
          { start_seconds: 6, text: '   ' },
          { text: 'no timestamp' },
          null,
          { start_seconds: -1, text: 'negative' },
        ],
      }),
    );

    const entries = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ');
    expect(entries).toEqual([
      { time: '0:12', endTime: '0:14', text: 'from strings' },
      { time: '0:00', text: 'at zero' },
      { time: '0:04', text: 'bad dur' },
    ]);
  });

  it('throws when rows arrived but none matched the field mapping', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 0,
        transcript: [
          { start: 1, text: 'renamed field' },
          { start_seconds: 'abc', text: 'bad timestamp' },
        ],
      }),
    );

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ')).rejects.toThrow(
      '2 transcript rows, none with text and start_seconds',
    );
  });

  it('refuses to call the API without a key', async () => {
    vi.stubEnv('SERPBASE_API_KEY', '');

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ')).rejects.toThrow(
      'SERPBASE_API_KEY is not set',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchSerpBaseTranscript, serpBaseApiKey } from './serpbase.js';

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

  it('is undefined for unset, empty, and whitespace-only values', () => {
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

    const entries = await fetchSerpBaseTranscript(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      1000,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.serpbase.dev/youtube/transcripts');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      'X-API-Key': 'sb_test_key',
    });
    expect(JSON.parse(String(init.body))).toEqual({ id: 'dQw4w9WgXcQ' });

    expect(entries).toEqual([
      { time: '0:01', endTime: '0:03', text: '[♪♪♪]' },
      { time: '1:05', endTime: '1:07', text: 'real line' },
    ]);
  });

  it('accepts shorts and youtu.be links, and rejects non-YouTube sources before any request', async () => {
    fetchMock.mockImplementation(() => jsonResponse({ status: 0, transcript: [] }));

    await fetchSerpBaseTranscript('https://www.youtube.com/shorts/abc123XYZ', 1000);
    await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(
      String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body),
    );
    expect(firstBody).toEqual({ id: 'abc123XYZ' });

    await expect(fetchSerpBaseTranscript('https://vimeo.com/12345', 1000)).rejects.toThrow(
      'single YouTube videos only',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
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

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000)).rejects.toThrow(
      /status 1001.*invalid API key.*request_id r-123/,
    );
  });

  it('reports an out-of-credits envelope instead of an empty transcript', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 1020, error: 'no credits left' }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000)).rejects.toThrow(
      'status 1020',
    );
  });

  it('rejects a status-0 reply whose transcript array is missing', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: 0, request_id: 'r-9' }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000)).rejects.toThrow(
      'no transcript array',
    );
  });

  it('surfaces a non-JSON error body', async () => {
    fetchMock.mockResolvedValue(new Response('<html>500</html>', { status: 500 }));

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000)).rejects.toThrow(
      'HTTP 500 with a non-JSON body',
    );
  });

  it('coerces string counters and drops malformed rows', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        status: 0,
        transcript: [
          { start_seconds: '12.5', duration_seconds: '2', text: 'from strings' },
          { start_seconds: 3, text: '' },
          { text: 'no timestamp' },
          null,
          { start_seconds: -1, text: 'negative' },
        ],
      }),
    );

    const entries = await fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000);
    expect(entries).toEqual([{ time: '0:12', endTime: '0:14', text: 'from strings' }]);
  });

  it('refuses to call the API without a key', async () => {
    vi.stubEnv('SERPBASE_API_KEY', '');

    await expect(fetchSerpBaseTranscript('https://youtu.be/abc123XYZ', 1000)).rejects.toThrow(
      'SERPBASE_API_KEY is not set',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

import { formatTimestamp } from '../processors/frame-extractor.js';
import type { ITranscriptEntry } from '../types.js';

/**
 * SerpBase YouTube transcript fallback.
 *
 * Nothing here touches the network unless `SERPBASE_API_KEY` is set, and the
 * adapter only calls it after yt-dlp is missing or its caption fetch failed —
 * so the default install behaves exactly as before.
 *
 * Contract, live-verified 2026-12-18 (2 credits per call):
 *   POST https://api.serpbase.dev/youtube/transcripts   {"id":"<video id>"}
 *   X-API-Key header (a query-string key is rejected)
 *   -> {"status":0,"request_id":"…","credits_charged":2,
 *       "transcript":[{"start_seconds":1.36,"duration_seconds":1.68,
 *                      "language":"en","text":"…"}]}
 * HTTP 200 alone is not success: the envelope's `status` decides (1000 params,
 * 1001 key, 1020 no credits, 1029 rate limited, 1502/1504 source unreadable).
 * A failed call is not billed, so the error is reported instead of being
 * mistaken for a caption-less video — an empty `transcript` is not produced
 * for an error.
 */

const SERPBASE_API_BASE = 'https://api.serpbase.dev';
// The docs example allows 60s; a long transcript is a slow upstream call.
const SERPBASE_TIMEOUT_MS = 60_000;

const YOUTUBE_ID_PATTERNS: RegExp[] = [
  /^https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\?(?:.*&)?v=([\w-]+)/i,
  /^https?:\/\/(?:www\.|m\.)?youtube\.com\/(?:shorts|live|embed)\/([\w-]+)/i,
  /^https?:\/\/youtu\.be\/([\w-]+)/i,
];

export function serpBaseApiKey(): string | undefined {
  const key = process.env.SERPBASE_API_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

/** Video id of a single YouTube video URL; null for any other source. */
function youtubeVideoId(url: string): string | null {
  for (const pattern of YOUTUBE_ID_PATTERNS) {
    const match = url.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseTranscriptRows(payload: Record<string, unknown>): ITranscriptEntry[] {
  const rows = payload.transcript;
  if (!Array.isArray(rows)) {
    throw new Error('SerpBase /youtube/transcripts reply had no transcript array');
  }
  const entries: ITranscriptEntry[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const start = toFiniteNumber(record.start_seconds);
    if (!text || start === null || start < 0) continue;
    const entry: ITranscriptEntry = { time: formatTimestamp(start), text };
    const duration = toFiniteNumber(record.duration_seconds);
    if (duration && duration > 0) entry.endTime = formatTimestamp(start + duration);
    entries.push(entry);
  }
  return entries;
}

function describeEnvelope(payload: Record<string, unknown>, httpStatus: number): string {
  const parts: string[] = [];
  if (payload.error !== undefined) parts.push(String(payload.error));
  parts.push(`HTTP ${httpStatus}`);
  if (payload.request_id !== undefined) parts.push(`request_id ${String(payload.request_id)}`);
  return parts.join(', ');
}

/**
 * Fetch the transcript for a YouTube URL from SerpBase.
 *
 * Throws on a non-zero envelope status, a non-JSON body, a missing key, or a
 * non-YouTube URL — callers decide whether to degrade (the yt-dlp adapter keeps
 * its own error as the primary one and attaches this as the cause).
 */
export async function fetchSerpBaseTranscript(
  url: string,
  timeoutMs: number = SERPBASE_TIMEOUT_MS,
): Promise<ITranscriptEntry[]> {
  const key = serpBaseApiKey();
  if (!key) throw new Error('SERPBASE_API_KEY is not set');
  const id = youtubeVideoId(url);
  if (!id) throw new Error(`SerpBase transcripts cover single YouTube videos only: ${url}`);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`SerpBase request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const response = await fetch(`${SERPBASE_API_BASE}/youtube/transcripts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ id }),
      signal: controller.signal,
    });
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!payload || payload.status !== 0) {
      const detail = payload
        ? `status ${String(payload.status ?? 'missing')} (${describeEnvelope(payload, response.status)})`
        : `HTTP ${response.status} with a non-JSON body`;
      throw new Error(`SerpBase /youtube/transcripts failed: ${detail}`);
    }
    return parseTranscriptRows(payload);
  } finally {
    clearTimeout(timer);
  }
}

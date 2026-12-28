import { formatTimestamp } from '../processors/frame-extractor.js';
import type { ITranscriptEntry } from '../types.js';
import { extractYouTubeId } from './url-detector.js';

/**
 * SerpBase YouTube transcript fallback.
 *
 * Nothing here touches the network unless `SERPBASE_API_KEY` is set, and the
 * adapter only calls it for a single-video YouTube URL after yt-dlp is missing
 * or its caption fetch failed — so the default install behaves exactly as
 * before. With the key set, the video id is sent to api.serpbase.dev.
 *
 * Contract, live-verified 2026-12-18 (2 credits per call):
 *   POST https://api.serpbase.dev/youtube/transcripts   {"id":"<video id>","hl":"en"}
 *   X-API-Key header (a query-string key is rejected)
 *   -> {"status":0,"request_id":"…","credits_charged":2,
 *       "transcript":[{"start_seconds":1.36,"duration_seconds":1.68,
 *                      "language":"en","text":"…"}]}
 * Always send `hl`: without it the reply is an arbitrary track (Afrikaans for an
 * English talk, in the vendor's own test). A language the video lacks is 1502.
 * HTTP 200 alone is not success: the envelope's `status` decides (1000 params,
 * 1001 key, 1020 no credits, 1029 rate limited, 1502/1504 source unreadable).
 * A server-side error envelope reports `credits_charged: 0`. A non-zero
 * `status` is thrown, never returned as an empty `transcript`, so a bad key
 * or exhausted credits is not mistaken for a caption-less video.
 */

const SERPBASE_API_BASE = 'https://api.serpbase.dev';
// The docs example allows 60s; a long transcript is a slow upstream call.
const DEFAULT_TIMEOUT_MS = 60_000;
// Remote envelope fields end up in user-facing warnings — keep them short.
const MAX_REMOTE_FIELD = 80;
/** Source unreadable, which includes "no caption track in this language". */
const STATUS_SOURCE_UNREADABLE = 1502;

/** Override for tests; production uses the 60s default. */
function serpBaseTimeoutMs(): number {
  const raw = process.env.SERPBASE_TIMEOUT_MS;
  const parsed = raw ? Number(raw) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

export function serpBaseApiKey(): string | undefined {
  const key = process.env.SERPBASE_API_KEY;
  return key && key.trim() ? key.trim() : undefined;
}

/** A failed SerpBase call, carrying the envelope fields a maintainer will need. */
export class SerpBaseError extends Error {
  readonly envelopeStatus: number | null;
  readonly requestId: string | null;

  constructor(
    message: string,
    envelopeStatus: number | null = null,
    requestId: string | null = null,
  ) {
    super(message);
    this.name = 'SerpBaseError';
    this.envelopeStatus = envelopeStatus;
    this.requestId = requestId;
  }
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Remote text trimmed to one bounded line: no CR/LF, control chars or walls of text. */
function sanitizeRemoteText(value: unknown, max = MAX_REMOTE_FIELD): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const singleLine = Array.from(String(value), (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f ? ' ' : ch;
  }).join('');
  const cleaned = singleLine.replace(/\s+/g, ' ').trim().slice(0, max);
  return cleaned || null;
}

function sanitizeRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^[\w-]{1,64}$/.test(value) ? value : null;
}

/**
 * Short, single-line reason for the adapter's user-facing warning.
 *
 * Envelope failures contribute only the numeric status and a validated
 * request_id — never the remote free-text `error`. Anything else (timeout,
 * network error, malformed reply) is our own message, sanitized to one line.
 */
export function serpBaseFailureNote(error: unknown): string {
  if (error instanceof SerpBaseError && (error.envelopeStatus !== null || error.requestId)) {
    const parts: string[] = [];
    if (error.envelopeStatus !== null) parts.push(`status ${error.envelopeStatus}`);
    if (error.requestId) parts.push(`request_id ${error.requestId}`);
    return parts.join(', ');
  }
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeRemoteText(message, 160) ?? '';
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
    const text = typeof record.text === 'string' ? record.text.replace(/\s+/g, ' ').trim() : '';
    const start = toFiniteNumber(record.start_seconds);
    if (!text || start === null || start < 0) continue;
    const entry: ITranscriptEntry = { time: formatTimestamp(start), text };
    const duration = toFiniteNumber(record.duration_seconds);
    if (duration && duration > 0) entry.endTime = formatTimestamp(start + duration);
    entries.push(entry);
  }
  // Rows arrived but none matched the mapping: that is contract drift, not
  // "this video has no captions" — surface it instead of silently returning [].
  if (rows.length > 0 && entries.length === 0) {
    throw new Error(
      `SerpBase /youtube/transcripts returned ${rows.length} transcript rows, none with text and start_seconds`,
    );
  }
  return entries;
}

/**
 * Fetch the transcript for a YouTube URL from SerpBase, in WHISPER_LANGUAGE
 * when set and otherwise English: the same preference as the yt-dlp path. Only
 * an unreadable track (not charged) moves on to the next language.
 *
 * Throws on a missing key, a non-YouTube URL, a non-zero envelope status, a
 * non-JSON body, a status-0 reply without a transcript array, a timeout after
 * SERPBASE_TIMEOUT_MS, or a network error. Callers decide whether to degrade.
 */
export async function fetchSerpBaseTranscript(url: string): Promise<ITranscriptEntry[]> {
  const key = serpBaseApiKey();
  if (!key) throw new Error('SERPBASE_API_KEY is not set');
  const id = extractYouTubeId(url);
  if (!id) throw new Error('SerpBase transcripts cover single YouTube videos only');

  const preferred = process.env.WHISPER_LANGUAGE?.trim();
  if (preferred && preferred !== 'en') {
    try {
      return await requestTranscript(id, preferred, key);
    } catch (error: unknown) {
      const unreadable =
        error instanceof SerpBaseError && error.envelopeStatus === STATUS_SOURCE_UNREADABLE;
      if (!unreadable) throw error;
    }
  }
  return requestTranscript(id, 'en', key);
}

async function requestTranscript(id: string, hl: string, key: string): Promise<ITranscriptEntry[]> {
  const timeoutMs = serpBaseTimeoutMs();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`SerpBase request timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  try {
    const response = await fetch(`${SERPBASE_API_BASE}/youtube/transcripts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': key },
      body: JSON.stringify({ id, hl }),
      // Credentialed request: a redirect must never forward X-API-Key to
      // another origin, and undici would carry the custom header with it.
      redirect: 'error',
      signal: controller.signal,
    });
    // Read the body as text first: a transport or abort failure during the
    // read then surfaces as itself, not as a misleading "non-JSON body".
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    const payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    if (!payload) {
      throw new SerpBaseError(
        `SerpBase /youtube/transcripts failed: HTTP ${response.status} with a non-JSON body`,
      );
    }
    if (payload.status !== 0) {
      const status =
        typeof payload.status === 'number' && Number.isFinite(payload.status)
          ? payload.status
          : null;
      const requestId = sanitizeRequestId(payload.request_id);
      const errorText = sanitizeRemoteText(payload.error);
      const parts: string[] = [`status ${status ?? 'missing'}`];
      if (errorText) parts.push(errorText);
      parts.push(`HTTP ${response.status}`);
      if (requestId) parts.push(`request_id ${requestId}`);
      throw new SerpBaseError(
        `SerpBase /youtube/transcripts failed: ${parts.join(', ')}`,
        status,
        requestId,
      );
    }
    return parseTranscriptRows(payload);
  } finally {
    clearTimeout(timer);
  }
}

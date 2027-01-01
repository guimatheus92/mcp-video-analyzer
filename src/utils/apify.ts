import { formatTimestamp } from '../processors/frame-extractor.js';
import type { ITranscriptEntry } from '../types.js';
import { isSocialVideoUrl } from './url-detector.js';
import { warningReason } from './warnings.js';

/**
 * Apify transcript fallback for single TikTok, Instagram, X and Facebook videos.
 *
 * Nothing here touches the network unless `APIFY_TOKEN` is set, and the tools
 * only call it once yt-dlp has delivered neither captions nor a file for
 * Whisper, so the default install behaves exactly as before. With the token
 * set, the video URL is sent to api.apify.com.
 *
 * It is called from the tools and not from `YtDlpAdapter.getTranscript` (where
 * SerpBase sits) because a failed caption pass does not prove the video is out
 * of reach: `downloadViaYtDlp` retries without an unreadable cookie source, and
 * Whisper then needs no paid run. `analyze_moment` needs the video file itself,
 * so it never pays for a transcript it would have to throw away.
 *
 * Contract (the success reply live-verified 2027-01-01, the other replies from
 * the Actor's documentation):
 *   POST <RUN_URL>   {"urls":["<video url>"],"maxVideosPerUrl":1}
 *   Authorization: Bearer <token>
 *   -> 201 [{"status":"ok","hasSpeech":true,
 *            "segments":[{"start":0,"end":3.2,"text":"…"}]}]
 * HTTP 201 alone is not success. The row's `status` decides: a video that could
 * not be read is `{"status":"error","errorCode":"PRIVATE","error":"…"}`. An
 * empty array is a run that stopped before its first result (its spending limit,
 * for one). A video without speech is `status: "ok"` with `hasSpeech: false`.
 */

/** Apify stops the run itself after this long, also when our request is gone. */
const RUN_TIMEOUT_SECONDS = 180;
/** Ceiling for one run. At list price it covers about 16 minutes of video. */
const MAX_CHARGE_USD = 0.05;
const RUN_URL =
  'https://api.apify.com/v2/actors/aemon~video-to-text-for-ai/run-sync-get-dataset-items' +
  `?timeout=${RUN_TIMEOUT_SECONDS}&maxTotalChargeUsd=${MAX_CHARGE_USD}`;
/** Above the run's own limit, below the 300s after which the endpoint gives up. */
const REQUEST_TIMEOUT_MS = (RUN_TIMEOUT_SECONDS + 30) * 1000;
/** Remote text ends up in user-facing warnings: keep it short. */
const MAX_REMOTE_TEXT = 160;
/** Values of the Actor's `language` input. Any other value would reject the run. */
const SPOKEN_LANGUAGE =
  /^(?:en|es|pt|fr|de|it|nl|pl|cs|sk|ru|uk|tr|ar|hi|id|vi|th|ja|ko|zh|sv|da|no|fi|el|he|ro|hu)$/;

function apifyToken(): string | undefined {
  return process.env.APIFY_TOKEN?.trim() || undefined;
}

/** True when the user opted in and the URL is one the Actor can read. */
export function apifyFallbackApplies(url: string): boolean {
  return apifyToken() !== undefined && isSocialVideoUrl(url);
}

/**
 * One paid run, never retried. Never rejects: a failure becomes one warning that
 * names its reason, next to the yt-dlp warnings already collected, and returns
 * `[]`. `language` is the per-call override of `WHISPER_LANGUAGE`.
 */
export async function apifyFallback(
  url: string,
  language: string | undefined,
  onWarning: (message: string) => void,
): Promise<ITranscriptEntry[]> {
  try {
    const transcript = readTranscript(await runActor(url, language));
    onWarning(
      transcript.length > 0
        ? 'Transcript generated via the paid Apify fallback because yt-dlp could not fetch this video. Updating yt-dlp or setting YTDLP_COOKIES may fix that for free.'
        : 'Apify fallback: this video has no speech.',
    );
    return transcript;
  } catch (error: unknown) {
    onWarning(`Apify fallback failed: ${warningReason(error)}`);
    return [];
  }
}

async function runActor(url: string, language: string | undefined): Promise<unknown> {
  const token = apifyToken();
  if (!token) throw new Error('APIFY_TOKEN is not set');
  // fetch() quotes a header value it cannot send in its error, token included.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('APIFY_TOKEN contains invalid characters');

  const spoken = (language || process.env.WHISPER_LANGUAGE || '').trim().toLowerCase();
  const input = {
    urls: [url],
    maxVideosPerUrl: 1,
    ...(SPOKEN_LANGUAGE.test(spoken) ? { language: spoken } : {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error(`no reply within ${REQUEST_TIMEOUT_MS / 1000} seconds`)),
    REQUEST_TIMEOUT_MS,
  );
  try {
    const response = await fetch(RUN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(input),
      redirect: 'error',
      signal: controller.signal,
    });
    // Read the body as text first: a transport or abort failure during the
    // read then surfaces as itself, not as a misleading "non-JSON body".
    const payload = parseJson(await response.text());
    if (!response.ok) throw new Error(httpFailure(response.status, payload));
    if (payload === undefined) throw new Error(`HTTP ${response.status} with a non-JSON body`);
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The status plus Apify's error type (a slug), never its free-text message. */
function httpFailure(status: number, payload: unknown): string {
  const type = (payload as { error?: { type?: unknown } } | null | undefined)?.error?.type;
  return typeof type === 'string' && /^[\w-]{1,64}$/.test(type)
    ? `HTTP ${status}, ${type}`
    : `HTTP ${status}`;
}

/** Remote text trimmed to one bounded line: no CR/LF, control chars or walls of text. */
function remoteText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
    .slice(0, MAX_REMOTE_TEXT);
}

/** `[]` means only "no speech". Everything else that is not a transcript throws. */
function readTranscript(payload: unknown): ITranscriptEntry[] {
  if (!Array.isArray(payload)) throw new Error('the reply was not a list of results');
  if (payload.length === 0) throw new Error('the run ended without a result');

  const row = payload[0] as Record<string, unknown> | null;
  if (row?.status === 'error') {
    const reason = [remoteText(row.errorCode), remoteText(row.error)].filter(Boolean).join(': ');
    throw new Error(reason || 'the video could not be read');
  }
  if (row?.status !== 'ok') throw new Error('the result had no known status');
  if (row.hasSpeech === false) return [];

  const segments: unknown[] = Array.isArray(row.segments) ? row.segments : [];
  const entries: ITranscriptEntry[] = [];
  for (const segment of segments) {
    const { start, end, text } = (segment ?? {}) as Record<string, unknown>;
    const line = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
    if (!line || typeof start !== 'number' || start < 0) continue;
    const entry: ITranscriptEntry = { time: formatTimestamp(start), text: line };
    if (typeof end === 'number' && end > start) entry.endTime = formatTimestamp(end);
    entries.push(entry);
  }
  // Speech was reported but nothing matched the mapping: contract drift, not a
  // silent video.
  if (entries.length === 0) throw new Error('the result had no readable segments');
  return entries;
}

import { COLLECTOR_VERSION, EXACT_ORIGIN, LIMITS, type CollectorSessionSnapshot } from './contracts';

const VALID_V2_EVENT_CODES = new Set([
  'SESSION_STARTED', 'SESSION_CONTINUED', 'OBSERVATION_ACCEPTED', 'OBSERVATION_UPDATED',
  'PAUSED_DOCUMENT_HIDDEN', 'STOPPED_USER', 'RECONNECTED_AFTER_PAGE_RELOAD',
  'ASSISTED_SCROLL_STARTED', 'ASSISTED_SCROLL_STOPPED', 'PART_ROLLOVER',
  'AUTO_EXPORT_FAILED', 'AUTO_EXPORT_INTERRUPTED', 'LOGIN_SURFACE', 'SIGN_OUT_STATE',
  'ACCOUNT_LOCK', 'CAPTCHA_OR_TURNSTILE', 'VERIFICATION_CHALLENGE', 'UNUSUAL_ACTIVITY',
  'CONSENT_SURFACE', 'RATE_LIMIT', 'WRONG_ORIGIN', 'IFRAME_BOUNDARY', 'PERMISSION_DRIFT',
  'PARSER_VERSION_MISMATCH', 'UNKNOWN_TOPOLOGY', 'AMBIGUITY_LIMIT', 'QUEUE_LIMIT',
  'DURATION_LIMIT', 'PACKET_LIMIT', 'REFRESH_RECOVERY_LIMIT', 'DISK_OR_MEMORY_LIMIT',
  'RETENTION_FAILURE', 'SCHEMA_MISMATCH', 'EXCLUDED_PERMISSION_REQUEST',
  'ACCOUNT_ACTION_REQUEST', 'INJECTION_CONTENT',
]);

export function stableString(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableString).join(',')}]`;
  return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stableString((value as Record<string, unknown>)[key])}`).join(',')}}`;
}

export function byteLength(value: unknown): number {
  return new TextEncoder().encode(stableString(value)).length;
}

export async function contentDigest(value: Record<string, unknown>): Promise<string> {
  const clone = { ...value };
  delete clone.content_digest;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(stableString(clone)));
  return `sha256:${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function countReviewFlagged(observations: Array<Record<string, unknown>>): number {
  let count = 0;
  for (const item of observations) {
    const uncertainties = item.uncertainty;
    if (Array.isArray(uncertainties) && uncertainties.some((entry) => entry && typeof entry === 'object' && (entry as { requires_review?: boolean }).requires_review === true)) {
      count += 1;
    }
  }
  return count;
}

export function normalizeEventsForV2(
  events: Array<{ event_code: string; at: string; safe_detail_code: string | null }>,
): Array<{ event_code: string; at: string; safe_detail_code: string | null }> {
  return events
    .filter((event) => VALID_V2_EVENT_CODES.has(event.event_code))
    .slice(-LIMITS.maxEvents)
    .map((event) => ({
      event_code: event.event_code,
      at: event.at,
      safe_detail_code: typeof event.safe_detail_code === 'string' ? event.safe_detail_code.slice(0, 64) : null,
    }));
}

export async function buildV2Envelope(
  committed: CollectorSessionSnapshot,
  nowMs = Date.now(),
): Promise<{ packet: Record<string, unknown>; json: string; totalBytes: number }> {
  const ended = committed.stoppedAt ?? nowMs;
  const packet: Record<string, unknown> = {
    schema_version: '2.0.0',
    session: {
      session_id: committed.sessionId,
      schema_version: '2.0.0',
      source: 'live_dom',
      started_at: new Date(committed.startedAt || ended).toISOString(),
      ended_at: new Date(ended).toISOString(),
      origin: EXACT_ORIGIN,
      collector_version: COLLECTOR_VERSION,
      privacy_profile: 'default_local',
      // Preserve historical mode if upgrading a pre-0.8 session snapshot;
      // all new consumer captures are strictly manual browsing.
      collection_mode: committed.backgroundEver
        ? 'background_scroll'
        : committed.assistedEver
          ? 'assisted_scroll'
          : 'manual_scroll',
      limits: {
        max_candidates: LIMITS.maxCandidates,
        max_duration_seconds: LIMITS.maxDurationSeconds,
        max_packet_bytes: LIMITS.maxPacketBytes,
      },
    },
    observations: committed.observations,
    collection_events: normalizeEventsForV2(committed.events),
    content_digest: '',
  };
  packet.content_digest = await contentDigest(packet);
  const json = stableString(packet);
  const totalBytes = new TextEncoder().encode(json).length;
  return { packet, json, totalBytes };
}

export const COLLECTOR_VERSION = 'hybrid-extension-0.8.0';
export const PARSER_VERSION = 'visible-x-dom-0.5.0';
export const EXACT_ORIGIN = 'https://x.com';
export const STORAGE_SCHEMA_VERSION = 2;
export const CAPTURE_CLEAR_KEY = 'xfi_capture_clear_pending_v1';
export type CaptureClearState = { epoch: number; phase: 'ready' | 'clearing'; pendingTabs: number[] };
export function parseCaptureClearState(raw: unknown): CaptureClearState {
  if (raw === undefined) return { epoch: 0, phase: 'ready', pendingTabs: [] };
  // Treat an interrupted phase-1 deletion as pending, never as ready.
  if (raw === true) return { epoch: 0, phase: 'clearing', pendingTabs: [] };
  const value = raw as Partial<CaptureClearState> | null;
  if (!value || !Number.isSafeInteger(value.epoch) || (value.epoch ?? -1) < 0 ||
      (value.phase !== 'clearing' && value.phase !== 'ready') || !Array.isArray(value.pendingTabs) ||
      !value.pendingTabs.every((tabId) => Number.isSafeInteger(tabId) && tabId >= 0) ||
      (value.phase === 'ready' && value.pendingTabs.length !== 0)) {
    throw new Error('INVALID_CAPTURE_CLEAR_STATE');
  }
  return value as CaptureClearState;
}

export const LIMITS = Object.freeze({
  minimumVisibilityRatio: 0.5,
  maxCandidates: 10_000,
  maxDurationSeconds: 28_800,
  maxPacketBytes: 15 * 1_048_576,
  // Firefox session storage is intentionally memory-only and has a smaller quota
  // than the export packet. Stop before this boundary so refresh recovery is real.
  maxRefreshRecoveryBytes: 9 * 1_048_576,
  // Keep a bounded mirror in storage.local (default quota is 10 MiB) so
  // restarts and tab switches can still recover and export saved captures.
  maxLocalRecoveryBytes: 6 * 1_048_576,
  maxEvents: 256,
  maxAmbiguityRatio: 0.05,
  // Schema v2 field limits (enforced during DOM parsing so exports stay valid).
  maxVisibleTextChars: 10_000,
  maxQuoteTextChars: 10_000,
  maxDisplayNameChars: 256,
  maxTimestampChars: 128,
  maxAltTextChars: 4_096,
  maxLinkUrlChars: 2_048,
  maxLinkTitleChars: 512,
  maxLinkDescriptionChars: 2_048,
});

export type LifecycleState =
  | 'INACTIVE'
  | 'ARMED'
  | 'CAPTURING'
  | 'PAUSED'
  | 'ROLLING_OVER'
  | 'PAUSED_HIDDEN'
  | 'LIMIT_REACHED'
  | 'STOPPED'
  | 'ERROR';

export type PlainStatusLabel =
  | 'Ready'
  | 'Capturing'
  | 'Paused'
  | 'Export ready'
  | 'Needs attention';

export type PromotionStatus = 'organic' | 'promoted' | 'ambiguous';

export interface CollectorStatus {
  state: LifecycleState;
  // Only acknowledged storage data contributes to displayed saved counts.
  pendingState: LifecycleState | null;
  pendingObservationCount: number;
  pendingChanges: boolean;
  pendingPersistenceFailure: boolean;
  snapshotRevision?: number;
  observationCount: number;
  totalObservationCount: number;
  repeatSightingCount: number;
  partNumber: number;
  organicCount: number;
  promotedCount: number;
  ambiguousCount: number;
  reviewFlagCount: number;
  hardStopCode: string | null;
  startedAt: string | null;
  lastSavedAt: string | null;
  elapsedSeconds: number;
  durationLimitSeconds: number;
  remainingSeconds: number | null;
  sessionId: string | null;
  sourceSlug?: string;
  detectedHandle?: string | null;
  autoScroll: boolean;
  backgroundCapture: boolean;
  continuousMode?: boolean;
  batchSize?: number;
  scrollRate: number;
  pauseReason: string | null;
  scrollPauseReason: string | null;
  localBackupFailed: boolean;
  networkRequests: 0;
  accountActions: 0;
}

// Stored locally on-device for refresh/restart recovery. Never includes cookies,
// tokens, credentials, or raw page HTML.
export interface CollectorSessionSnapshot {
  revision: number;
  state: LifecycleState;
  observations: Array<Record<string, unknown>>;
  events: Array<{ event_code: string; at: string; safe_detail_code: string | null }>;
  sessionId: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  lastSavedAt?: string | null;
  stopCode: string | null;
  ambiguousCount: number;
  promotionCounts: { organic: number; promoted: number; ambiguous: number };
  observationBytes: number;
  repeatSightingCount?: number;
  completedRepeatSightingCount?: number;
  completedCount?: number;
  partNumber?: number;
  completedPromotionCounts?: { organic: number; promoted: number; ambiguous: number };
  completedAmbiguousCount?: number;
  stopAfterRollover?: boolean;
  // Legacy optional flag kept solely so pre-0.8 snapshots deserialize cleanly.
  assistedEver?: boolean;
  backgroundEver?: boolean;
  backgroundCapture?: boolean;
  continuousMode?: boolean;
  batchSize?: number;
  sourceSlug?: string;
  durationLimitSeconds?: number;
  autoExportOnDuration?: boolean;
  pauseReason?: string | null;
  scrollPauseReason?: string | null;
}

export interface StartOptions {
  // Internal generation for scheduled starts; ordinary caller settings omit it.
  clearEpoch?: number;
  autoScroll?: boolean;
  scrollRate?: number;
  backgroundCapture?: boolean;
  continuousMode?: boolean;
  batchSize?: number;
  sourceSlug?: string;
  durationMinutes?: number;
  autoExportOnDuration?: boolean;
}

export interface ScheduleState {
  oneShotAt: string | null;
  dailyEnabled: boolean;
  dailyTime: string | null;
  nextDailyAt: string | null;
  lastNotice: string | null;
}

export interface VerifiedExportRecord {
  sessionId: string;
  filename: string;
  sourceSlug?: string;
  sequence: number;
  observationCount: number;
  partNumber: number;
  completedAt: string;
  downloadId?: number;
  snapshotRevision?: number;
}

export interface RecoverySummary {
  sessionId: string;
  sourceSlug?: string;
  state: LifecycleState;
  observationCount: number;
  totalObservationCount: number;
  repeatSightingCount: number;
  organicCount: number;
  promotedCount: number;
  ambiguousCount: number;
  reviewFlagCount: number;
  partNumber: number;
  startedAt: string | null;
  lastSavedAt: string | null;
  hardStopCode: string | null;
  tabId: number | null;
  localBackupFailed: boolean;
  exportVerified: VerifiedExportRecord | null;
}

export interface BackgroundOverview {
  clearEpoch?: number | null;
  lastExport: VerifiedExportRecord | null;
  exportCount: number;
  recovery: RecoverySummary | null;
  schedule: ScheduleState;
  storageMeta: {
    version: number;
    installedAt: string | null;
    updatedAt: string | null;
    previousVersion: string | null;
  };
}

export interface SaveExportReply {
  ok: boolean;
  sessionId?: string;
  filename?: string;
  sequence?: number;
  observationCount?: number;
  verifiedAt?: string;
  alreadyExported?: boolean;
  snapshotRevision?: number;
  retryable?: boolean;
  error?: string;
}

export type CollectorCommand = (
  | { type: 'XFI_STATUS' }
  | ({ type: 'XFI_START' } & StartOptions)
  | { type: 'XFI_PAUSE' }
  | ({ type: 'XFI_RESUME' } & StartOptions)
  | { type: 'XFI_SCROLL_START'; scrollRate?: number }
  | { type: 'XFI_SCROLL_STOP' }
  | { type: 'XFI_SCROLL_RATE'; scrollRate: number }
  | { type: 'XFI_DURATION_EXPIRED'; clearEpoch?: number; sessionId?: string }
  | { type: 'XFI_STOP' }
  | { type: 'XFI_EXPORT' }
  | { type: 'XFI_EXPORT_CHUNK'; exportId: string; index: number }
  | { type: 'XFI_EXPORT_RELEASE'; exportId: string }
  | { type: 'XFI_ROLLOVER_COMPLETE'; sessionId: string }
  | { type: 'XFI_DISCARD' }) & { clearEpoch?: number };

export interface CollectorResponse {
  ok: boolean;
  status: CollectorStatus;
  export?: { id: string; sessionId: string; revision?: number; chunkCount: number; totalBytes: number };
  chunk?: string;
  error?: string;
}

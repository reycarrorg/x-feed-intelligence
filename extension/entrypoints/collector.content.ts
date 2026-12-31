import { browser } from 'wxt/browser';
import {
  COLLECTOR_VERSION, EXACT_ORIGIN, LIMITS, PARSER_VERSION, CAPTURE_CLEAR_KEY, parseCaptureClearState,
  type CaptureClearState,
  type CollectorCommand, type CollectorResponse, type CollectorSessionSnapshot,
  type CollectorStatus, type LifecycleState,
} from '../lib/contracts';
import { buildV2Envelope, byteLength, countReviewFlagged, stableString } from '../lib/envelope';
import { detectSourceSlugFromUrl, sanitizeHandle, sanitizeSlug, sourceEventDetail } from '../lib/feeds';
import { PacedScroller, SCROLL_RATE, validScrollRate } from '../lib/paced-scroll';
import { cardAreaVisibilityRatio, parseCard, SELECTORS, viewportVisibilityRatio } from '../lib/parser';
import { getSettings } from '../lib/settings';
import { plainStateLabel } from '../lib/status-copy';

const HARD_STOPS = new Set([
  'LOGIN_SURFACE', 'SIGN_OUT_STATE', 'ACCOUNT_LOCK', 'CAPTCHA_OR_TURNSTILE',
  'VERIFICATION_CHALLENGE', 'UNUSUAL_ACTIVITY', 'CONSENT_SURFACE', 'RATE_LIMIT',
  'WRONG_ORIGIN', 'IFRAME_BOUNDARY', 'PERMISSION_DRIFT', 'PARSER_VERSION_MISMATCH',
  'UNKNOWN_TOPOLOGY', 'AMBIGUITY_LIMIT', 'QUEUE_LIMIT', 'DURATION_LIMIT',
  'PACKET_LIMIT', 'DISK_OR_MEMORY_LIMIT', 'RETENTION_FAILURE', 'SCHEMA_MISMATCH',
  'EXCLUDED_PERMISSION_REQUEST', 'ACCOUNT_ACTION_REQUEST', 'INJECTION_CONTENT',
]);

interface Observation extends Record<string, unknown> {
  observation_id: string;
  session_id: string;
  appearance_index: number;
  promotion: { status: string; evidence: string[]; confidence: number };
}

function randomId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

function safeAuthorId(handle: string | null, fallback: string): string {
  return handle ? `author-${handle.toLowerCase()}` : `author-${fallback}`;
}

function challengeCode(): string | null {
  if (location.origin !== EXACT_ORIGIN) return 'WRONG_ORIGIN';
  if (window.top !== window) return 'IFRAME_BOUNDARY';
  if (/^\/(?:login|signup|i\/(?:flow|onboarding)\/(?:login|signup))(?:\/|$)/i.test(location.pathname)) {
    return 'LOGIN_SURFACE';
  }
  if (document.querySelector('iframe[src*="captcha" i], iframe[src*="arkose" i], [data-testid*="captcha" i]')) {
    return 'CAPTCHA_OR_TURNSTILE';
  }
  if (
    document.querySelector('[data-testid="loginButton"], form[action*="login"], a[href="/login"], a[href="/i/flow/login"], a[href="/i/onboarding/login"]') &&
    !document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]')
  ) {
    return 'SIGN_OUT_STATE';
  }
  const headings = Array.from(document.querySelectorAll('main h1, main h2, [role="dialog"] h1, [role="dialog"] h2'))
    .map((element) => (element.textContent || '').replace(/\s+/g, ' ').trim())
    .join(' ');
  if (/verify (?:that it is you|your identity)|verification challenge/i.test(headings)) return 'VERIFICATION_CHALLENGE';
  if (/unusual activity|temporarily limited|account (?:is )?locked/i.test(headings)) return 'UNUSUAL_ACTIVITY';
  if (/rate limit exceeded|too many requests/i.test(headings)) return 'RATE_LIMIT';
  if (/before you continue|review (?:our )?(?:terms|privacy)/i.test(headings)) return 'CONSENT_SURFACE';
  return null;
}

export class LiveCollector {
  private state: LifecycleState = 'ARMED';
  private observations: Observation[] = [];
  private events: Array<{ event_code: string; at: string; safe_detail_code: string | null }> = [];
  private sessionId: string | null = null;
  private startedAt: number | null = null;
  private stoppedAt: number | null = null;
  private stopCode: string | null = null;
  private pauseReason: string | null = null;
  private autoScroll = false;
  private assistedEver = false;
  private backgroundCapture = false;
  private backgroundEver = false;
  private continuousMode = false;
  private batchSize = 500;
  private sourceSlug = 'fyp';
  private resumeScrollAfterRollover = false;
  private durationLimitSeconds: number = LIMITS.maxDurationSeconds;
  private autoExportOnDuration = false;
  private scrollRate: number = SCROLL_RATE.default;
  private scrollPauseReason: string | null = null;
  private scrollWatchTimer: number | null = null;
  private lastScrollProgress = 0;
  private lastScrollObsCount = 0;
  private scrollStalls = 0;
  private readonly scroller = new PacedScroller(
    () => this.scrollRate,
    () => this.autoScroll && this.state === 'CAPTURING' && (this.backgroundCapture || document.visibilityState === 'visible') && !this.isUserTyping(),
    () => {
      this.scrollStalls = 0;
      if (this.scrollPauseReason === 'WAITING_FOR_FEED') this.scrollPauseReason = null;
    },
    (_target, atEnd) => {
      this.scrollStalls += 1;
      this.scrollPauseReason = atEnd ? 'END_OF_FEED' : 'NO_SCROLL_MOVEMENT';
      if (this.scrollStalls >= 6) {
        this.stopScrollInternal(this.scrollPauseReason);
        void this.persist();
      }
    },
    () => this.backgroundCapture,
  );
  private readonly stopScrollOnInput = (event: Event): void => {
    if (!event.isTrusted || !this.autoScroll) return;
    this.stopScrollInternal('USER_INPUT');
    void this.persist();
  };
  private mutationObserver: MutationObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private scrollRaf: number | null = null;
  private durationTimer: number | null = null;
  private nodeKeys = new WeakMap<Element, string>();
  private ratios = new WeakMap<Element, number>();
  private activeVisibleNodes = new WeakSet<Element>();
  private seenSignatures = new Map<string, string>();
  private identityIndexes = new Map<string, number>();
  private nodeCounter = 0;
  private ambiguousCount = 0;
  private promotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
  private observationBytes = 0;
  private repeatSightingCount = 0;
  private completedRepeatSightingCount = 0;
  private completedCount = 0;
  private partNumber = 1;
  private completedPromotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
  private completedAmbiguousCount = 0;
  private stopAfterRollover = false;
  private rollingOver = false;
  private recentPartIdentities = new Set<string>();
  private exportSnapshot: { id: string; sessionId: string; json: string; chunks: Array<[number, number]> } | null = null;
  private revision = 0;
  private committedSnapshot: CollectorSessionSnapshot | null = null;
  private queuedSnapshot: CollectorSessionSnapshot | null = null;
  private sendingSnapshot = false;
  private writeWaiters: Array<{ revision: number; sessionId: string | null; resolve: (saved: boolean) => void }> = [];
  private blockedConfirmed = false;
  private localBackupFailed = false;
  private clearedRevision = 0;
  private captureEpoch = 0;
  private clearPhase: CaptureClearState['phase'] = 'ready';
  private clearStateKnown = false;
  private clearUnverified = false;
  private needsEmptyClaim = false;
  private claimToken: object | null = null;
  private readonly clientId = crypto.randomUUID();
  private readonly documentStartedAt = performance.timeOrigin;
  private readonly restored: Promise<void>;
  private initialRestoreRevoked = false;
  private releaseReadyAfterClear: (() => void) | null = null;
  private readonly onScrollPassive = (): void => {
    if (this.state !== 'CAPTURING' || this.scrollRaf !== null) return;
    const epoch = this.captureEpoch;
    this.scrollRaf = window.requestAnimationFrame(() => {
      if (epoch !== this.captureEpoch) return;
      this.scrollRaf = null;
      this.scanVisibleCards();
    });
  };

  constructor() {
    const cleared = new Promise<void>((resolve) => { this.releaseReadyAfterClear = resolve; });
    browser.storage?.onChanged?.addListener((changes, area) => {
      if (area !== 'local' || !(CAPTURE_CLEAR_KEY in changes)) return;
      try { this.observeClearState(parseCaptureClearState(changes[CAPTURE_CLEAR_KEY]?.newValue)); }
      catch { this.clearUnverified = true; this.detach(); }
    });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this.visibilityChanged();
      else {
        const epoch = this.captureEpoch;
        void this.syncCaptureClearState().then((ready) => {
          if (ready && epoch === this.captureEpoch) this.visibilityChanged();
        });
      }
    });
    window.addEventListener('pageshow', () => { void this.syncCaptureClearState(); });
    this.restored = Promise.race([this.restore(), cleared]).finally(() => {
      this.releaseReadyAfterClear = null;
    });
  }

  ready(): Promise<void> { return this.restored; }
  currentClearEpoch(): number { return this.captureEpoch; }

  // Clear acknowledgment must not await ready(), persistence or any background call.
  invalidateCapture(epoch: number): { ok: boolean; clearEpoch: number } {
    if (!Number.isSafeInteger(epoch) || epoch < 1 || epoch < this.captureEpoch)
      return { ok: false, clearEpoch: this.captureEpoch };
    this.observeClearState({ epoch, phase: 'clearing', pendingTabs: [] });
    return { ok: true, clearEpoch: epoch };
  }

  private observeClearState(marker: CaptureClearState): void {
    if (marker.epoch < this.captureEpoch) return;
    if (marker.epoch > this.captureEpoch || (!this.clearStateKnown && marker.phase === 'clearing')) {
      this.captureEpoch = marker.epoch;
      this.clearPhase = 'clearing';
      this.needsEmptyClaim = true;
      this.claimToken = null;
      this.detach();
      this.resetSession();
      this.completedCount = 0;
      this.completedRepeatSightingCount = 0;
      this.partNumber = 1;
      this.completedPromotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
      this.completedAmbiguousCount = 0;
      this.stopAfterRollover = false;
      this.resumeScrollAfterRollover = false;
      this.recentPartIdentities.clear();
      this.committedSnapshot = null;
      this.exportSnapshot = null;
      this.queuedSnapshot = null;
      for (const waiter of this.writeWaiters) waiter.resolve(false);
      this.writeWaiters = [];
      this.sendingSnapshot = false;
      this.revision = 0;
      this.clearedRevision = 0;
      this.blockedConfirmed = false;
      this.localBackupFailed = false;
      this.backgroundCapture = false;
      this.continuousMode = false;
      this.autoExportOnDuration = false;
      this.nodeCounter = 0;
      this.sourceSlug = 'fyp';
      this.state = 'ARMED';
      // Acknowledged Clear revokes the old restore without waiting for its response.
      this.initialRestoreRevoked = true;
      this.releaseReadyAfterClear?.();
    }
    // A duplicate/delayed invalidation cannot regress an already-ready epoch.
    if (marker.phase === 'ready') this.clearPhase = 'ready';
    this.clearStateKnown = true;
    this.clearUnverified = false;
  }

  private captureBlocked(): boolean {
    return this.clearPhase !== 'ready' || this.clearUnverified;
  }

  async syncCaptureClearState(initial = false): Promise<boolean> {
    try {
      const data = await browser.storage.local.get(CAPTURE_CLEAR_KEY);
      if (initial && this.initialRestoreRevoked) return false;
      const marker = parseCaptureClearState(data[CAPTURE_CLEAR_KEY]);
      if (initial && !this.clearStateKnown && marker.phase === 'ready') {
        // A newly loaded document can restore a snapshot already saved in this epoch.
        this.captureEpoch = marker.epoch;
        this.clearStateKnown = true;
        this.clearPhase = 'ready';
        this.clearUnverified = false;
      } else this.observeClearState(marker);
      return marker.epoch === this.captureEpoch && !this.captureBlocked();
    } catch {
      if (initial && this.initialRestoreRevoked) return false;
      this.clearUnverified = true;
      this.detach();
      return false;
    }
  }

  private setDurationTimer(delay: number): void {
    const epoch = this.captureEpoch;
    this.durationTimer = window.setTimeout(() => {
      if (epoch === this.captureEpoch && !this.captureBlocked()) this.limitStop('DURATION_LIMIT');
    }, delay);
  }

  private async restore(): Promise<void> {
    let epoch = this.captureEpoch;
    try {
      if (!(await this.syncCaptureClearState(true)) || this.initialRestoreRevoked || this.needsEmptyClaim) return;
      epoch = this.captureEpoch;
      const reply = await browser.runtime.sendMessage({
        type: 'XFI_SESSION_READ',
        clientId: this.clientId,
        documentStartedAt: this.documentStartedAt,
        clearEpoch: epoch,
      }) as {
        snapshot?: CollectorSessionSnapshot | null;
        blocked?: boolean;
        error?: string;
        localBackupFailed?: boolean;
        clearedRevision?: number;
        failure?: { sessionId: string; revision: number };
      };
      if (this.initialRestoreRevoked || epoch !== this.captureEpoch || this.captureBlocked() || this.needsEmptyClaim) return;
      if (reply?.error === 'CAPTURE_EPOCH_CHANGED') {
        this.needsEmptyClaim = true;
        return;
      }
      const snapshot = reply?.snapshot;
      if (snapshot && (!Array.isArray(snapshot.observations) || !Array.isArray(snapshot.events) || !snapshot.sessionId)) {
        throw new Error('INVALID_SESSION_SNAPSHOT');
      }
      // A failed write can be newer than the last saved snapshot, or be the very first write.
      // Keep its identity and revision for explicit discard only, never as committed data.
      const failure = reply?.blocked ? reply.failure : undefined;
      if (failure && typeof failure.sessionId === 'string' && failure.sessionId &&
          Number.isSafeInteger(failure.revision) && failure.revision > 0 &&
          (!snapshot || snapshot.sessionId === failure.sessionId)) {
        this.sessionId = failure.sessionId;
        this.revision = failure.revision;
      }
      if (!snapshot) {
        if (reply?.blocked) {
          this.blockedConfirmed = true;
          this.state = 'ERROR';
          this.stopCode = 'RETENTION_FAILURE';
          this.stoppedAt = Date.now();
        } else if (reply?.clearedRevision && Number.isSafeInteger(reply.clearedRevision) && reply.clearedRevision > 0) {
          this.clearedRevision = reply.clearedRevision;
          this.revision = reply.clearedRevision;
        }
        return;
      }
      this.committedSnapshot = structuredClone(snapshot);
      this.localBackupFailed = reply?.localBackupFailed === true;
      this.state = snapshot.state;
      this.revision = Math.max(this.revision, snapshot.revision);
      this.observations = snapshot.observations as Observation[];
      this.events = snapshot.events;
      this.sessionId = snapshot.sessionId;
      this.startedAt = snapshot.startedAt;
      this.stoppedAt = snapshot.stoppedAt;
      this.stopCode = snapshot.stopCode;
      this.pauseReason = snapshot.pauseReason ?? snapshot.scrollPauseReason ?? null;
      this.scrollPauseReason = snapshot.scrollPauseReason ?? null;
      this.assistedEver = snapshot.assistedEver === true;
      this.backgroundCapture = snapshot.backgroundCapture === true;
      this.backgroundEver = snapshot.backgroundEver === true;
      this.continuousMode = snapshot.continuousMode === true;
      this.batchSize = typeof snapshot.batchSize === 'number' && snapshot.batchSize >= 10 ? snapshot.batchSize : 500;
      this.sourceSlug = typeof snapshot.sourceSlug === 'string' ? sanitizeSlug(snapshot.sourceSlug, 'fyp') : 'fyp';
      this.durationLimitSeconds = typeof snapshot.durationLimitSeconds === 'number' && snapshot.durationLimitSeconds > 0
        ? Math.min(LIMITS.maxDurationSeconds, snapshot.durationLimitSeconds)
        : LIMITS.maxDurationSeconds;
      this.autoExportOnDuration = snapshot.autoExportOnDuration === true;
      this.autoScroll = false;
      this.ambiguousCount = snapshot.ambiguousCount;
      this.promotionCounts = snapshot.promotionCounts;
      this.observationBytes = snapshot.observationBytes;
      this.repeatSightingCount = snapshot.repeatSightingCount || 0;
      this.completedRepeatSightingCount = snapshot.completedRepeatSightingCount || 0;
      this.completedCount = snapshot.completedCount || 0;
      this.partNumber = snapshot.partNumber || 1;
      this.completedPromotionCounts = snapshot.completedPromotionCounts || { organic: 0, promoted: 0, ambiguous: 0 };
      this.completedAmbiguousCount = snapshot.completedAmbiguousCount || 0;
      this.stopAfterRollover = snapshot.stopAfterRollover || false;

      if (reply?.blocked) {
        this.blockedConfirmed = true;
        this.state = 'ERROR';
        this.stopCode = 'RETENTION_FAILURE';
        this.stoppedAt = Date.now();
        return;
      }
      if (this.state === 'ROLLING_OVER') {
        this.state = 'ERROR';
        this.stopCode = 'AUTO_EXPORT_INTERRUPTED';
        this.stoppedAt = Date.now();
        this.event('AUTO_EXPORT_INTERRUPTED');
        void this.persist();
      }

      this.identityIndexes.clear();
      this.observations.forEach((observation, index) => {
        const stable = [observation.platform_post_id, observation.canonical_permalink].filter((value): value is string => !!value);
        const keys = stable.length > 0
          ? stable
          : [`${(observation.authors as Array<{ handle?: string | null }>)[0]?.handle || 'unknown'}:${observation.displayed_timestamp || 'unknown'}:${observation.visible_text || ''}`];
        keys.forEach((identity) => this.identityIndexes.set(String(identity), index));
      });

      // Manual pause ALWAYS stays paused after a page refresh.
      // Only active CAPTURING or refresh-induced PAUSED_HIDDEN reconnect automatically.
      const resumeAfterRefresh = this.state === 'CAPTURING' ||
        (this.state === 'PAUSED_HIDDEN' && (this.backgroundCapture || document.visibilityState === 'visible'));
      if (resumeAfterRefresh) {
        this.state = 'CAPTURING';
        this.pauseReason = 'PAGE_RELOADED';
        this.event('RECONNECTED_AFTER_PAGE_RELOAD');
        this.attach();
        const remaining = Math.max(0, this.durationLimitSeconds * 1000 - (Date.now() - (this.startedAt || Date.now())));
        this.setDurationTimer(remaining);
        void this.persist();
      }
    } catch {
      if (this.initialRestoreRevoked || epoch !== this.captureEpoch) return;
      this.blockedConfirmed = true;
      this.state = 'ERROR';
      this.stopCode = 'RETENTION_FAILURE';
      this.stoppedAt = Date.now();
    }
  }

  private snapshot(): CollectorSessionSnapshot {
    return {
      revision: ++this.revision,
      state: this.state,
      observations: this.observations,
      events: this.events,
      sessionId: this.sessionId,
      startedAt: this.startedAt,
      stoppedAt: this.stoppedAt,
      lastSavedAt: this.committedSnapshot?.lastSavedAt || null,
      stopCode: this.stopCode,
      ambiguousCount: this.ambiguousCount,
      promotionCounts: this.promotionCounts,
      observationBytes: this.observationBytes,
      repeatSightingCount: this.repeatSightingCount,
      completedRepeatSightingCount: this.completedRepeatSightingCount,
      completedCount: this.completedCount,
      partNumber: this.partNumber,
      completedPromotionCounts: this.completedPromotionCounts,
      completedAmbiguousCount: this.completedAmbiguousCount,
      stopAfterRollover: this.stopAfterRollover,
      assistedEver: this.assistedEver,
      backgroundEver: this.backgroundEver,
      backgroundCapture: this.backgroundCapture,
      continuousMode: this.continuousMode,
      batchSize: this.batchSize,
      sourceSlug: this.sourceSlug,
      durationLimitSeconds: this.durationLimitSeconds,
      autoExportOnDuration: this.autoExportOnDuration,
      pauseReason: this.pauseReason,
      scrollPauseReason: this.scrollPauseReason,
    };
  }

  private persist(): Promise<boolean> {
    if (this.captureBlocked() || this.needsEmptyClaim) return Promise.resolve(false);
    const snapshot = this.snapshot();
    this.queuedSnapshot = snapshot;
    const result = new Promise<boolean>((resolve) => this.writeWaiters.push({ revision: snapshot.revision, sessionId: snapshot.sessionId, resolve }));
    void this.flushSnapshot();
    return result;
  }

  private async flushSnapshot(): Promise<void> {
    if (this.captureBlocked() || this.needsEmptyClaim || this.sendingSnapshot || !this.queuedSnapshot) return;
    const epoch = this.captureEpoch;
    const snapshot = structuredClone(this.queuedSnapshot);
    this.queuedSnapshot = null;
    this.sendingSnapshot = true;
    let saved = false;
    let error = 'SESSION_STORAGE_WRITE_FAILED';
    let savedAt: string | null = null;
    let backupFailed = false;
    try {
      const reply = await browser.runtime.sendMessage({
        type: 'XFI_SESSION_WRITE',
        clientId: this.clientId,
        clearEpoch: epoch,
        snapshot,
      }) as { ok?: boolean; error?: string; lastSavedAt?: string; localBackupFailed?: boolean };
      saved = reply?.ok === true;
      error = reply?.error || error;
      savedAt = typeof reply?.lastSavedAt === 'string' ? reply.lastSavedAt : null;
      backupFailed = reply?.localBackupFailed === true;
    } catch { /* Handled below if this belongs to the active session. */ }
    if (epoch !== this.captureEpoch) return;
    if (
      saved &&
      snapshot.revision > this.clearedRevision &&
      (!this.committedSnapshot || snapshot.revision > this.committedSnapshot.revision)
    ) {
      snapshot.lastSavedAt = savedAt || snapshot.lastSavedAt || new Date().toISOString();
      this.committedSnapshot = snapshot;
      this.localBackupFailed = backupFailed;
    }
    const resolved = this.writeWaiters.filter((waiter) => waiter.revision <= snapshot.revision);
    this.writeWaiters = this.writeWaiters.filter((waiter) => waiter.revision > snapshot.revision);
    for (const waiter of resolved) waiter.resolve(saved && waiter.sessionId === snapshot.sessionId);
    if (
      !saved &&
      snapshot.sessionId === this.sessionId &&
      (error !== 'STALE_SESSION_WRITE' || snapshot.revision >= this.revision)
    ) {
      this.persistenceFailure(error, snapshot.sessionId);
    }
    this.sendingSnapshot = false;
    void this.flushSnapshot();
  }

  private async clearPersisted(discardedSessionId: string | null): Promise<boolean> {
    if (!discardedSessionId) return true;
    const epoch = this.captureEpoch;
    const revision = ++this.revision;
    try {
      const reply = await browser.runtime.sendMessage({
        type: 'XFI_SESSION_CLEAR',
        clearEpoch: epoch,
        clientId: this.clientId,
        revision,
        sessionId: discardedSessionId,
      }) as { ok?: boolean; stale?: boolean };
      if (epoch !== this.captureEpoch) return false;
      if (reply?.ok && !reply.stale) {
        this.clearedRevision = revision;
        return true;
      }
    } catch { /* Mark prior session blocked below. */ }
    if (epoch === this.captureEpoch) this.blockDiscardedSession(discardedSessionId);
    return false;
  }

  private blockDiscardedSession(sessionId: string | null): void {
    if (!sessionId) return;
    const epoch = this.captureEpoch;
    try {
      void browser.runtime.sendMessage({
        type: 'XFI_SESSION_FAIL_CLOSED',
        clientId: this.clientId,
        clearEpoch: epoch,
        revision: ++this.revision,
        sessionId,
      }).then((reply: { ok?: boolean }) => {
        if (epoch === this.captureEpoch && reply?.ok && (!this.sessionId || this.sessionId === sessionId)) this.blockedConfirmed = true;
      }, () => undefined);
    } catch { /* Background unavailable. */ }
  }

  private persistenceFailure(reason: string, sessionId: string | null): void {
    if (!sessionId || this.sessionId !== sessionId || this.stopCode === 'RETENTION_FAILURE') return;
    this.queuedSnapshot = null;
    for (const waiter of this.writeWaiters) waiter.resolve(false);
    this.writeWaiters = [];
    this.detach();
    this.stopCode = 'RETENTION_FAILURE';
    this.stoppedAt = Date.now();
    this.state = 'ERROR';
    this.event('RETENTION_FAILURE', reason);
    const epoch = this.captureEpoch;
    try {
      void browser.runtime.sendMessage({
        type: 'XFI_SESSION_FAIL_CLOSED',
        clientId: this.clientId,
        clearEpoch: epoch,
        revision: ++this.revision,
        sessionId,
      }).then((reply: { ok?: boolean }) => {
        if (epoch === this.captureEpoch && reply?.ok && this.sessionId === sessionId) this.blockedConfirmed = true;
      }, () => undefined);
    } catch { /* Active page remains stopped. */ }
  }

  status(): CollectorStatus {
    const committed = this.committedSnapshot;
    const committedState = this.blockedConfirmed ? 'ERROR' : committed?.state || 'ARMED';
    const committedStopCode = this.blockedConfirmed ? 'RETENTION_FAILURE' : committed?.stopCode || null;
    const committedSessionId = committed?.sessionId || null;
    const pendingObservationCount = this.sessionId && this.sessionId === committedSessionId
      ? Math.max(0, this.observations.length - (committed?.observations.length || 0))
      : this.observations.length;
    const startedAt = committed?.startedAt || null;
    const now = committed?.stoppedAt ?? Date.now();
    const limitSeconds = committed?.durationLimitSeconds || this.durationLimitSeconds;
    const elapsedSeconds = startedAt === null ? 0 : Math.max(0, Math.floor((now - startedAt) / 1000));
    const hasCustomDuration = limitSeconds < LIMITS.maxDurationSeconds;
    const remainingSeconds = startedAt !== null && hasCustomDuration && ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(committedState)
      ? Math.max(0, limitSeconds - elapsedSeconds)
      : null;
    return {
      state: committedState,
      pendingState: this.state !== committedState ? this.state : null,
      pendingObservationCount,
      pendingChanges: !this.blockedConfirmed && this.revision > (committed?.revision || this.clearedRevision),
      pendingPersistenceFailure: this.state === 'ERROR' && this.stopCode === 'RETENTION_FAILURE' && !this.blockedConfirmed,
      snapshotRevision: committed?.revision,
      observationCount: committed?.observations.length || 0,
      totalObservationCount: (committed?.completedCount || 0) + (committed?.observations.length || 0),
      repeatSightingCount: (committed?.completedRepeatSightingCount || 0) + (committed?.repeatSightingCount || 0),
      partNumber: committed?.partNumber || 1,
      organicCount: (committed?.completedPromotionCounts?.organic || 0) + (committed?.promotionCounts.organic || 0),
      promotedCount: (committed?.completedPromotionCounts?.promoted || 0) + (committed?.promotionCounts.promoted || 0),
      ambiguousCount: (committed?.completedAmbiguousCount || 0) + (committed?.ambiguousCount || 0) + (committed?.promotionCounts.ambiguous || 0),
      reviewFlagCount: committed ? countReviewFlagged(committed.observations) : 0,
      hardStopCode: committedStopCode,
      startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
      lastSavedAt: committed?.lastSavedAt || null,
      elapsedSeconds,
      durationLimitSeconds: limitSeconds,
      remainingSeconds,
      sessionId: committedSessionId,
      sourceSlug: committed?.sourceSlug || this.sourceSlug,
      detectedHandle: this.detectProfileHandle(),
      autoScroll: this.autoScroll,
      backgroundCapture: this.backgroundCapture,
      continuousMode: this.continuousMode,
      batchSize: this.batchSize,
      scrollRate: this.scrollRate,
      pauseReason: committed?.pauseReason ?? committed?.scrollPauseReason ?? this.pauseReason,
      scrollPauseReason: this.scrollPauseReason,
      localBackupFailed: this.localBackupFailed,
      networkRequests: 0,
      accountActions: 0,
    };
  }

  messageStatus(): CollectorResponse {
    return { ok: true, status: this.status() };
  }

  private detectProfileHandle(): string | null {
    const link = document.querySelector<HTMLAnchorElement>('a[data-testid="AppTabBar_Profile_Link"]');
    const match = link?.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})(?:\/|$)/);
    return match?.[1] ? sanitizeHandle(match[1]) || null : null;
  }

  async start(opts: {
    clearEpoch?: number;
    autoScroll?: boolean;
    scrollRate?: number;
    backgroundCapture?: boolean;
    continuousMode?: boolean;
    batchSize?: number;
    sourceSlug?: string;
    durationMinutes?: number;
    autoExportOnDuration?: boolean;
  } = {}): Promise<CollectorResponse> {
    const epoch = this.captureEpoch;
    if (!(await this.syncCaptureClearState()) || epoch !== this.captureEpoch ||
        (opts.clearEpoch !== undefined && opts.clearEpoch !== epoch)) {
      return this.response(false, 'CAPTURE_CLEAR_PENDING');
    }
    if (!['ARMED', 'STOPPED'].includes(this.state)) return this.response(false, 'INVALID_STATE');
    if (this.needsEmptyClaim) {
      if (this.claimToken) return this.response(false, 'START_PENDING');
      const token = {};
      this.claimToken = token;
      try {
        const reply = await browser.runtime.sendMessage({
          type: 'XFI_SESSION_READ', clientId: this.clientId, documentStartedAt: this.documentStartedAt,
          clearEpoch: epoch, claimEmpty: true,
        }) as { snapshot?: CollectorSessionSnapshot | null; blocked?: boolean } | undefined;
        if (this.claimToken !== token || epoch !== this.captureEpoch || this.captureBlocked() ||
            !reply || reply.blocked || reply.snapshot !== null) {
          return this.response(false, 'CAPTURE_CLAIM_FAILED');
        }
        this.needsEmptyClaim = false;
      } catch { return this.response(false, 'CAPTURE_CLAIM_FAILED'); }
      finally { if (this.claimToken === token) this.claimToken = null; }
    }
    if (epoch !== this.captureEpoch || this.captureBlocked() || !['ARMED', 'STOPPED'].includes(this.state))
      return this.response(false, 'CAPTURE_CLEAR_PENDING');
    const challenge = challengeCode();
    if (challenge) {
      this.hardStop(challenge);
      return this.response(false, challenge);
    }
    if (validScrollRate(opts.scrollRate)) this.scrollRate = opts.scrollRate;
    this.resetSession();
    this.backgroundCapture = opts.backgroundCapture === true;
    this.backgroundEver = this.backgroundCapture;
    this.continuousMode = opts.continuousMode === true;
    this.batchSize = typeof opts.batchSize === 'number' && Number.isInteger(opts.batchSize) && opts.batchSize >= 10
      ? Math.min(LIMITS.maxCandidates, opts.batchSize)
      : 500;
    this.sourceSlug = opts.sourceSlug
      ? sanitizeSlug(opts.sourceSlug, 'fyp')
      : detectSourceSlugFromUrl(location.href, {
        xHandle: this.detectProfileHandle() || '',
        col1Label: 'AI',
        col1Url: 'https://x.com/search?q=AI&src=typed_query&f=live',
        col2Label: 'Education',
        col2Url: 'https://x.com/search?q=education+OR+learning&src=typed_query&f=live',
      });
    this.durationLimitSeconds = typeof opts.durationMinutes === 'number' && Number.isFinite(opts.durationMinutes) && opts.durationMinutes > 0
      ? Math.min(LIMITS.maxDurationSeconds, Math.max(60, Math.floor(opts.durationMinutes * 60)))
      : LIMITS.maxDurationSeconds;
    this.autoExportOnDuration = opts.autoExportOnDuration === true && (opts.durationMinutes || 0) > 0;
    this.completedCount = 0;
    this.completedRepeatSightingCount = 0;
    this.partNumber = 1;
    this.completedPromotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
    this.completedAmbiguousCount = 0;
    this.stopAfterRollover = false;
    this.recentPartIdentities.clear();
    this.state = 'CAPTURING';
    this.startedAt = Date.now();
    this.sessionId = randomId('live-dom');
    this.event('SESSION_STARTED', sourceEventDetail(this.sourceSlug));
    this.attach();
    this.setDurationTimer(this.durationLimitSeconds * 1000);
    const saved = await this.persist();
    if (epoch !== this.captureEpoch) return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    if (!saved || this.state !== 'CAPTURING') {
      return this.response(false, !saved ? 'SESSION_STORAGE_WRITE_FAILED' : 'STATE_CHANGED');
    }
    if (opts.autoScroll === true) {
      const scrolled = this.startScroll(opts.scrollRate);
      if (!scrolled.ok) {
        return this.response(true);
      }
    }
    return this.response(true);
  }

  expireDuration(clearEpoch?: number, sessionId?: string): CollectorResponse {
    if (this.captureBlocked() || (clearEpoch !== undefined && clearEpoch !== this.captureEpoch) ||
        (sessionId !== undefined && sessionId !== this.sessionId)) return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    this.stopScrollInternal('DURATION_LIMIT');
    if (['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN'].includes(this.state)) {
      this.limitStop('DURATION_LIMIT');
    } else {
      this.detach();
    }
    return this.response(true);
  }

  private isUserTyping(): boolean {
    const active = document.activeElement;
    return !!active && typeof active.matches === 'function' && active.matches('input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]');
  }

  private scrollTarget(): HTMLElement | null {
    const eligible = (element: HTMLElement): boolean => {
      const style = getComputedStyle(element);
      return /(auto|scroll)/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 8;
    };
    for (const post of Array.from(document.querySelectorAll(SELECTORS.post))) {
      if (post.parentElement?.closest(SELECTORS.post) || viewportVisibilityRatio(post) < LIMITS.minimumVisibilityRatio) continue;
      for (let ancestor = post.parentElement; ancestor; ancestor = ancestor.parentElement) {
        if (ancestor instanceof HTMLElement && eligible(ancestor)) return ancestor;
      }
    }
    const root = document.scrollingElement;
    return root instanceof HTMLElement && root.scrollHeight > window.innerHeight + 8 ? root : null;
  }

  setScrollRate(rate: number): CollectorResponse {
    if (!validScrollRate(rate)) return this.response(false, 'INVALID_SCROLL_RATE');
    this.scrollRate = rate;
    return this.response(true);
  }

  startScroll(scrollRate?: number): CollectorResponse {
    if (validScrollRate(scrollRate)) this.scrollRate = scrollRate;
    if (this.state !== 'CAPTURING' || (!this.backgroundCapture && document.visibilityState !== 'visible')) {
      return this.response(false, 'SCROLL_REQUIRES_VISIBLE_CAPTURE');
    }
    const challenge = challengeCode();
    if (challenge) {
      this.hardStop(challenge);
      return this.response(false, challenge);
    }
    if (this.autoScroll) return this.response(true);
    this.autoScroll = true;
    this.assistedEver = true;
    if (this.backgroundCapture) this.backgroundEver = true;
    this.scrollPauseReason = null;
    this.lastScrollProgress = Date.now();
    this.lastScrollObsCount = this.observations.length;
    this.scrollStalls = 0;
    // Deliberate input stops auto-scroll; plain pointermove does not so moving
    // the mouse toward the toolbar/popup never interrupts scrolling.
    for (const type of ['mousedown', 'wheel', 'touchstart', 'keydown']) {
      document.addEventListener(type, this.stopScrollOnInput, { capture: true, passive: true });
    }
    this.event('ASSISTED_SCROLL_STARTED');
    void this.persist();
    this.tickScroll();
    return this.response(true);
  }

  stopScroll(): CollectorResponse {
    this.stopScrollInternal('USER_STOP');
    void this.persist();
    return this.response(true);
  }

  private stopScrollInternal(reason: string): void {
    this.scroller.stop();
    if (this.scrollWatchTimer !== null) {
      window.clearTimeout(this.scrollWatchTimer);
      this.scrollWatchTimer = null;
    }
    for (const type of ['mousedown', 'wheel', 'touchstart', 'keydown']) {
      document.removeEventListener(type, this.stopScrollOnInput, true);
    }
    if (this.autoScroll) this.event('ASSISTED_SCROLL_STOPPED', reason);
    this.autoScroll = false;
    this.scrollPauseReason = reason;
  }

  private tickScroll(): void {
    this.scrollWatchTimer = null;
    if (!this.autoScroll) return;
    const challenge = challengeCode();
    if (challenge) return void this.hardStop(challenge);
    if (this.state !== 'CAPTURING' || (!this.backgroundCapture && document.visibilityState !== 'visible')) {
      this.stopScrollInternal('HIDDEN_OR_STOPPED');
      void this.persist();
      return;
    }
    const now = Date.now();
    if (this.observations.length > this.lastScrollObsCount) {
      this.lastScrollProgress = now;
      this.lastScrollObsCount = this.observations.length;
    }
    if (now - this.lastScrollProgress > 30_000) {
      this.stopScrollInternal('AUTO_SCROLL_NO_PROGRESS');
      void this.persist();
      return;
    }
    const target = this.scrollTarget();
    if (target) {
      this.scroller.run(target);
      if (this.scrollPauseReason === 'WAITING_FOR_FEED') this.scrollPauseReason = null;
    } else {
      this.scroller.stop();
      this.scrollStalls += 1;
      if (this.scrollStalls >= 15) {
        this.stopScrollInternal('NO_SCROLLABLE_FEED');
        void this.persist();
        return;
      }
      this.scrollPauseReason = 'WAITING_FOR_FEED';
    }
    const epoch = this.captureEpoch;
    this.scrollWatchTimer = window.setTimeout(() => {
      if (epoch === this.captureEpoch && !this.captureBlocked()) this.tickScroll();
    }, 500);
  }

  async pause(): Promise<CollectorResponse> {
    if (this.state !== 'CAPTURING' && this.state !== 'PAUSED_HIDDEN') {
      return this.response(false, 'INVALID_STATE');
    }
    this.detach();
    this.state = 'PAUSED';
    this.pauseReason = 'PAUSED_USER';
    this.event('STOPPED_USER', 'PAUSED_USER');
    const saved = await this.persist();
    return this.response(saved && this.state === 'PAUSED', saved ? undefined : 'SESSION_STORAGE_WRITE_FAILED');
  }

  async resume(opts: {
    autoScroll?: boolean;
    scrollRate?: number;
    backgroundCapture?: boolean;
    durationMinutes?: number;
    autoExportOnDuration?: boolean;
  } = {}): Promise<CollectorResponse> {
    const epoch = this.captureEpoch;
    if (this.state !== 'PAUSED' && this.state !== 'PAUSED_HIDDEN') {
      return this.response(false, 'INVALID_STATE');
    }
    const challenge = challengeCode();
    if (challenge) {
      this.hardStop(challenge);
      return this.response(false, challenge);
    }
    const allowBg = opts.backgroundCapture !== undefined ? opts.backgroundCapture : this.backgroundCapture;
    if (!allowBg && document.visibilityState !== 'visible') {
      return this.response(false, 'TAB_NOT_VISIBLE');
    }
    this.backgroundCapture = allowBg;
    if (allowBg) this.backgroundEver = true;
    if (validScrollRate(opts.scrollRate)) this.scrollRate = opts.scrollRate;
    this.state = 'CAPTURING';
    this.pauseReason = null;
    this.event('SESSION_CONTINUED', 'RESUMED_USER');
    this.attach();
    const remaining = Math.max(0, this.durationLimitSeconds * 1000 - (Date.now() - (this.startedAt || Date.now())));
    this.setDurationTimer(remaining);
    const saved = await this.persist();
    if (epoch !== this.captureEpoch) return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    if (!saved || this.state !== 'CAPTURING') {
      return this.response(false, !saved ? 'SESSION_STORAGE_WRITE_FAILED' : 'STATE_CHANGED');
    }
    if (opts.autoScroll === true) this.startScroll(opts.scrollRate);
    return this.response(true);
  }

  async stop(): Promise<CollectorResponse> {
    this.stopScrollInternal('CAPTURE_STOPPED');
    if (this.state === 'ROLLING_OVER') {
      this.stopAfterRollover = true;
      const saved = await this.persist();
      return this.response(saved, saved ? undefined : 'SESSION_STORAGE_WRITE_FAILED');
    }
    if (!['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ARMED'].includes(this.state)) {
      this.detach();
      return this.response(false, 'INVALID_STATE');
    }
    this.detach();
    this.state = 'STOPPED';
    this.stoppedAt = Date.now();
    this.pauseReason = null;
    this.event('STOPPED_USER');
    if (!this.sessionId) return this.response(true);
    const saved = await this.persist();
    return this.response(
      saved && this.state === 'STOPPED',
      !saved ? 'SESSION_STORAGE_WRITE_FAILED' : this.state === 'STOPPED' ? undefined : 'STATE_CHANGED',
    );
  }

  async discard(): Promise<CollectorResponse> {
    const epoch = this.captureEpoch;
    this.detach();
    const discardedSessionId = this.sessionId;
    this.state = 'PAUSED_HIDDEN';
    const cleared = await this.clearPersisted(discardedSessionId);
    if (epoch !== this.captureEpoch) return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    if (!cleared) {
      this.state = 'ERROR';
      this.stopCode = 'RETENTION_FAILURE';
      return this.response(false, 'SESSION_STORAGE_WRITE_FAILED');
    }
    this.resetSession();
    this.completedCount = 0;
    this.completedRepeatSightingCount = 0;
    this.partNumber = 1;
    this.completedPromotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
    this.completedAmbiguousCount = 0;
    this.stopAfterRollover = false;
    this.recentPartIdentities.clear();
    this.committedSnapshot = null;
    this.exportSnapshot = null;
    this.blockedConfirmed = false;
    this.localBackupFailed = false;
    this.state = 'ARMED';
    return this.response(true);
  }

  async exportPacket(): Promise<CollectorResponse> {
    const epoch = this.captureEpoch;
    if (this.captureBlocked() || this.needsEmptyClaim) return this.response(false, 'CAPTURE_CLEAR_PENDING');
    const committed = this.committedSnapshot;
    if (!committed?.sessionId || !committed.startedAt || committed.observations.length === 0) {
      return this.response(false, 'NOTHING_TO_EXPORT');
    }
    const status = this.status();
    const { json, totalBytes } = await buildV2Envelope(committed);
    if (epoch !== this.captureEpoch || this.captureBlocked() || this.needsEmptyClaim)
      return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    if (totalBytes + 1 > LIMITS.maxPacketBytes) {
      this.limitStop('PACKET_LIMIT');
      return this.response(false, 'PACKET_LIMIT');
    }
    const chunks: Array<[number, number]> = [];
    for (let start = 0; start < json.length;) {
      let end = Math.min(start + 262_144, json.length);
      if (end < json.length && /[\uD800-\uDBFF]/.test(json.charAt(end - 1))) end -= 1;
      chunks.push([start, end]);
      start = end;
    }
    const id = randomId('export');
    this.exportSnapshot = { id, sessionId: committed.sessionId, json, chunks };
    return {
      ok: true,
      status,
      export: { id, sessionId: committed.sessionId, revision: committed.revision, chunkCount: chunks.length, totalBytes },
    };
  }

  exportChunk(id: string, index: number): CollectorResponse {
    if (this.captureBlocked() || this.needsEmptyClaim) return this.response(false, 'CAPTURE_CLEAR_PENDING');
    const snapshot = this.exportSnapshot;
    if (!snapshot || id !== snapshot.id || !Number.isInteger(index) || index < 0 || index >= snapshot.chunks.length) {
      return this.response(false, 'INVALID_EXPORT_CHUNK');
    }
    const [start, end] = snapshot.chunks[index]!;
    return { ...this.response(true), chunk: snapshot.json.slice(start, end) };
  }

  releaseExport(id: string): CollectorResponse {
    if (this.exportSnapshot?.id !== id) return this.response(false, 'INVALID_EXPORT_ID');
    this.exportSnapshot = null;
    return this.response(true);
  }

  async completeRollover(sessionId: string): Promise<CollectorResponse> {
    const epoch = this.captureEpoch;
    if (this.state !== 'ROLLING_OVER' || this.sessionId !== sessionId) return this.response(false, 'STALE_ROLLOVER');
    const completed = this.observations.length;
    const completedRepeats = this.repeatSightingCount;
    const partPromotionCounts = { ...this.promotionCounts };
    const partAmbiguousCount = this.ambiguousCount;
    const shouldStop = this.stopAfterRollover;
    const shouldScroll = this.resumeScrollAfterRollover;
    const keepContinuous = this.continuousMode;
    const keepBatchSize = this.batchSize;
    const keepSourceSlug = this.sourceSlug;
    const keepBg = this.backgroundCapture;
    const keepBgEver = this.backgroundEver;
    // Keep identity strings for the entire previous part so overlapping visible
    // cards right after rollover cannot be duplicated into the next file.
    this.recentPartIdentities = new Set(
      this.observations.flatMap((item) =>
        [item.platform_post_id, item.canonical_permalink].filter((value): value is string => typeof value === 'string' && !!value),
      ),
    );
    this.detach();
    this.resetSession();
    this.continuousMode = keepContinuous;
    this.batchSize = keepBatchSize;
    this.sourceSlug = keepSourceSlug;
    this.backgroundCapture = keepBg;
    this.backgroundEver = keepBgEver;
    this.completedCount += completed;
    this.completedRepeatSightingCount += completedRepeats;
    this.completedPromotionCounts.organic += partPromotionCounts.organic;
    this.completedPromotionCounts.promoted += partPromotionCounts.promoted;
    this.completedPromotionCounts.ambiguous += partPromotionCounts.ambiguous;
    this.completedAmbiguousCount += partAmbiguousCount;
    this.partNumber += 1;
    this.state = shouldStop ? 'STOPPED' : 'CAPTURING';
    this.sessionId = randomId('live-dom');
    this.startedAt = Date.now();
    this.event(shouldStop ? 'STOPPED_USER' : 'SESSION_CONTINUED', sourceEventDetail(this.sourceSlug));
    if (!shouldStop) {
      this.attach();
      this.setDurationTimer(this.durationLimitSeconds * 1000);
    } else this.stoppedAt = Date.now();
    const saved = await this.persist();
    if (epoch !== this.captureEpoch) return this.response(false, 'CAPTURE_EPOCH_CHANGED');
    this.rollingOver = false;
    this.stopAfterRollover = false;
    this.resumeScrollAfterRollover = false;
    if (saved && !shouldStop && shouldScroll) {
      this.startScroll(this.scrollRate);
    }
    return this.response(saved, saved ? undefined : 'SESSION_STORAGE_WRITE_FAILED');
  }

  private async rollover(reason: string): Promise<void> {
    if (this.rollingOver || this.state !== 'CAPTURING' || !this.sessionId) return;
    const epoch = this.captureEpoch;
    this.rollingOver = true;
    this.resumeScrollAfterRollover = this.autoScroll;
    this.state = 'ROLLING_OVER';
    this.event('PART_ROLLOVER', reason);
    this.detach();
    const saved = await this.persist();
    if (epoch !== this.captureEpoch) return;
    if (!saved) { this.rollingOver = false; return; }
    try {
      const reply = await browser.runtime.sendMessage({
        type: 'XFI_AUTO_SAVE_EXPORT',
        clientId: this.clientId,
        clearEpoch: epoch,
        sessionId: this.sessionId,
      }) as { ok?: boolean; error?: string };
      if (epoch !== this.captureEpoch || reply?.ok) return;
      this.stopCode = reply?.error || 'AUTO_EXPORT_FAILED';
    } catch { if (epoch !== this.captureEpoch) return; this.stopCode = 'AUTO_EXPORT_FAILED'; }
    this.rollingOver = false;
    this.stopAfterRollover = false;
    this.detach();
    this.state = 'ERROR';
    this.stoppedAt = Date.now();
    this.event('AUTO_EXPORT_FAILED', this.stopCode);
    void this.persist();
  }

  private response(ok: boolean, error?: string): CollectorResponse {
    return { ok, status: this.status(), ...(error ? { error } : {}) };
  }

  private resetSession(): void {
    this.observations = [];
    this.events = [];
    this.sessionId = null;
    this.startedAt = null;
    this.stoppedAt = null;
    this.stopCode = null;
    this.pauseReason = null;
    this.ambiguousCount = 0;
    this.promotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
    this.observationBytes = 0;
    this.repeatSightingCount = 0;
    this.rollingOver = false;
    this.assistedEver = false;
    this.backgroundEver = false;
    this.autoScroll = false;
    this.scrollPauseReason = null;
    this.seenSignatures.clear();
    this.identityIndexes.clear();
    this.nodeKeys = new WeakMap();
    this.ratios = new WeakMap();
    this.activeVisibleNodes = new WeakSet();
  }

  private event(code: string, detail: string | null = null): void {
    // Preserve lifecycle and failure evidence across long sessions instead of
    // filling the bounded event buffer with the first few hundred card events.
    if (this.events.length >= LIMITS.maxEvents) {
      const routine = this.events.findIndex((item) => item.event_code === 'OBSERVATION_ACCEPTED' || item.event_code === 'OBSERVATION_UPDATED');
      this.events.splice(routine >= 0 ? routine : 1, 1);
    }
    this.events.push({ event_code: code, at: new Date().toISOString(), safe_detail_code: detail });
  }

  private nodeKey(element: Element): string {
    let value = this.nodeKeys.get(element);
    if (!value) {
      value = `x-node-${++this.nodeCounter}`;
      this.nodeKeys.set(element, value);
    }
    return value;
  }

  private identityKeys(parsed: ReturnType<typeof parseCard>): string[] {
    return Array.from(new Set([
      parsed.platformPostId,
      parsed.canonicalPermalink,
      `${parsed.handle || 'unknown'}:${parsed.displayedTimestamp || 'unknown'}:${parsed.visibleText || ''}`,
    ].filter((value): value is string => !!value)));
  }

  private scanVisibleCards(): void {
    if (this.state !== 'CAPTURING' || (!this.backgroundCapture && document.visibilityState !== 'visible')) return;
    document.querySelectorAll(SELECTORS.post).forEach((card) => {
      if (card.parentElement?.closest(SELECTORS.post)) return;
      const ratio = viewportVisibilityRatio(card);
      this.ratios.set(card, ratio);
      if (ratio >= LIMITS.minimumVisibilityRatio) {
        this.process(card);
      } else {
        this.activeVisibleNodes.delete(card);
      }
    });
  }

  private attach(): void {
    if (this.state !== 'CAPTURING' || this.intersectionObserver || this.mutationObserver) return;
    const challenge = challengeCode();
    if (challenge) return void this.hardStop(challenge);
    const epoch = this.captureEpoch;
    this.intersectionObserver = new IntersectionObserver((entries) => {
      if (epoch !== this.captureEpoch || this.captureBlocked()) return;
      for (const entry of entries) {
        const effective = entry.isIntersecting ? Math.max(entry.intersectionRatio, viewportVisibilityRatio(entry.target)) : 0;
        this.ratios.set(entry.target, effective);
        if (effective >= LIMITS.minimumVisibilityRatio) {
          this.process(entry.target);
        } else {
          this.activeVisibleNodes.delete(entry.target);
        }
      }
    }, { threshold: [0, 0.1, 0.25, LIMITS.minimumVisibilityRatio, 1] });
    this.mutationObserver = new MutationObserver((mutations) => {
      if (epoch !== this.captureEpoch || this.captureBlocked()) return;
      const challengeNow = challengeCode();
      if (challengeNow) return void this.hardStop(challengeNow);
      const changed = new Set<Element>();
      for (const mutation of mutations) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        const card = target?.closest(SELECTORS.post);
        if (card) changed.add(card);
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          if (node.matches(SELECTORS.post)) this.observe(node);
          node.querySelectorAll(SELECTORS.post).forEach((element) => this.observe(element));
        }
      }
      changed.forEach((card) => this.process(card));
    });
    document.querySelectorAll(SELECTORS.post).forEach((element) => this.observe(element));
    this.mutationObserver.observe(document.querySelector('main') || document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['aria-label', 'data-testid', 'href'],
    });
    // Passive read-only scroll listener so tall cards taller than the viewport
    // are checked as the user scrolls naturally. Never mutates scrollTop.
    window.addEventListener('scroll', this.onScrollPassive, { capture: true, passive: true });
  }

  private detach(): void {
    this.stopScrollInternal('CAPTURE_STOPPED');
    this.intersectionObserver?.disconnect();
    this.mutationObserver?.disconnect();
    this.intersectionObserver = null;
    this.mutationObserver = null;
    window.removeEventListener('scroll', this.onScrollPassive, true);
    if (this.scrollRaf !== null) {
      window.cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = null;
    }
    if (this.durationTimer !== null) window.clearTimeout(this.durationTimer);
    this.durationTimer = null;
    this.nodeKeys = new WeakMap();
    this.ratios = new WeakMap();
    this.activeVisibleNodes = new WeakSet();
  }

  private observe(element: Element): void {
    if (element.parentElement?.closest(SELECTORS.post)) return;
    this.intersectionObserver?.observe(element);
  }

  private process(article: Element): void {
    if (this.captureBlocked() || this.needsEmptyClaim || this.state !== 'CAPTURING' || !this.sessionId || !this.startedAt) return;
    const measuredRatio = viewportVisibilityRatio(article);
    const ratio = Math.min(this.ratios.get(article) || 0, measuredRatio);
    if (ratio < LIMITS.minimumVisibilityRatio || (!this.backgroundCapture && document.visibilityState !== 'visible')) {
      this.activeVisibleNodes.delete(article);
      return;
    }
    const rawAreaRatio = cardAreaVisibilityRatio(article);
    const parsed = parseCard(article);
    const identities = this.identityKeys(parsed);
    if (identities.some((candidate) => this.recentPartIdentities.has(candidate))) return;
    const identity = identities[0]!;
    const signature = stableString({
      identity,
      text: parsed.visibleText,
      author: parsed.handle,
      promotion: parsed.promotion,
      media: parsed.media,
      quote: parsed.quote,
      links: parsed.outboundLinks,
    });
    const node = this.nodeKey(article);
    const wasActiveVisible = this.activeVisibleNodes.has(article);
    const existingIndex = identities.map((candidate) => this.identityIndexes.get(candidate)).find((candidate) => candidate !== undefined);

    if (existingIndex === undefined && this.seenSignatures.get(node) === signature) {
      this.activeVisibleNodes.add(article);
      return;
    }

    if (existingIndex !== undefined) {
      // Count genuine repeat sightings: a newly mounted/virtualized card or the
      // same card re-entering the viewport after scrolling away.
      const isRepeatVisit = !wasActiveVisible;
      this.activeVisibleNodes.add(article);
      if (!isRepeatVisit && this.seenSignatures.get(node) === signature) return;

      const existing = this.observations[existingIndex];
      const beforeUpdate = existing ? structuredClone(existing) : null;
      const beforeBytes = this.observationBytes;
      const beforeCounts = { ...this.promotionCounts };
      const beforeEvents = this.events.length;
      const beforeRepeats = this.repeatSightingCount;

      this.seenSignatures.set(node, signature);
      if (isRepeatVisit) this.repeatSightingCount += 1;

      if (existing && existing.promotion.status !== parsed.promotion && existing.promotion.status !== 'ambiguous') {
        const previousBytes = byteLength(existing);
        this.promotionCounts[existing.promotion.status as keyof typeof this.promotionCounts] -= 1;
        existing.promotion = {
          status: 'ambiguous',
          evidence: Array.from(new Set([...existing.promotion.evidence, parsed.promotionEvidence, 'manual_review'])),
          confidence: 0.5,
        };
        const uncertainties = existing.uncertainty as Array<Record<string, unknown>>;
        uncertainties.push({
          code: 'PROMOTION_STATE_CHANGED',
          field: 'promotion',
          severity: 'review',
          requires_review: true,
          safe_detail: 'The visible promotion state changed during this session.',
        });
        this.promotionCounts.ambiguous += 1;
        this.observationBytes += byteLength(existing) - previousBytes;
        this.event('OBSERVATION_UPDATED', 'PROMOTION_STATE_CHANGED');
      }
      if (existing) {
        const before = byteLength(existing);
        let enriched = false;
        if ((!existing.visible_text || String(parsed.visibleText || '').length > String(existing.visible_text).length) && parsed.visibleText) {
          existing.visible_text = parsed.visibleText;
          enriched = true;
        }
        const priorQuote = existing.quote_context as { platform_post_id?: string | null; handle?: string | null; visible_text?: string | null; media?: unknown[] } | null;
        if (parsed.quote && (!priorQuote || (
          (!priorQuote.platform_post_id || !!parsed.quote.id) &&
          (!priorQuote.handle || !!parsed.quote.handle) &&
          String(parsed.quote.text || '').length >= String(priorQuote.visible_text || '').length &&
          parsed.quote.media.length >= (priorQuote.media?.length || 0) &&
          (String(parsed.quote.text || '').length > String(priorQuote.visible_text || '').length || parsed.quote.media.length > (priorQuote.media?.length || 0) || (!priorQuote.platform_post_id && !!parsed.quote.id))
        ))) {
          existing.quote_context = {
            platform_post_id: parsed.quote.id,
            canonical_permalink: parsed.quote.permalink,
            display_name: parsed.quote.displayName,
            handle: parsed.quote.handle,
            visible_text: parsed.quote.text,
            media: parsed.quote.media.map((item) => ({ kind: item.kind, alt_text: item.altText })),
          };
          existing.relationships = parsed.quote.id
            ? [{
              kind: 'quotes',
              source_local_post_id: `${existing.observation_id}-quoted-source`,
              source_platform_post_id: parsed.quote.id,
              confidence: 0.9,
              provenance_ids: [(existing.provenance as Array<{ provenance_id: string }>)[0]!.provenance_id],
            }]
            : [];
          enriched = true;
        }
        if (parsed.outboundLinks.length > (existing.outbound_links as unknown[]).length) {
          existing.outbound_links = parsed.outboundLinks;
          enriched = true;
        }
        const media = existing.media as Array<Record<string, unknown>>;
        if (parsed.media.length > media.length) {
          const provenanceId = (existing.provenance as Array<{ provenance_id: string }>)[0]!.provenance_id;
          existing.media = parsed.media.map((item, index) => ({
            local_media_id: `${existing.observation_id}-media-${index}`,
            kind: item.kind,
            alt_text: item.altText,
            visible_description: item.visibleDescription || null,
            perceptual_fingerprint: null,
            binary_collected: false,
            confidence: item.altText ? 0.9 : 0.6,
            provenance_ids: [provenanceId],
          }));
          enriched = true;
        }
        const uncertainties = existing.uncertainty as Array<{ code: string }>;
        for (const code of parsed.uncertaintyCodes) {
          if (!uncertainties.some((item) => item.code === code) && uncertainties.length < 64) {
            uncertainties.push({
              code,
              field: code === 'PROMPT_INJECTION' ? 'visible_text' : 'observation',
              severity: 'review',
              requires_review: true,
              safe_detail: code === 'PROMPT_INJECTION' ? 'Visible post contains instruction-like text; it remains inert data.' : null,
            } as { code: string });
            enriched = true;
          }
        }
        existing.last_observed_at = new Date().toISOString();
        this.observationBytes += byteLength(existing) - before;
        if (enriched) this.event('OBSERVATION_UPDATED', 'CONTEXT_ENRICHED');
      }
      if (this.observationBytes + 65_536 > LIMITS.maxRefreshRecoveryBytes) {
        if (beforeUpdate) this.observations[existingIndex] = beforeUpdate;
        this.observationBytes = beforeBytes;
        this.promotionCounts = beforeCounts;
        this.events.length = beforeEvents;
        this.repeatSightingCount = beforeRepeats;
        return void this.rollover('REFRESH_RECOVERY_LIMIT');
      }
      identities.forEach((candidate) => this.identityIndexes.set(candidate, existingIndex));
      void this.persist();
      return;
    }

    if (this.observations.length >= LIMITS.maxCandidates) return void this.rollover('QUEUE_LIMIT');

    const appearance = this.observations.length;
    const observationId = `${this.sessionId}-observation-${String(appearance).padStart(3, '0')}`;
    const provenanceId = `${this.sessionId}-provenance-${String(appearance).padStart(3, '0')}`;
    const uncertaintyCodes = [...parsed.uncertaintyCodes];
    if (rawAreaRatio < LIMITS.minimumVisibilityRatio && !uncertaintyCodes.includes('LONG_CARD_PARTIAL_VIEW')) {
      uncertaintyCodes.push('LONG_CARD_PARTIAL_VIEW');
    }
    const uncertainties = uncertaintyCodes.map((code) => ({
      code,
      field: code === 'PROMPT_INJECTION' ? 'visible_text' : 'observation',
      // Instruction-like text is kept as inert data and flagged for review so
      // normal tech/developer posts don't crash an active browsing session.
      severity: 'review',
      requires_review: true,
      safe_detail: code === 'PROMPT_INJECTION'
        ? 'Visible post contains instruction-like text; it remains inert data.'
        : code === 'LONG_CARD_PARTIAL_VIEW'
          ? 'Card is taller than the viewport and was captured while filling the visible area.'
          : null,
    }));
    const ambiguous = uncertaintyCodes.some((code) => ['MISSING_PLATFORM_ID', 'MISSING_AUTHOR_HANDLE', 'MISSING_VISIBLE_CONTENT'].includes(code));
    if (ambiguous) this.ambiguousCount += 1;

    const observation: Observation = {
      observation_id: observationId,
      session_id: this.sessionId,
      appearance_index: appearance,
      top_level: true,
      visibility_ratio: Number(Math.max(LIMITS.minimumVisibilityRatio, Math.min(1, ratio)).toFixed(6)),
      document_visible: document.visibilityState === 'visible',
      platform_post_id: parsed.platformPostId,
      canonical_permalink: parsed.canonicalPermalink,
      visible_text: parsed.visibleText,
      first_observed_at: new Date().toISOString(),
      last_observed_at: new Date().toISOString(),
      outbound_links: parsed.outboundLinks,
      quote_context: parsed.quote
        ? {
          platform_post_id: parsed.quote.id,
          canonical_permalink: parsed.quote.permalink,
          display_name: parsed.quote.displayName,
          handle: parsed.quote.handle,
          visible_text: parsed.quote.text,
          media: parsed.quote.media.map((item) => ({ kind: item.kind, alt_text: item.altText })),
        }
        : null,
      displayed_timestamp: parsed.displayedTimestamp,
      authors: [{
        local_author_id: safeAuthorId(parsed.handle, String(appearance)),
        platform_author_id: null,
        display_name: parsed.displayName,
        handle: parsed.handle,
        role: parsed.quote ? 'quoting' : 'original',
        identity_confidence: parsed.handle ? 0.95 : 0.35,
        uncertainty_codes: parsed.handle ? [] : ['MISSING_AUTHOR_HANDLE'],
      }],
      relationships: parsed.quote?.id
        ? [{
          kind: 'quotes',
          source_local_post_id: `${observationId}-quoted-source`,
          source_platform_post_id: parsed.quote.id,
          confidence: 0.9,
          provenance_ids: [provenanceId],
        }]
        : [],
      media: parsed.media.map((media, index) => ({
        local_media_id: `${observationId}-media-${index}`,
        kind: media.kind,
        alt_text: media.altText,
        visible_description: null,
        perceptual_fingerprint: null,
        binary_collected: false,
        confidence: media.altText ? 0.9 : 0.6,
        provenance_ids: [provenanceId],
      })),
      promotion: {
        status: parsed.promotion,
        evidence: [parsed.promotionEvidence],
        confidence: parsed.promotion === 'organic' ? 0.8 : 1,
      },
      provenance: [{
        provenance_id: provenanceId,
        modality: 'live_dom',
        collector_version: COLLECTOR_VERSION,
        parser_or_ocr_version: PARSER_VERSION,
        field: 'visible_card',
        observed_at: new Date().toISOString(),
        video_time_ms: null,
        crop_xywh: null,
        confidence: ambiguous ? 0.5 : 0.9,
      }],
      uncertainty: uncertainties,
      input_location: {
        viewport_time_ms: Date.now() - this.startedAt,
        video_time_ms: null,
        crop_xywh: null,
      },
      preview_grade: parsed.preview.grade,
      preview_reasons: parsed.preview.reasons,
    };

    const nextBytes = this.observationBytes + byteLength(observation) + 1;
    if (nextBytes > LIMITS.maxPacketBytes - 1_048_576) {
      return void (this.observations.length ? this.rollover('PACKET_LIMIT') : this.limitStop('PACKET_LIMIT'));
    }
    if (this.observationBytes + byteLength(observation) + 65_536 > LIMITS.maxRefreshRecoveryBytes) {
      return void (this.observations.length ? this.rollover('REFRESH_RECOVERY_LIMIT') : this.limitStop('REFRESH_RECOVERY_LIMIT'));
    }

    this.seenSignatures.set(node, signature);
    this.activeVisibleNodes.add(article);
    this.observations.push(observation);
    this.observationBytes = nextBytes;
    this.promotionCounts[parsed.promotion] += 1;
    (identities.length > 1 ? identities.slice(0, -1) : identities).forEach((candidate) => this.identityIndexes.set(candidate, appearance));
    this.event('OBSERVATION_ACCEPTED', 'COUNT_ONLY');
    void this.persist();

    if (this.ambiguousCount / this.observations.length > LIMITS.maxAmbiguityRatio && this.observations.length >= 20) {
      return void this.hardStop('AMBIGUITY_LIMIT');
    }
    const batchCeiling = this.continuousMode ? Math.min(LIMITS.maxCandidates, this.batchSize) : LIMITS.maxCandidates;
    if (this.observations.length >= batchCeiling) void this.rollover('QUEUE_LIMIT');
  }

  private visibilityChanged(): void {
    // Respect explicit manual pause and explicit opt-in background capture.
    if (this.state === 'PAUSED' || this.backgroundCapture) return;
    if (document.visibilityState === 'hidden' && this.state === 'CAPTURING') {
      this.detach();
      this.state = 'PAUSED_HIDDEN';
      this.pauseReason = 'TAB_HIDDEN';
      this.event('PAUSED_DOCUMENT_HIDDEN');
      void this.persist();
    } else if (document.visibilityState === 'visible' && this.state === 'PAUSED_HIDDEN') {
      const challenge = challengeCode();
      if (challenge) return void this.hardStop(challenge);
      this.state = 'CAPTURING';
      this.pauseReason = null;
      this.attach();
      void this.persist();
    }
  }

  private limitStop(code: string): void {
    this.detach();
    this.stopCode = code;
    this.stoppedAt = Date.now();
    this.state = 'LIMIT_REACHED';
    this.event(code);
    const shouldExport = code === 'DURATION_LIMIT' && this.autoExportOnDuration && this.observations.length > 0 && !!this.sessionId;
    const epoch = this.captureEpoch;
    const savedSessionId = this.sessionId;
    const persisted = this.persist();
    if (shouldExport && savedSessionId) {
      void persisted.then((ok) => {
        if (ok && epoch === this.captureEpoch && this.sessionId === savedSessionId) {
          void browser.runtime.sendMessage({
            type: 'XFI_AUTO_SAVE_EXPORT',
            clientId: this.clientId,
            clearEpoch: epoch,
            sessionId: savedSessionId,
          }).catch(() => undefined);
        }
      });
    }
  }

  private hardStop(code: string): void {
    this.detach();
    const safe = HARD_STOPS.has(code) ? code : 'UNKNOWN_TOPOLOGY';
    this.stopCode = safe;
    this.stoppedAt = Date.now();
    this.state = 'ERROR';
    this.event(safe);
    void this.persist();
  }
}

class ActiveCaptureBadge {
  private readonly host = document.createElement('div');
  private readonly dot: HTMLElement;
  private readonly label: HTMLElement;
  private readonly timer: number;
  private enabled = true;

  constructor(private readonly collector: LiveCollector) {
    this.host.id = 'xfi-counter-bubble';
    this.host.setAttribute('data-xfi-counter', '');
    this.host.hidden = true;
    const shadow = this.host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; position: fixed; z-index: 2147483647; top: 72px; right: 16px; pointer-events: none; }
      :host([hidden]) { display: none; }
      .bubble {
        display: inline-flex; align-items: center; gap: 7px;
        padding: 6px 11px; border: 1px solid #334155; border-radius: 999px;
        background: #0f172aeb; box-shadow: 0 4px 16px rgba(0, 0, 0, .28);
        color: #f8fafc; font: 600 12px/1.1 system-ui, -apple-system, sans-serif;
      }
      .dot { width: 8px; height: 8px; border-radius: 999px; background: #10b981; flex: none; }
      .bubble[data-tone="paused"] .dot { background: #f59e0b; }
      .bubble[data-tone="attention"] .dot { background: #f43f5e; }
      .bubble[data-tone="capturing"] .dot { animation: pulse 1.8s ease-in-out infinite; }
      @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .45; } }
      @media (prefers-reduced-motion: reduce) { .bubble[data-tone="capturing"] .dot { animation: none; } }
      @media (prefers-color-scheme: light) {
        .bubble { background: #ffffffeb; border-color: #cbd5e1; color: #0f172a; box-shadow: 0 4px 16px rgba(15, 23, 42, .14); }
      }
    `;
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    this.dot = document.createElement('span');
    this.dot.className = 'dot';
    this.label = document.createElement('span');
    bubble.append(this.dot, this.label);
    shadow.append(style, bubble);
    document.documentElement.append(this.host);

    void this.syncPreference();
    browser.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.xfi_settings_v1) {
        const next = changes.xfi_settings_v1.newValue as { showPageBadge?: boolean } | undefined;
        this.enabled = next?.showPageBadge !== false;
        this.refresh();
      }
    });

    this.refresh();
    this.timer = window.setInterval(() => this.refresh(), 1000);
    window.addEventListener('pagehide', () => {
      window.clearInterval(this.timer);
      this.host.remove();
    }, { once: true });
  }

  private async syncPreference(): Promise<void> {
    try {
      const settings = await getSettings();
      this.enabled = settings.showPageBadge;
      this.refresh();
    } catch { /* Default visible while active. */ }
  }

  private refresh(): void {
    const status = this.collector.status();
    const state = status.pendingState || status.state;
    const active = ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER', 'ERROR', 'LIMIT_REACHED'].includes(state);
    this.host.hidden = !this.enabled || !active;
    if (this.host.hidden) return;
    const plain = plainStateLabel(state, { observationCount: status.totalObservationCount });
    const count = status.totalObservationCount;
    const bubble = this.dot.parentElement!;
    bubble.setAttribute(
      'data-tone',
      plain === 'Capturing' ? 'capturing' : plain === 'Paused' ? 'paused' : 'attention',
    );
    const suffix = count === 1 ? '1 post' : `${count} posts`;
    this.label.textContent = state === 'ROLLING_OVER'
      ? `XFI · Saving part ${status.partNumber}…`
      : status.autoScroll
        ? status.backgroundCapture
          ? `XFI · Auto-scroll (bg) · ${suffix}`
          : `XFI · Auto-scrolling · ${suffix}`
        : `XFI · ${plain} · ${suffix}`;
    this.host.setAttribute('aria-label', `X Feed Intelligence ${plain}, ${count} distinct posts captured`);
  }
}

export default defineContentScript({
  matches: ['https://x.com/*'],
  runAt: 'document_idle',
  allFrames: false,
  noScriptStartedPostMessage: true,
  main() {
    const collector = new LiveCollector();
    void collector.ready().then(async () => {
      try {
        const s = await getSettings();
        collector.setScrollRate(s.scrollRate);
      } catch { /* Default scroll rate remains active. */ }
      new ActiveCaptureBadge(collector);
      // Check for a one-shot start armed by Refresh-before-start or a scheduled alarm.
      try {
        const epoch = collector.currentClearEpoch();
        const pending = await browser.runtime.sendMessage({
          type: 'XFI_CONSUME_PENDING_START',
          documentStartedAt: performance.timeOrigin,
          clearEpoch: epoch,
        }) as { start?: boolean; options?: Parameters<LiveCollector['start']>[0] } | undefined;
        if (epoch === collector.currentClearEpoch() && pending?.start && pending.options && ['ARMED', 'STOPPED'].includes(collector.status().state)) {
          window.setTimeout(() => {
            if (epoch === collector.currentClearEpoch()) void collector.start({ ...pending.options, clearEpoch: epoch });
          }, 800);
        }
      } catch { /* No pending start. */ }
    });
    browser.storage?.onChanged?.addListener((changes, area) => {
      if (area === 'local' && changes.xfi_settings_v1) {
        const next = changes.xfi_settings_v1.newValue as { scrollRate?: number } | undefined;
        if (validScrollRate(next?.scrollRate)) collector.setScrollRate(next.scrollRate);
      }
    });
    browser.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
      if (sender.id !== browser.runtime.id || !message || typeof message !== 'object' || !('type' in message)) return undefined;
      if ((message as { type: string }).type === 'XFI_INVALIDATE_CAPTURE') {
        const epoch = (message as { clearEpoch?: number }).clearEpoch;
        sendResponse(collector.invalidateCapture(typeof epoch === 'number' ? epoch : -1));
        return true;
      }
      const command = message as CollectorCommand;
      const epoch = collector.currentClearEpoch();
      void collector.ready().then(async () => {
        if (!(await collector.syncCaptureClearState()) || epoch !== collector.currentClearEpoch() ||
            (command.clearEpoch !== undefined && command.clearEpoch !== epoch)) {
          sendResponse({ ok: false, status: collector.status(), error: 'CAPTURE_CLEAR_PENDING' });
          return;
        }
        switch (command.type) {
          case 'XFI_STATUS': sendResponse(collector.messageStatus()); break;
          case 'XFI_START': sendResponse(await collector.start(command)); break;
          case 'XFI_PAUSE': sendResponse(await collector.pause()); break;
          case 'XFI_RESUME': sendResponse(await collector.resume(command)); break;
          case 'XFI_SCROLL_START': sendResponse(collector.startScroll(command.scrollRate)); break;
          case 'XFI_SCROLL_STOP': sendResponse(collector.stopScroll()); break;
          case 'XFI_SCROLL_RATE': sendResponse(collector.setScrollRate(command.scrollRate)); break;
          case 'XFI_DURATION_EXPIRED': sendResponse(collector.expireDuration(command.clearEpoch, command.sessionId)); break;
          case 'XFI_STOP': sendResponse(await collector.stop()); break;
          case 'XFI_EXPORT': sendResponse(await collector.exportPacket()); break;
          case 'XFI_EXPORT_CHUNK': sendResponse(collector.exportChunk(command.exportId, command.index)); break;
          case 'XFI_EXPORT_RELEASE': sendResponse(collector.releaseExport(command.exportId)); break;
          case 'XFI_ROLLOVER_COMPLETE': sendResponse(await collector.completeRollover(command.sessionId)); break;
          case 'XFI_DISCARD': sendResponse(await collector.discard()); break;
          default: return;
        }
      }).catch(() => sendResponse({ ok: false, status: collector.status(), error: 'COLLECTOR_COMMAND_FAILED' }));
      return true;
    });
  },
});

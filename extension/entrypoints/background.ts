import { browser } from 'wxt/browser';
import {
  LIMITS, STORAGE_SCHEMA_VERSION, CAPTURE_CLEAR_KEY, parseCaptureClearState,
  type CaptureClearState,
  type BackgroundOverview, type CollectorCommand, type CollectorResponse,
  type CollectorSessionSnapshot, type RecoverySummary, type SaveExportReply,
  type ScheduleState, type StartOptions, type VerifiedExportRecord,
} from '../lib/contracts';
import { buildV2Envelope, countReviewFlagged } from '../lib/envelope';
import {
  clearOwnedExportRetryKeys, exportBasename, findUnverifiedOwnedExport, getExportCount,
  reconcileOwnedExports, startOwnedExport, type OwnedDownload,
} from '../lib/export-retention';
import { registerMessageHandler } from '../lib/message-handler';
import { getSettings, saveSettings, validScheduleTime } from '../lib/settings';

type OffscreenReply = { ok: boolean; url?: string; error?: string };
type SessionTombstone = { revision: number; cleared: true };
type SessionFailure = { revision: number; sessionId: string };
type SessionOwner = { clientId: string; documentStartedAt: number };
type StoredRecovery = {
  snapshot: CollectorSessionSnapshot;
  tabId: number | null;
  localBackupFailed?: boolean;
};
type StorageMeta = {
  version: number;
  installedAt: string | null;
  updatedAt: string | null;
  previousVersion: string | null;
};

const SESSION_PREFIX = 'xfi_tab_session_v1_';
const RECOVERY_KEY = 'xfi_recovery_session_v1';
const LAST_EXPORT_KEY = 'xfi_last_export_v1';
const VERIFIED_EXPORTS_KEY = 'xfi_verified_exports_v1';
const STORAGE_META_KEY = 'xfi_storage_meta_v1';
const SCHEDULE_META_KEY = 'xfi_schedule_meta_v1';
const PENDING_START_PREFIX = 'xfi_pending_start_';
const ALARM_ONESHOT = 'xfi_oneshot_start';
const ALARM_DAILY = 'xfi_daily_schedule';
const ALARM_DURATION_PREFIX = 'xfi_duration_';
const sessionKey = (tabId: number) => `${SESSION_PREFIX}${tabId}`;
const failedKey = (tabId: number) => `${SESSION_PREFIX}failed_${tabId}`;
const ownerKey = (tabId: number) => `${SESSION_PREFIX}owner_${tabId}`;
const pendingStartKey = (tabId: number) => `${PENDING_START_PREFIX}${tabId}`;
const durationAlarmName = (tabId: number, epoch?: number, sessionId?: string) =>
  `${ALARM_DURATION_PREFIX}${tabId}${epoch !== undefined && sessionId ? `:${epoch}:${sessionId}` : ''}`;
async function clearDurationAlarms(tabId: number): Promise<void> {
  if (!browser.alarms) return;
  const legacy = durationAlarmName(tabId);
  await browser.alarms.clear(legacy);
  if (typeof browser.alarms.getAll !== 'function') return;
  for (const alarm of await browser.alarms.getAll()) {
    if (alarm.name.startsWith(`${legacy}:`)) await browser.alarms.clear(alarm.name);
  }
}

type PendingStart = {
  clearEpoch?: number;
  armedAt: number;
  expiresAt: number;
  options: StartOptions;
};

type ScheduleMeta = {
  oneShotAt: string | null;
  lastNotice: string | null;
};

function computeNextDailyMs(hhmm: string, nowMs = Date.now()): number {
  const [hStr, mStr] = hhmm.split(':');
  const hour = Number(hStr);
  const minute = Number(mStr);
  const target = new Date(nowMs);
  target.setSeconds(0, 0);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= nowMs + 1000) {
    target.setDate(target.getDate() + 1);
  }
  return target.getTime();
}

async function readScheduleMeta(): Promise<ScheduleMeta> {
  const raw = (await browser.storage.local.get(SCHEDULE_META_KEY))[SCHEDULE_META_KEY] as Partial<ScheduleMeta> | undefined;
  return {
    oneShotAt: typeof raw?.oneShotAt === 'string' ? raw.oneShotAt : null,
    lastNotice: typeof raw?.lastNotice === 'string' ? raw.lastNotice : null,
  };
}

async function writeScheduleMeta(patch: Partial<ScheduleMeta>): Promise<ScheduleMeta> {
  const current = await readScheduleMeta();
  const next: ScheduleMeta = {
    oneShotAt: patch.oneShotAt !== undefined ? patch.oneShotAt : current.oneShotAt,
    lastNotice: patch.lastNotice !== undefined ? patch.lastNotice : current.lastNotice,
  };
  await browser.storage.local.set({ [SCHEDULE_META_KEY]: next });
  return next;
}

async function buildScheduleState(): Promise<ScheduleState> {
  const settings = await getSettings();
  const meta = await readScheduleMeta();
  let oneShotAt = meta.oneShotAt;
  if (oneShotAt && Date.parse(oneShotAt) <= Date.now()) {
    oneShotAt = null;
  }
  let nextDailyAt: string | null = null;
  if (settings.dailyScheduleEnabled && validScheduleTime(settings.dailyScheduleTime)) {
    nextDailyAt = new Date(computeNextDailyMs(settings.dailyScheduleTime)).toISOString();
  }
  return {
    oneShotAt,
    dailyEnabled: settings.dailyScheduleEnabled,
    dailyTime: settings.dailyScheduleTime,
    nextDailyAt,
    lastNotice: meta.lastNotice,
  };
}

async function syncDailyAlarm(): Promise<void> {
  if (!browser.alarms) return;
  const settings = await getSettings();
  if (settings.dailyScheduleEnabled && validScheduleTime(settings.dailyScheduleTime)) {
    await browser.alarms.create(ALARM_DAILY, {
      when: computeNextDailyMs(settings.dailyScheduleTime),
      periodInMinutes: 1440,
    });
  } else {
    await browser.alarms.clear(ALARM_DAILY);
  }
}

async function armRefreshStart(tabId: number, options: StartOptions, generation = exportGeneration): Promise<{ ok: boolean; error?: string }> {
  try {
    await checkExportAllowed(generation);
    const epoch = (await loadClearState()).epoch;
    assertExportCurrent(generation);
    const now = Date.now();
    await inSessionOrder(tabId, async () => {
      assertExportCurrent(generation);
      await browser.storage.session.remove([sessionKey(tabId), failedKey(tabId), ownerKey(tabId)]);
      await browser.storage.session.set({
        [pendingStartKey(tabId)]: {
          clearEpoch: epoch,
          armedAt: now,
          expiresAt: now + 90_000,
          options,
        } satisfies PendingStart,
      });
    });
    assertExportCurrent(generation);
    await browser.tabs.reload(tabId);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'REFRESH_START_FAILED' };
  }
}

async function triggerScheduledCapture(label: string): Promise<void> {
  const generation = exportGeneration;
  try {
    await checkExportAllowed(generation);
    const epoch = (await loadClearState()).epoch;
    assertExportCurrent(generation);
    const allowed = await browser.permissions.contains({ origins: ['https://x.com/*'] });
    if (!allowed) {
      await writeScheduleMeta({ lastNotice: `${label} skipped: x.com access is off.` });
      return;
    }
    const settings = await getSettings();
    const options: StartOptions = {
      autoScroll: settings.autoScrollOnStart,
      scrollRate: settings.scrollRate,
      backgroundCapture: settings.backgroundCapture,
      continuousMode: settings.continuousMode,
      batchSize: settings.batchSize,
      durationMinutes: settings.durationMinutes,
      autoExportOnDuration: settings.autoExportOnDuration,
    };
    const tabs = await browser.tabs.query({ url: 'https://x.com/*' });
    const targetTab = tabs.find((t) => t.active && t.id != null) || tabs.find((t) => t.id != null);
    if (!targetTab || targetTab.id == null) {
      if (settings.openTabOnSchedule) {
        assertExportCurrent(generation);
        const created = await browser.tabs.create({ url: 'https://x.com/home', active: !settings.backgroundCapture });
        if (created.id != null) {
          const tabId = created.id;
          await inSessionOrder(tabId, async () => {
            assertExportCurrent(generation);
            await browser.storage.session.set({
              [pendingStartKey(tabId)]: {
                clearEpoch: epoch,
                armedAt: Date.now(),
                expiresAt: Date.now() + 90_000,
                options,
              } satisfies PendingStart,
            });
          });
          await writeScheduleMeta({ lastNotice: `${label} opened x.com and armed capture.` });
          return;
        }
      }
      await writeScheduleMeta({ lastNotice: `${label} skipped: no x.com tab was open.` });
      return;
    }
    // Never overwrite an already active session.
    try {
      const statusReply = await collector(targetTab.id, { type: 'XFI_STATUS' });
      if (statusReply?.ok && ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(statusReply.status.state)) {
        await writeScheduleMeta({ lastNotice: `${label} skipped: a capture is already running.` });
        return;
      }
    } catch { /* Tab may need reload below. */ }

    if (settings.refreshBeforeStart) {
      const res = await armRefreshStart(targetTab.id, options, generation);
      await writeScheduleMeta({ lastNotice: res.ok ? `${label} refreshed x.com and armed capture.` : `${label} failed to refresh x.com.` });
      return;
    }
    try {
      assertExportCurrent(generation);
      const started = await collector(targetTab.id, { type: 'XFI_START', ...options, clearEpoch: epoch });
      await writeScheduleMeta({ lastNotice: started?.ok ? `${label} started capturing.` : `${label} stopped: ${started?.error || 'could not start'}.` });
    } catch {
      const res = await armRefreshStart(targetTab.id, options, generation);
      await writeScheduleMeta({ lastNotice: res.ok ? `${label} reloaded x.com to connect and start.` : `${label} could not reach x.com tab.` });
    }
  } catch {
    await writeScheduleMeta({ lastNotice: `${label} could not run.` });
  }
}

const ownedUrls = new Map<number, string>();
const downloadWaiters = new Map<number, (state: string) => void>();
let offscreenCreating: Promise<void> | null = null;
let exportBusy = false;
let exportGeneration = 0;
let clearPending = false;
let clearInFlight: Promise<{ ok: boolean; error?: string }> | null = null;
let cachedClearState: CaptureClearState | null = null;
let readingClearState: Promise<CaptureClearState> | null = null;

function loadClearState(): Promise<CaptureClearState> {
  if (cachedClearState) return Promise.resolve(cachedClearState);
  if (!readingClearState) {
    readingClearState = browser.storage.local.get(CAPTURE_CLEAR_KEY)
      .then((raw) => parseCaptureClearState(raw[CAPTURE_CLEAR_KEY]))
      .then((state) => { cachedClearState = state; return state; })
      .finally(() => { readingClearState = null; });
  }
  return readingClearState;
}

async function saveClearState(state: CaptureClearState): Promise<void> {
  await browser.storage.local.set({ [CAPTURE_CLEAR_KEY]: state });
  const saved = parseCaptureClearState((await browser.storage.local.get(CAPTURE_CLEAR_KEY))[CAPTURE_CLEAR_KEY]);
  if (saved.epoch !== state.epoch || saved.phase !== state.phase ||
      JSON.stringify(saved.pendingTabs) !== JSON.stringify(state.pendingTabs)) {
    throw new Error('CLEAR_MARKER_NOT_VERIFIED');
  }
  cachedClearState = saved;
}

async function acceptedCaptureEpoch(requested: unknown): Promise<boolean> {
  const state = await loadClearState();
  return !clearPending && state.phase === 'ready' &&
    (requested === undefined ? state.epoch === 0 : requested === state.epoch);
}

function assertExportCurrent(generation: number): void {
  if (clearPending || generation !== exportGeneration) throw new Error('CAPTURE_CLEAR_PENDING');
}

async function checkExportAllowed(generation: number): Promise<number> {
  assertExportCurrent(generation);
  const state = await loadClearState();
  if (state.phase !== 'ready') throw new Error('CAPTURE_CLEAR_PENDING');
  assertExportCurrent(generation);
  return state.epoch;
}

function sessionOwner(value: unknown): SessionOwner | null {
  const owner = value as Partial<SessionOwner> | null;
  return owner && typeof owner.clientId === 'string' && Number.isFinite(owner.documentStartedAt) && (owner.documentStartedAt || 0) > 0
    ? owner as SessionOwner
    : null;
}

const sessionQueues = new Map<number, Promise<unknown>>();
let clearBarrier: Promise<void> = Promise.resolve();
function inSessionOrder<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
  const previous = sessionQueues.get(tabId);
  const result = Promise.all([previous, clearBarrier]).then(operation);
  const tail = result.then(() => undefined, () => undefined);
  sessionQueues.set(tabId, tail);
  void tail.then(() => { if (sessionQueues.get(tabId) === tail) sessionQueues.delete(tabId); });
  return result;
}

function isSnapshot(value: unknown): value is CollectorSessionSnapshot {
  const snapshot = value as CollectorSessionSnapshot | null;
  return !!snapshot && typeof snapshot === 'object' && !('cleared' in snapshot) &&
    Number.isSafeInteger(snapshot.revision) && snapshot.revision > 0 &&
    typeof snapshot.sessionId === 'string' && snapshot.sessionId.length > 0 &&
    Array.isArray(snapshot.observations) && Array.isArray(snapshot.events);
}

type ChromeOffscreen = {
  runtime: { getContexts: (query: { contextTypes: string[]; documentUrls: string[] }) => Promise<unknown[]> };
  offscreen: { createDocument: (options: { url: string; reasons: string[]; justification: string }) => Promise<void> };
};

async function ensureOffscreen(): Promise<void> {
  if (!offscreenCreating) {
    offscreenCreating = (async () => {
      const chromeApi = (globalThis as typeof globalThis & { chrome: ChromeOffscreen }).chrome;
      const documentUrl = browser.runtime.getURL('/offscreen.html');
      const contexts = await chromeApi.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [documentUrl] });
      if (contexts.length === 0) {
        await chromeApi.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Hold the private local JSON blob until the browser finishes saving it.',
        });
      }
    })().finally(() => { offscreenCreating = null; });
  }
  await offscreenCreating;
}

async function offscreen(message: Record<string, unknown>): Promise<OffscreenReply> {
  return await browser.runtime.sendMessage({ ...message, target: 'offscreen' }) as OffscreenReply;
}

async function collector(tabId: number, command: CollectorCommand): Promise<CollectorResponse> {
  return await browser.tabs.sendMessage(tabId, command) as CollectorResponse;
}

function releaseOwnedUrl(id: number, recoveredUrl?: string): void {
  const url = ownedUrls.get(id) ?? recoveredUrl;
  if (!url) return;
  ownedUrls.delete(id);
  if (typeof window === 'undefined') void offscreen({ type: 'XFI_BLOB_RELEASE_URL', url }).catch(() => undefined);
  else URL.revokeObjectURL(url);
}

async function waitForDownload(id: number, url: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let notifiedState: string | null = null;
  const listener = new Promise<string>((resolve) => {
    downloadWaiters.set(id, (state) => {
      notifiedState = state;
      resolve(state);
    });
  });
  try {
    while (Date.now() < deadline) {
      if (notifiedState === 'interrupted') throw new Error('DOWNLOAD_INTERRUPTED');
      const [item] = await browser.downloads.search({ id });
      if (item && (item.id !== id || item.url !== url)) throw new Error('DOWNLOAD_NOT_VERIFIED');
      if (item?.state === 'complete' && item.filename) return item.filename;
      if (item?.state === 'interrupted') throw new Error('DOWNLOAD_INTERRUPTED');
      const delay = new Promise((resolve) => setTimeout(resolve, 250));
      // A completion event can arrive before search exposes the filename.
      // Poll at the normal interval once that one-shot event has fired.
      await (notifiedState ? delay : Promise.race([listener, delay]));
    }
    throw new Error('DOWNLOAD_NOT_VERIFIED');
  } finally {
    downloadWaiters.delete(id);
  }
}

async function getVerifiedExportsMap(): Promise<Record<string, VerifiedExportRecord>> {
  const raw = (await browser.storage.local.get(VERIFIED_EXPORTS_KEY))[VERIFIED_EXPORTS_KEY];
  return raw && typeof raw === 'object' ? raw as Record<string, VerifiedExportRecord> : {};
}

async function recordVerifiedExport(generation: number, signatureKey: string, record: VerifiedExportRecord): Promise<void> {
  assertExportCurrent(generation);
  // Use a reserved queue key so Clear drains an already dispatched metadata write.
  await inSessionOrder(-1, async () => {
    assertExportCurrent(generation);
    const map = await getVerifiedExportsMap();
    assertExportCurrent(generation);
    map[signatureKey] = record;
    // Keep latest 50 signatures so metadata stays tiny.
    const entries = Object.entries(map).sort((a, b) => (b[1].completedAt || '').localeCompare(a[1].completedAt || '')).slice(0, 50);
    await browser.storage.local.set({
      [LAST_EXPORT_KEY]: record,
      [VERIFIED_EXPORTS_KEY]: Object.fromEntries(entries),
    });
  });
  assertExportCurrent(generation);
}

function exportSignature(sessionId: string, observationCount: number, state: string): string {
  return `${sessionId}:${observationCount}:${state}`;
}

function exportRetryKey(epoch: number, sessionId: string, revision: number | undefined, continuousPart = false): string | undefined {
  return revision === undefined ? undefined : JSON.stringify([epoch, sessionId, revision, continuousPart]);
}

function verifiedForRevision(record: VerifiedExportRecord | undefined, revision: number | undefined): boolean {
  return !!record && (record.snapshotRevision === undefined || revision === undefined || record.snapshotRevision === revision);
}

type SavedDownload = { id: number; sequence: number; filename: string; verifiedAt: string };

async function verifyOwnedDownload(started: OwnedDownload): Promise<SavedDownload> {
  ownedUrls.set(started.id, started.url);
  try {
    const completedPath = await waitForDownload(started.id, started.url);
    releaseOwnedUrl(started.id);
    await reconcileOwnedExports().catch(() => undefined);
    return {
      id: started.id,
      sequence: started.sequence,
      filename: exportBasename(completedPath),
      verifiedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (error instanceof Error && error.message === 'DOWNLOAD_INTERRUPTED') releaseOwnedUrl(started.id);
    throw error;
  }
}

async function findPreviousDownload(generation: number, key?: string, verifiedId?: number): Promise<OwnedDownload | null> {
  const previous = key ? await findUnverifiedOwnedExport(key, verifiedId) : null;
  assertExportCurrent(generation);
  return previous;
}

async function saveChunksToDownload(
  generation: number,
  chunkCount: number,
  totalBytes: number,
  readChunk: (index: number) => Promise<string>,
  continuousPart: boolean,
  sourceSlug = 'capture',
  retryKey?: string,
): Promise<SavedDownload> {
  assertExportCurrent(generation);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 1 || totalBytes + 1 > LIMITS.maxPacketBytes || chunkCount < 1 || chunkCount > 128) {
    throw new Error('EXPORT_SIZE_MISMATCH');
  }
  const useOffscreen = typeof window === 'undefined';
  const runId = crypto.randomUUID();
  let url: string | null = null;
  let downloadStarted = false;
  try {
    if (useOffscreen) {
      await ensureOffscreen();
      assertExportCurrent(generation);
      const started = await offscreen({ type: 'XFI_BLOB_BEGIN', runId });
      if (!started.ok) throw new Error(started.error || 'BLOB_PREPARE_FAILED');
    }
    const parts: string[] = [];
    let receivedBytes = 0;
    for (let index = 0; index < chunkCount; index += 1) {
      assertExportCurrent(generation);
      const chunk = await readChunk(index);
      assertExportCurrent(generation);
      receivedBytes += new TextEncoder().encode(chunk).length;
      if (receivedBytes > totalBytes) throw new Error('EXPORT_SIZE_MISMATCH');
      if (useOffscreen) {
        const appended = await offscreen({ type: 'XFI_BLOB_APPEND', runId, index, chunk });
        if (!appended.ok) throw new Error(appended.error || 'BLOB_APPEND_FAILED');
      } else {
        parts.push(chunk);
      }
    }
    assertExportCurrent(generation);
    if (receivedBytes !== totalBytes) throw new Error('EXPORT_SIZE_MISMATCH');
    if (useOffscreen) {
      const sealed = await offscreen({ type: 'XFI_BLOB_SEAL', runId });
      if (!sealed.ok || !sealed.url) throw new Error(sealed.error || 'BLOB_SEAL_FAILED');
      url = sealed.url;
    } else {
      url = URL.createObjectURL(new Blob([...parts, '\n'], { type: 'application/json' }));
    }
    const started = await startOwnedExport(url, continuousPart, sourceSlug, () => assertExportCurrent(generation), retryKey);
    downloadStarted = true;
    return await verifyOwnedDownload(started);
  } finally {
    if (!downloadStarted) {
      if (useOffscreen) void offscreen({ type: 'XFI_BLOB_RELEASE', runId }).catch(() => undefined);
      else if (url) URL.revokeObjectURL(url);
    }
  }
}

async function saveFromTab(
  generation: number,
  tabId: number,
  continuousPart = false,
  expectedSessionId?: string,
  forceCopy = false,
): Promise<SaveExportReply> {
  let exportId: string | null = null;
  try {
    const epoch = await checkExportAllowed(generation);
    const key = sessionKey(tabId);
    const items = await browser.storage.session.get([key, ownerKey(tabId)]);
    assertExportCurrent(generation);
    const snapshot = items[key];
    if (!sessionOwner(items[ownerKey(tabId)]) || !isSnapshot(snapshot) || !snapshot.sessionId) {
      return { ok: false, error: 'NOTHING_TO_EXPORT', retryable: false };
    }
    const response = await collector(tabId, { type: 'XFI_EXPORT' });
    exportId = response.export?.id ?? null;
    assertExportCurrent(generation);
    if (!response.ok || !response.export) {
      return { ok: false, error: response.error || 'EXPORT_FAILED', retryable: response.error !== 'NOTHING_TO_EXPORT' };
    }
    const { id, sessionId, revision, chunkCount, totalBytes } = response.export;
    if (expectedSessionId && expectedSessionId !== sessionId) throw new Error('STALE_ROLLOVER');
    if (sessionId !== snapshot.sessionId) throw new Error('STALE_EXPORT_SESSION');
    const observationCount = response.status?.observationCount || 0;
    const state = response.status?.state || 'STOPPED';
    const partNumber = response.status?.partNumber || 1;
    const sourceSlug = response.status?.sourceSlug || 'capture';
    const sigKey = exportSignature(sessionId, observationCount, state);

    const retryKey = exportRetryKey(epoch, sessionId, revision, continuousPart);
    const existing = (await getVerifiedExportsMap())[sigKey];
    const previous = await findPreviousDownload(generation, retryKey, existing?.downloadId);
    if (!previous && existing && verifiedForRevision(existing, revision) && !continuousPart && !forceCopy
      && ['STOPPED', 'LIMIT_REACHED', 'ERROR'].includes(state)) {
      return replyForVerifiedExport(existing);
    }

    const saved = previous ? await verifyOwnedDownload(previous) : await saveChunksToDownload(
      generation,
      chunkCount,
      totalBytes,
      async (index) => {
        const part = await collector(tabId, { type: 'XFI_EXPORT_CHUNK', exportId: id, index });
        if (!part.ok || typeof part.chunk !== 'string') throw new Error(part.error || 'EXPORT_CHUNK_FAILED');
        return part.chunk;
      },
      continuousPart,
      sourceSlug,
      retryKey,
    );

    assertExportCurrent(generation);
    if (continuousPart) {
      const continued = await collector(tabId, { type: 'XFI_ROLLOVER_COMPLETE', sessionId });
      if (!continued.ok) throw new Error(continued.error || 'ROLLOVER_NOT_CONFIRMED');
    }

    await recordVerifiedExport(generation, sigKey, {
      sessionId,
      filename: saved.filename,
      sourceSlug,
      sequence: saved.sequence,
      observationCount,
      partNumber,
      completedAt: saved.verifiedAt,
      downloadId: saved.id,
      snapshotRevision: revision,
    });

    return {
      ok: true,
      ...(previous ? { alreadyExported: true } : {}),
      sessionId,
      filename: saved.filename,
      sequence: saved.sequence,
      observationCount,
      snapshotRevision: revision,
      verifiedAt: saved.verifiedAt,
    };
  } catch (error) {
    const code = error instanceof Error ? error.message : 'EXPORT_FAILED';
    return { ok: false, error: code, retryable: code !== 'NOTHING_TO_EXPORT' && code !== 'STALE_ROLLOVER' };
  } finally {
    if (exportId) {
      try { await collector(tabId, { type: 'XFI_EXPORT_RELEASE', exportId }); } catch { /* Tab may have closed. */ }
    }
  }
}

function replyForVerifiedExport(existing: VerifiedExportRecord): SaveExportReply {
  return {
    ok: true,
    alreadyExported: true,
    sessionId: existing.sessionId,
    filename: existing.filename,
    sequence: existing.sequence,
    observationCount: existing.observationCount,
    snapshotRevision: existing.snapshotRevision,
    verifiedAt: existing.completedAt,
  };
}

async function saveFromRecovery(generation: number, forceCopy = false): Promise<SaveExportReply> {
  try {
    const epoch = await checkExportAllowed(generation);
    const raw = (await browser.storage.local.get(RECOVERY_KEY))[RECOVERY_KEY] as StoredRecovery | undefined;
    assertExportCurrent(generation);
    const snapshot = raw?.snapshot;
    if (!isSnapshot(snapshot) || snapshot.observations.length === 0 || !snapshot.sessionId) {
      return { ok: false, error: 'NO_SAVED_SESSION', retryable: false };
    }
    const observationCount = snapshot.observations.length;
    const sigKey = exportSignature(snapshot.sessionId, observationCount, snapshot.state);
    const retryKey = exportRetryKey(epoch, snapshot.sessionId, snapshot.revision);
    const existing = (await getVerifiedExportsMap())[sigKey];
    const previous = await findPreviousDownload(generation, retryKey, existing?.downloadId);
    if (!previous && existing && verifiedForRevision(existing, snapshot.revision) && !forceCopy
      && ['STOPPED', 'LIMIT_REACHED', 'ERROR'].includes(snapshot.state)) {
      return replyForVerifiedExport(existing);
    }
    const saved = previous ? await verifyOwnedDownload(previous) : await saveRecoveredSnapshot(generation, snapshot, retryKey);
    await recordVerifiedExport(generation, sigKey, {
      sessionId: snapshot.sessionId,
      filename: saved.filename,
      sourceSlug: snapshot.sourceSlug || 'capture',
      sequence: saved.sequence,
      observationCount,
      partNumber: snapshot.partNumber || 1,
      completedAt: saved.verifiedAt,
      downloadId: saved.id,
      snapshotRevision: snapshot.revision,
    });
    return {
      ok: true,
      ...(previous ? { alreadyExported: true } : {}),
      sessionId: snapshot.sessionId,
      filename: saved.filename,
      sequence: saved.sequence,
      observationCount,
      snapshotRevision: snapshot.revision,
      verifiedAt: saved.verifiedAt,
    };
  } catch (error) {
    const code = error instanceof Error ? error.message : 'EXPORT_FAILED';
    return { ok: false, error: code, retryable: code !== 'NO_SAVED_SESSION' };
  }
}

async function saveRecoveredSnapshot(generation: number, snapshot: CollectorSessionSnapshot, retryKey?: string): Promise<SavedDownload> {
  const { json, totalBytes } = await buildV2Envelope(snapshot);
  const chunks: Array<[number, number]> = [];
  for (let start = 0; start < json.length;) {
    let end = Math.min(start + 262_144, json.length);
    if (end < json.length && /[\uD800-\uDBFF]/.test(json.charAt(end - 1))) end -= 1;
    chunks.push([start, end]);
    start = end;
  }
  return saveChunksToDownload(
    generation,
    chunks.length,
    totalBytes,
    async (index) => {
      const [start, end] = chunks[index]!;
      return json.slice(start, end);
    },
    false,
    snapshot.sourceSlug || 'capture',
    retryKey,
  );
}

async function getOverview(): Promise<BackgroundOverview> {
  const generation = exportGeneration;
  const localData = await browser.storage.local.get([RECOVERY_KEY, LAST_EXPORT_KEY, VERIFIED_EXPORTS_KEY, STORAGE_META_KEY, CAPTURE_CLEAR_KEY]);
  const lastExport = (localData[LAST_EXPORT_KEY] as VerifiedExportRecord | undefined) || null;
  const exportCount = await getExportCount().catch(() => 0);
  const schedule = await buildScheduleState();
  const rawRecovery = localData[RECOVERY_KEY] as StoredRecovery | undefined;
  const snapshot = rawRecovery?.snapshot;
  const verifiedMap = (localData[VERIFIED_EXPORTS_KEY] as Record<string, VerifiedExportRecord> | undefined) || {};
  let recovery: RecoverySummary | null = null;
  if (isSnapshot(snapshot) && snapshot.sessionId) {
    const obsCount = snapshot.observations.length;
    const sigKey = exportSignature(snapshot.sessionId, obsCount, snapshot.state);
    recovery = {
      sessionId: snapshot.sessionId,
      sourceSlug: snapshot.sourceSlug || 'capture',
      state: snapshot.state,
      observationCount: obsCount,
      totalObservationCount: (snapshot.completedCount || 0) + obsCount,
      repeatSightingCount: (snapshot.completedRepeatSightingCount || 0) + (snapshot.repeatSightingCount || 0),
      organicCount: (snapshot.completedPromotionCounts?.organic || 0) + (snapshot.promotionCounts?.organic || 0),
      promotedCount: (snapshot.completedPromotionCounts?.promoted || 0) + (snapshot.promotionCounts?.promoted || 0),
      ambiguousCount: (snapshot.completedAmbiguousCount || 0) + (snapshot.ambiguousCount || 0) + (snapshot.promotionCounts?.ambiguous || 0),
      reviewFlagCount: countReviewFlagged(snapshot.observations),
      partNumber: snapshot.partNumber || 1,
      startedAt: snapshot.startedAt ? new Date(snapshot.startedAt).toISOString() : null,
      lastSavedAt: snapshot.lastSavedAt || null,
      hardStopCode: snapshot.stopCode || null,
      tabId: rawRecovery?.tabId ?? null,
      localBackupFailed: rawRecovery?.localBackupFailed === true,
      exportVerified: verifiedForRevision(verifiedMap[sigKey], snapshot.revision) ? verifiedMap[sigKey]! : null,
    };
  }
  const meta = localData[STORAGE_META_KEY] as StorageMeta | undefined;
  let marker: CaptureClearState | null = null;
  try { marker = parseCaptureClearState(localData[CAPTURE_CLEAR_KEY]); } catch { /* Fail closed. */ }
  const hideCapture = clearPending || generation !== exportGeneration || marker?.phase !== 'ready';
  return {
    clearEpoch: hideCapture ? null : marker!.epoch,
    lastExport: hideCapture ? null : lastExport,
    exportCount,
    recovery: hideCapture ? null : recovery,
    schedule,
    storageMeta: {
      version: meta?.version || STORAGE_SCHEMA_VERSION,
      installedAt: meta?.installedAt || null,
      updatedAt: meta?.updatedAt || null,
      previousVersion: meta?.previousVersion || null,
    },
  };
}

async function invalidateTab(tabId: number, epoch: number): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const reply = await Promise.race([
      browser.tabs.sendMessage(tabId, { type: 'XFI_INVALIDATE_CAPTURE', clearEpoch: epoch }, { frameId: 0 }),
      new Promise<null>((resolve) => { timeout = setTimeout(() => resolve(null), 1500); }),
    ]) as { ok?: boolean; clearEpoch?: number } | null;
    return reply?.ok === true && reply.clearEpoch === epoch;
  } catch { return false; }
  finally { if (timeout !== undefined) clearTimeout(timeout); }
}

function possibleCaptureTabIds(keys: string[]): number[] {
  return keys.flatMap((key) => {
    const match = /^(?:xfi_tab_session_v1_(?:failed_|owner_)?|xfi_pending_start_)(\d+)$/.exec(key);
    const tab = match ? Number(match[1]) : -1;
    return Number.isSafeInteger(tab) && tab >= 0 ? [tab] : [];
  });
}

function clearLocalData(): Promise<{ ok: boolean; error?: string }> {
  if (clearInFlight) return clearInFlight;
  exportGeneration += 1;
  clearPending = true;
  const drain = Promise.all([clearBarrier, ...sessionQueues.values()]);
  const localKeys = [RECOVERY_KEY, LAST_EXPORT_KEY, VERIFIED_EXPORTS_KEY];
  const isCaptureKey = (key: string) => key.startsWith(SESSION_PREFIX) || key.startsWith(PENDING_START_PREFIX);
  const clearing = (async () => {
    try {
      const previous = await loadClearState();
      const epoch = previous.phase === 'clearing' && previous.epoch > 0 ? previous.epoch : previous.epoch + 1;
      if (!Number.isSafeInteger(epoch)) throw new Error('INVALID_CAPTURE_CLEAR_EPOCH');
      await saveClearState({ epoch, phase: 'clearing', pendingTabs: previous.pendingTabs });
      await drain;
      const sessionAll = await browser.storage.session.get(null as unknown as string[]);
      const sessionKeys = Object.keys(sessionAll || {}).filter(isCaptureKey);
      // Persist possible holders before purging: Retry can resume after background recreation.
      const visible = await browser.tabs.query({ url: 'https://x.com/*' });
      const possible = Array.from(new Set([
        ...previous.pendingTabs, ...possibleCaptureTabIds(sessionKeys),
        ...visible.flatMap((tab) => tab.id == null ? [] : [tab.id]),
      ])).sort((a, b) => a - b);
      await saveClearState({ epoch, phase: 'clearing', pendingTabs: possible });
      const replies = await Promise.all(possible.map((tab) => invalidateTab(tab, epoch)));
      let unresolved = possible.filter((_tab, i) => !replies[i]);
      if (unresolved.length) {
        try {
          const alive = new Set((await browser.tabs.query({})).map((tab) => tab.id));
          unresolved = unresolved.filter((tab) => alive.has(tab));
        } catch { /* Without affirmative evidence of closure keep the tab unresolved. */ }
      }
      await browser.storage.local.remove(localKeys);
      await clearOwnedExportRetryKeys();
      for (const id of possible) await clearDurationAlarms(id);
      if (sessionKeys.length > 0) await browser.storage.session.remove(sessionKeys);
      const localLeft = await browser.storage.local.get(localKeys);
      const sessionLeft = await browser.storage.session.get(null as unknown as string[]);
      if (localKeys.some((key) => localLeft[key] !== undefined) || Object.keys(sessionLeft || {}).some(isCaptureKey)) {
        throw new Error('CLEAR_NOT_VERIFIED');
      }
      await saveClearState({ epoch, phase: unresolved.length ? 'clearing' : 'ready', pendingTabs: unresolved });
      if (unresolved.length) return { ok: false, error: 'COLLECTOR_CLEAR_ACK_PENDING' };
      clearPending = false;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'CLEAR_FAILED' };
    }
  })();
  clearInFlight = clearing;
  clearBarrier = clearing.then(() => undefined);
  void clearing.then(() => { if (clearInFlight === clearing) clearInFlight = null; });
  return clearing;
}

export default defineBackground(() => {
  // Preserve existing captures, settings, and export history across upgrades.
  browser.runtime.onInstalled?.addListener((details) => {
    void (async () => {
      try {
        const existing = (await browser.storage.local.get(STORAGE_META_KEY))[STORAGE_META_KEY] as StorageMeta | undefined;
        const now = new Date().toISOString();
        const next: StorageMeta = {
          version: STORAGE_SCHEMA_VERSION,
          installedAt: existing?.installedAt || now,
          updatedAt: details.reason === 'update' ? now : existing?.updatedAt || null,
          previousVersion: details.reason === 'update' ? details.previousVersion || null : existing?.previousVersion || null,
        };
        await browser.storage.local.set({ [STORAGE_META_KEY]: next });
        await syncDailyAlarm();
      } catch { /* Never block install/update on metadata bookkeeping. */ }
    })();
  });

  browser.alarms?.onAlarm?.addListener((alarm) => {
    if (alarm.name === ALARM_ONESHOT) {
      void writeScheduleMeta({ oneShotAt: null }).then(() => triggerScheduledCapture('Countdown start'));
    } else if (alarm.name === ALARM_DAILY) {
      void triggerScheduledCapture('Scheduled start');
    } else if (alarm.name.startsWith(ALARM_DURATION_PREFIX)) {
      const [tab, epochText, ...sessionParts] = alarm.name.slice(ALARM_DURATION_PREFIX.length).split(':');
      const tabId = Number(tab);
      const epoch = epochText === undefined ? 0 : Number(epochText);
      const sessionId = sessionParts.join(':');
      if (Number.isSafeInteger(tabId) && tabId >= 0 && Number.isSafeInteger(epoch) && epoch >= 0) {
        const generation = exportGeneration;
        void (async () => {
          if (!(await acceptedCaptureEpoch(epoch))) return;
          const snapshot = (await browser.storage.session.get(sessionKey(tabId)))[sessionKey(tabId)];
          assertExportCurrent(generation);
          if (isSnapshot(snapshot) && (!sessionId || snapshot.sessionId === sessionId) && snapshot.sessionId) {
            await collector(tabId, { type: 'XFI_DURATION_EXPIRED', clearEpoch: epoch, sessionId: snapshot.sessionId });
          }
        })().catch(() => undefined);
      }
    }
  });

  registerMessageHandler((message: unknown, sender) => {
    if (message && typeof message === 'object' && sender.id === browser.runtime.id && sender.tab?.id != null) {
      const type = (message as { type?: string }).type;
      const tabId = sender.tab.id;
      const key = sessionKey(tabId);
      const clientId = (message as { clientId?: string }).clientId;
      const clearEpoch = (message as { clearEpoch?: number }).clearEpoch;

      if (type === 'XFI_CONSUME_PENDING_START') {
        const documentStartedAt = (message as { documentStartedAt?: number }).documentStartedAt;
        return inSessionOrder(tabId, async () => {
          if (!(await acceptedCaptureEpoch(clearEpoch))) return { start: false };
          const pKey = pendingStartKey(tabId);
          const pending = (await browser.storage.session.get(pKey))[pKey] as PendingStart | undefined;
          if (!pending || (pending.clearEpoch ?? 0) !== (clearEpoch ?? 0)) return { start: false };
          await browser.storage.session.remove(pKey);
          if (Date.now() > pending.expiresAt) return { start: false };
          if (typeof documentStartedAt === 'number' && documentStartedAt + 5000 < pending.armedAt) {
            return { start: false };
          }
          return { start: true, options: pending.options };
        });
      }

      if (type === 'XFI_AUTO_SAVE_EXPORT') {
        const expectedSessionId = (message as { sessionId?: string }).sessionId;
        if (sender.url?.startsWith('https://x.com/') !== true || !expectedSessionId || typeof clientId !== 'string') {
          return Promise.resolve({ ok: false, error: 'INVALID_AUTO_EXPORT' });
        }
        if (exportBusy) return Promise.resolve({ ok: false, error: 'EXPORT_BUSY' });
        const generation = exportGeneration;
        exportBusy = true;
        return inSessionOrder(tabId, async () => {
          if (!(await acceptedCaptureEpoch(clearEpoch))) return null;
          const items = await browser.storage.session.get([key, ownerKey(tabId)]);
          const snapshot = isSnapshot(items[key]) ? items[key] as CollectorSessionSnapshot : null;
          if (sessionOwner(items[ownerKey(tabId)])?.clientId !== clientId || snapshot?.sessionId !== expectedSessionId) {
            return null;
          }
          if (snapshot.state === 'ROLLING_OVER') return 'rollover' as const;
          if (snapshot.state === 'LIMIT_REACHED' && snapshot.stopCode === 'DURATION_LIMIT') return 'duration' as const;
          return null;
        }).then((kind) => {
          if (kind === 'rollover') return saveFromTab(generation, tabId, true, expectedSessionId);
          if (kind === 'duration') return saveFromTab(generation, tabId, false, expectedSessionId);
          return { ok: false, error: 'STALE_ROLLOVER' };
        }).finally(() => { exportBusy = false; });
      }

      if (typeof type === 'string' && type.startsWith('XFI_SESSION_') && (typeof clientId !== 'string' || !clientId || clientId.length > 128)) {
        return Promise.resolve({ ok: false, blocked: true, error: 'INVALID_SESSION_OWNER' });
      }

      if (type === 'XFI_SESSION_READ') {
        const acceptedClientId = clientId as string;
        const claimEmpty = (message as { claimEmpty?: boolean }).claimEmpty === true;
        const documentStartedAt = (message as { documentStartedAt?: number }).documentStartedAt;
        if (!Number.isFinite(documentStartedAt) || (documentStartedAt || 0) <= 0) {
          return Promise.resolve({ snapshot: null, blocked: true, error: 'INVALID_DOCUMENT_START' });
        }
        const startedAt = documentStartedAt as number;
        return inSessionOrder(tabId, async () => {
          try {
            if (!(await acceptedCaptureEpoch(clearEpoch))) return { snapshot: null, blocked: true, error: 'CAPTURE_EPOCH_CHANGED' };
            const items = await browser.storage.session.get([key, failedKey(tabId), ownerKey(tabId)]);
            const snapshot = isSnapshot(items[key]) ? items[key] as CollectorSessionSnapshot : null;
            const failed = items[failedKey(tabId)] as SessionFailure | undefined;
            const existingOwner = sessionOwner(items[ownerKey(tabId)]);
            if (claimEmpty && (items[key] || failed || (existingOwner && existingOwner.clientId !== acceptedClientId))) {
              return { snapshot: null, blocked: true, error: 'CAPTURE_CLAIM_NOT_EMPTY' };
            }
            if (items[ownerKey(tabId)] && !existingOwner) return { snapshot, blocked: true, error: 'INVALID_SESSION_OWNER' };
            if (existingOwner && existingOwner.clientId === acceptedClientId && existingOwner.documentStartedAt !== startedAt) {
              return { snapshot, blocked: true, error: 'INVALID_SESSION_OWNER' };
            }
            if (existingOwner && existingOwner.clientId !== acceptedClientId && startedAt <= existingOwner.documentStartedAt) {
              return { snapshot, blocked: true, error: 'STALE_SESSION_OWNER' };
            }
            if (!existingOwner || existingOwner.clientId !== acceptedClientId) {
              try {
                await browser.storage.session.set({
                  [ownerKey(tabId)]: { clientId: acceptedClientId, documentStartedAt: startedAt } satisfies SessionOwner,
                });
              } catch { return { snapshot, blocked: true }; }
            }
            if (snapshot) {
              // The session write can succeed even if the durable mirror failed,
              // was interrupted, or has since been replaced by another tab.
              let localBackupFailed = snapshot.observations.length > 0;
              if (localBackupFailed) {
                try {
                  const recovery = (await browser.storage.local.get(RECOVERY_KEY))[RECOVERY_KEY] as StoredRecovery | undefined;
                  const saved = recovery?.snapshot;
                  localBackupFailed = !isSnapshot(saved) || saved.sessionId !== snapshot.sessionId ||
                    saved.revision !== snapshot.revision || recovery?.localBackupFailed === true;
                } catch { /* Keep the session exportable and warn if the backup could not be verified. */ }
              }
              return failed?.sessionId === snapshot.sessionId
                ? { snapshot, localBackupFailed, blocked: true, failure: failed }
                : { snapshot, localBackupFailed };
            }
            const tombstone = items[key] as SessionTombstone | undefined;
            if (tombstone?.cleared === true && Number.isSafeInteger(tombstone.revision) &&
                tombstone.revision > 0 && (!failed || tombstone.revision >= failed.revision)) {
              // Keep rejecting delayed writes, but let a reloaded page start above the discard revision.
              return { snapshot: null, clearedRevision: tombstone.revision };
            }
            return failed ? { snapshot: null, blocked: true, failure: failed } : { snapshot: null };
          } catch { return { snapshot: null, blocked: true }; }
        });
      }

      if (type === 'XFI_SESSION_WRITE') {
        const snapshot = (message as { snapshot?: CollectorSessionSnapshot }).snapshot;
        if (!isSnapshot(snapshot)) return Promise.resolve({ ok: false, error: 'INVALID_SESSION_WRITE' });
        let copy: CollectorSessionSnapshot;
        let encodedBytes: number;
        try {
          const json = JSON.stringify(snapshot);
          encodedBytes = new TextEncoder().encode(json).length;
          if (encodedBytes > LIMITS.maxRefreshRecoveryBytes) {
            return Promise.resolve({ ok: false, error: 'SESSION_STORAGE_LIMIT' });
          }
          copy = JSON.parse(json) as CollectorSessionSnapshot;
        } catch { return Promise.resolve({ ok: false, error: 'INVALID_SESSION_WRITE' }); }
        return inSessionOrder(tabId, async () => {
          try {
            if (!(await acceptedCaptureEpoch(clearEpoch))) return { ok: false, error: 'CAPTURE_EPOCH_CHANGED' };
            const items = await browser.storage.session.get([key, failedKey(tabId), ownerKey(tabId)]);
            if (sessionOwner(items[ownerKey(tabId)])?.clientId !== clientId) {
              return { ok: false, error: 'SESSION_OWNER_CHANGED' };
            }
            const prior = items[key] as CollectorSessionSnapshot | SessionTombstone | undefined;
            const failed = items[failedKey(tabId)] as SessionFailure | undefined;
            if (failed?.sessionId === copy.sessionId) return { ok: false, error: 'SESSION_BLOCKED' };
            if (prior && prior.revision >= copy.revision) return { ok: false, error: 'STALE_SESSION_WRITE' };
            const lastSavedAt = new Date().toISOString();
            copy.lastSavedAt = lastSavedAt;
            await browser.storage.session.set({ [key]: copy });
            // Keep a backup alarm in sync for custom duration timers in case
            // browser throttling slows the tab's in-page setTimeout.
            if (browser.alarms) {
              const alarmName = durationAlarmName(tabId, clearEpoch ?? 0, copy.sessionId ?? undefined);
              if (
                copy.state === 'CAPTURING' &&
                copy.startedAt &&
                typeof copy.durationLimitSeconds === 'number' &&
                copy.durationLimitSeconds < LIMITS.maxDurationSeconds
              ) {
                const when = copy.startedAt + copy.durationLimitSeconds * 1000;
                if (when > Date.now() + 500) {
                  try { await browser.alarms.create(alarmName, { when }); } catch { /* In-page timer remains active. */ }
                }
              } else if (copy.state !== 'CAPTURING' && copy.state !== 'PAUSED_HIDDEN') {
                try { await browser.alarms.clear(alarmName); } catch { /* Session is already committed. */ }
              }
            }
            // Mirror saved captures to storage.local so browser restarts and
            // tab switches still keep the latest verified capture recoverable.
            let localBackupFailed = false;
            if (copy.observations.length > 0) {
              if (encodedBytes <= LIMITS.maxLocalRecoveryBytes) {
                try {
                  await browser.storage.local.set({
                    [RECOVERY_KEY]: { snapshot: copy, tabId, localBackupFailed: false } satisfies StoredRecovery,
                  });
                } catch {
                  localBackupFailed = true;
                }
              } else {
                localBackupFailed = true;
              }
            }
            return { ok: true, lastSavedAt, localBackupFailed };
          } catch { return { ok: false, error: 'SESSION_STORAGE_WRITE_FAILED' }; }
        });
      }

      if (type === 'XFI_SESSION_FAIL_CLOSED') {
        const { revision, sessionId } = message as { revision?: number; sessionId?: string };
        if (!Number.isSafeInteger(revision) || !sessionId) return Promise.resolve({ ok: false });
        const acceptedRevision = revision as number;
        return inSessionOrder(tabId, async () => {
          try {
            if (!(await acceptedCaptureEpoch(clearEpoch))) return { ok: false, error: 'CAPTURE_EPOCH_CHANGED' };
            const items = await browser.storage.session.get([key, failedKey(tabId), ownerKey(tabId)]);
            if (sessionOwner(items[ownerKey(tabId)])?.clientId !== clientId) {
              return { ok: false, error: 'SESSION_OWNER_CHANGED' };
            }
            const prior = items[key] as CollectorSessionSnapshot | SessionTombstone | undefined;
            const failed = items[failedKey(tabId)] as SessionFailure | undefined;
            if (prior && ('cleared' in prior || prior.sessionId !== sessionId) && prior.revision >= acceptedRevision) {
              return { ok: true, stale: true };
            }
            if (failed?.sessionId === sessionId && failed.revision >= acceptedRevision) return { ok: true, stale: true };
            await browser.storage.session.set({ [failedKey(tabId)]: { revision: acceptedRevision, sessionId } });
            return { ok: true };
          } catch { return { ok: false, error: 'SESSION_STORAGE_WRITE_FAILED' }; }
        });
      }

      if (type === 'XFI_SESSION_CLEAR') {
        const { revision, sessionId } = message as { revision?: number; sessionId?: string };
        if (!Number.isSafeInteger(revision) || !sessionId) return Promise.resolve({ ok: false });
        const acceptedRevision = revision as number;
        return inSessionOrder(tabId, async () => {
          try {
            if (!(await acceptedCaptureEpoch(clearEpoch))) return { ok: false, error: 'CAPTURE_EPOCH_CHANGED' };
            const items = await browser.storage.session.get([key, ownerKey(tabId)]);
            if (sessionOwner(items[ownerKey(tabId)])?.clientId !== clientId) {
              return { ok: false, error: 'SESSION_OWNER_CHANGED' };
            }
            const prior = items[key] as CollectorSessionSnapshot | SessionTombstone | undefined;
            if (prior && !('cleared' in prior) && prior.sessionId !== sessionId) return { ok: true, stale: true };
            if (prior && prior.revision >= acceptedRevision) return { ok: true, stale: true };
            await browser.storage.session.set({ [key]: { revision: acceptedRevision, cleared: true } satisfies SessionTombstone });
            // Clear the recovery mirror if it belonged to this discarded session.
            try {
              const raw = (await browser.storage.local.get(RECOVERY_KEY))[RECOVERY_KEY] as StoredRecovery | undefined;
              if (raw?.snapshot?.sessionId === sessionId) {
                await browser.storage.local.remove(RECOVERY_KEY);
              }
            } catch { /* Non-fatal; session tombstone is already saved. */ }
            return { ok: true };
          } catch { return { ok: false, error: 'SESSION_STORAGE_WRITE_FAILED' }; }
        });
      }
    }

    // Privileged popup-only actions.
    if (!message || typeof message !== 'object' || !('type' in message)) return undefined;
    if (sender.id !== browser.runtime.id || sender.tab || sender.url !== browser.runtime.getURL('/popup.html')) {
      return undefined;
    }
    const payload = message as { type?: string; tabId?: number; forceCopy?: boolean; clearEpoch?: number };

    if (payload.type === 'XFI_GET_OVERVIEW') {
      return getOverview();
    }
    if (payload.type === 'XFI_CLEAR_LOCAL_DATA') {
      return clearLocalData();
    }
    if (payload.type === 'XFI_EXPORT_SAVED_SESSION') {
      if (exportBusy) return Promise.resolve({ ok: false, error: 'EXPORT_BUSY', retryable: true });
      const generation = exportGeneration;
      exportBusy = true;
      return (async () => {
        await checkExportAllowed(generation);
        if (!(await acceptedCaptureEpoch(payload.clearEpoch))) return { ok: false, error: 'CAPTURE_EPOCH_CHANGED' };
        return saveFromRecovery(generation, payload.forceCopy === true);
      })().catch(() => ({ ok: false, error: 'CAPTURE_CLEAR_PENDING' })).finally(() => { exportBusy = false; });
    }
    if (payload.type === 'XFI_ARM_REFRESH_START') {
      const tabId = payload.tabId;
      if (!Number.isSafeInteger(tabId) || (tabId as number) < 0) {
        return Promise.resolve({ ok: false, error: 'INVALID_TAB' });
      }
      const options = (message as { options?: StartOptions }).options || {};
      const generation = exportGeneration;
      return acceptedCaptureEpoch(options.clearEpoch).then((accepted) => accepted
        ? armRefreshStart(tabId as number, options, generation)
        : { ok: false, error: 'CAPTURE_EPOCH_CHANGED' }).catch(() => ({ ok: false, error: 'CAPTURE_CLEAR_PENDING' }));
    }
    if (payload.type === 'XFI_SCHEDULE_SET') {
      const req = message as {
        delayMinutes?: number;
        dailyEnabled?: boolean;
        dailyTime?: string;
        openTabOnSchedule?: boolean;
      };
      return (async () => {
        try {
          if (typeof req.delayMinutes === 'number' && req.delayMinutes > 0 && req.delayMinutes <= 1440) {
            if (!browser.alarms) return { ok: false, error: 'ALARMS_UNAVAILABLE' };
            const when = Date.now() + Math.floor(req.delayMinutes * 60_000);
            await browser.alarms.create(ALARM_ONESHOT, { when });
            await writeScheduleMeta({ oneShotAt: new Date(when).toISOString(), lastNotice: null });
          }
          if (req.dailyEnabled !== undefined || req.dailyTime !== undefined || req.openTabOnSchedule !== undefined) {
            await saveSettings({
              ...(req.dailyEnabled !== undefined ? { dailyScheduleEnabled: req.dailyEnabled } : {}),
              ...(req.dailyTime !== undefined ? { dailyScheduleTime: req.dailyTime } : {}),
              ...(req.openTabOnSchedule !== undefined ? { openTabOnSchedule: req.openTabOnSchedule } : {}),
            });
            await syncDailyAlarm();
            if (req.dailyEnabled !== undefined) await writeScheduleMeta({ lastNotice: null });
          }
          return { ok: true, schedule: await buildScheduleState() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : 'SCHEDULE_FAILED' };
        }
      })();
    }
    if (payload.type === 'XFI_SCHEDULE_CLEAR') {
      const which = (message as { which?: 'oneshot' | 'daily' | 'all' }).which || 'all';
      return (async () => {
        if (which === 'oneshot' || which === 'all') {
          await browser.alarms?.clear(ALARM_ONESHOT);
          await writeScheduleMeta({ oneShotAt: null, lastNotice: null });
        }
        if (which === 'daily' || which === 'all') {
          await saveSettings({ dailyScheduleEnabled: false });
          await browser.alarms?.clear(ALARM_DAILY);
        }
        return { ok: true, schedule: await buildScheduleState() };
      })();
    }
    if (payload.type === 'XFI_SAVE_EXPORT') {
      const tabId = payload.tabId;
      if (!Number.isSafeInteger(tabId) || (tabId as number) < 0) {
        return Promise.resolve({ ok: false, error: 'INVALID_TAB', retryable: false });
      }
      if (exportBusy) return Promise.resolve({ ok: false, error: 'EXPORT_BUSY', retryable: true });
      const generation = exportGeneration;
      exportBusy = true;
      return (async () => {
        await checkExportAllowed(generation);
        if (!(await acceptedCaptureEpoch(payload.clearEpoch))) return { ok: false, error: 'CAPTURE_EPOCH_CHANGED' };
        return saveFromTab(generation, tabId as number, false, undefined, payload.forceCopy === true);
      })().catch(() => ({ ok: false, error: 'CAPTURE_CLEAR_PENDING' })).finally(() => { exportBusy = false; });
    }
    return undefined;
  });

  browser.downloads.onChanged.addListener((delta) => {
    const state = delta.state?.current;
    if (state === 'complete' || state === 'interrupted') {
      const waiter = downloadWaiters.get(delta.id);
      if (waiter) waiter(state);
      else releaseOwnedUrl(delta.id);
    }
    void reconcileOwnedExports(({ id, url }) => releaseOwnedUrl(id, url)).catch(() => undefined);
  });

  browser.tabs.onRemoved?.addListener((tabId) => {
    void clearDurationAlarms(tabId).catch(() => undefined);
    void inSessionOrder(tabId, () => browser.storage.session.remove([sessionKey(tabId), failedKey(tabId), ownerKey(tabId), pendingStartKey(tabId)]));
  });

  void syncDailyAlarm();
  void reconcileOwnedExports(({ id, url }) => releaseOwnedUrl(id, url)).catch(() => undefined);
});

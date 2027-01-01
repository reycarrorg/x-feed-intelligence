import { browser } from 'wxt/browser';
import { CAPTURE_CLEAR_KEY, parseCaptureClearState } from '../../lib/contracts';
import type {
  BackgroundOverview, CollectorCommand, CollectorResponse, CollectorStatus,
  LifecycleState, PlainStatusLabel, RecoverySummary, SaveExportReply, StartOptions,
} from '../../lib/contracts';
import { expectedExportFilename } from '../../lib/export-retention';
import { buildFeedSources, detectSourceSlugFromUrl, type FeedSourceConfig } from '../../lib/feeds';
import {
  CHATGPT_TEMPLATE_PROMPT, clearRecommendations, getRecommendations,
  mergeRecommendations, parseRecommendationsInput, updateRecommendationStatus,
  type RecommendationItem,
} from '../../lib/recommendations';
import { DEFAULT_SETTINGS, getSettings, saveSettings, type XfiSettings } from '../../lib/settings';
import { explainCode, formatRelativeTime, plainStateLabel } from '../../lib/status-copy';

const EXACT_PATTERN = 'https://x.com/*';

type PrimaryKind =
  | 'grant' | 'retry_grant' | 'reload' | 'start' | 'pause' | 'resume'
  | 'export_live' | 'export_recovery' | 'retry_export' | 'demo' | 'new_capture';

type TabId = 'capture' | 'actions' | 'settings';

const el = {
  statePill: document.querySelector<HTMLElement>('#state-pill')!,
  stateLabel: document.querySelector<HTMLElement>('#state-label')!,
  onboarding: document.querySelector<HTMLElement>('#onboarding')!,
  onboardingSkip: document.querySelector<HTMLButtonElement>('#onboarding-skip')!,
  onboardingDemo: document.querySelector<HTMLButtonElement>('#onboarding-demo')!,
  onboardingDone: document.querySelector<HTMLButtonElement>('#onboarding-done')!,
  tabBar: document.querySelector<HTMLElement>('#tab-bar')!,
  tabCapture: document.querySelector<HTMLButtonElement>('#tab-capture')!,
  tabActions: document.querySelector<HTMLButtonElement>('#tab-actions')!,
  tabSettings: document.querySelector<HTMLButtonElement>('#tab-settings')!,
  actionsCountPill: document.querySelector<HTMLElement>('#actions-count-pill')!,
  panelCapture: document.querySelector<HTMLElement>('#panel-capture')!,
  panelActions: document.querySelector<HTMLElement>('#panel-actions')!,
  panelSettings: document.querySelector<HTMLElement>('#panel-settings')!,
  statusTitle: document.querySelector<HTMLElement>('#status-title')!,
  statusDetail: document.querySelector<HTMLElement>('#status-detail')!,
  sourceBadge: document.querySelector<HTMLElement>('#source-badge')!,
  timerBadge: document.querySelector<HTMLElement>('#timer-badge')!,
  pendingBadge: document.querySelector<HTMLElement>('#pending-badge')!,
  scheduleNote: document.querySelector<HTMLElement>('#schedule-note')!,
  recoveryNote: document.querySelector<HTMLElement>('#recovery-note')!,
  reviewNote: document.querySelector<HTMLElement>('#review-note')!,
  warningNote: document.querySelector<HTMLElement>('#warning-note')!,
  feedback: document.querySelector<HTMLElement>('#feedback')!,
  distinctCount: document.querySelector<HTMLElement>('#distinct-count')!,
  repeatCount: document.querySelector<HTMLElement>('#repeat-count')!,
  ppmCount: document.querySelector<HTMLElement>('#ppm-count')!,
  organicCount: document.querySelector<HTMLElement>('#organic-count')!,
  promotedCount: document.querySelector<HTMLElement>('#promoted-count')!,
  reviewCount: document.querySelector<HTMLElement>('#review-count')!,
  partWrap: document.querySelector<HTMLElement>('#part-wrap')!,
  partNumber: document.querySelector<HTMLElement>('#part-number')!,
  continuousChip: document.querySelector<HTMLElement>('#continuous-chip')!,
  autoStopLabel: document.querySelector<HTMLElement>('#auto-stop-label')!,
  lastSaved: document.querySelector<HTMLElement>('#last-saved')!,
  lastExportWrap: document.querySelector<HTMLElement>('#last-export-wrap')!,
  lastExport: document.querySelector<HTMLElement>('#last-export')!,
  primaryAction: document.querySelector<HTMLButtonElement>('#primary-action')!,
  secondaryActions: document.querySelector<HTMLElement>('#secondary-actions')!,
  secondaryScroll: document.querySelector<HTMLButtonElement>('#secondary-scroll')!,
  secondaryExport: document.querySelector<HTMLButtonElement>('#secondary-export')!,
  secondaryStop: document.querySelector<HTMLButtonElement>('#secondary-stop')!,
  secondaryDemo: document.querySelector<HTMLButtonElement>('#secondary-demo')!,
  secondaryNew: document.querySelector<HTMLButtonElement>('#secondary-new')!,
  speedControl: document.querySelector<HTMLElement>('#speed-control')!,
  scrollRateSetting: document.querySelector<HTMLInputElement>('#scroll-rate-setting')!,
  scrollRateValue: document.querySelector<HTMLOutputElement>('#scroll-rate-value')!,
  presetButtons: Array.from(document.querySelectorAll<HTMLButtonElement>('.preset-btn')),
  feedsGrid: document.querySelector<HTMLElement>('#feeds-grid')!,
  footerDemo: document.querySelector<HTMLButtonElement>('#footer-demo')!,
  // Actions tab
  copyTemplateBtn: document.querySelector<HTMLButtonElement>('#copy-template-btn')!,
  recInput: document.querySelector<HTMLTextAreaElement>('#rec-input')!,
  recImportBtn: document.querySelector<HTMLButtonElement>('#rec-import-btn')!,
  recFileInput: document.querySelector<HTMLInputElement>('#rec-file-input')!,
  recFeedback: document.querySelector<HTMLElement>('#rec-feedback')!,
  recFilters: Array.from(document.querySelectorAll<HTMLButtonElement>('.filter-chip')),
  recSummary: document.querySelector<HTMLElement>('#rec-summary')!,
  recClearDone: document.querySelector<HTMLButtonElement>('#rec-clear-done')!,
  recClearAll: document.querySelector<HTMLButtonElement>('#rec-clear-all')!,
  recList: document.querySelector<HTMLElement>('#rec-list')!,
  // Settings tab
  xHandleSetting: document.querySelector<HTMLInputElement>('#x-handle-setting')!,
  col1LabelSetting: document.querySelector<HTMLInputElement>('#col1-label-setting')!,
  col1UrlSetting: document.querySelector<HTMLInputElement>('#col1-url-setting')!,
  col2LabelSetting: document.querySelector<HTMLInputElement>('#col2-label-setting')!,
  col2UrlSetting: document.querySelector<HTMLInputElement>('#col2-url-setting')!,
  saveFeedsBtn: document.querySelector<HTMLButtonElement>('#save-feeds-btn')!,
  exportSubfolder: document.querySelector<HTMLInputElement>('#export-subfolder')!,
  saveFolder: document.querySelector<HTMLButtonElement>('#save-folder')!,
  filenamePreview: document.querySelector<HTMLElement>('#filename-preview')!,
  autoScrollSetting: document.querySelector<HTMLInputElement>('#auto-scroll-setting')!,
  backgroundSetting: document.querySelector<HTMLInputElement>('#background-setting')!,
  refreshStartSetting: document.querySelector<HTMLInputElement>('#refresh-start-setting')!,
  continuousSetting: document.querySelector<HTMLInputElement>('#continuous-setting')!,
  batchSizeSetting: document.querySelector<HTMLSelectElement>('#batch-size-setting')!,
  durationSetting: document.querySelector<HTMLSelectElement>('#duration-setting')!,
  durationExportSetting: document.querySelector<HTMLInputElement>('#duration-export-setting')!,
  countdownMinutes: document.querySelector<HTMLSelectElement>('#countdown-minutes')!,
  countdownStartBtn: document.querySelector<HTMLButtonElement>('#countdown-start-btn')!,
  scheduleActiveRow: document.querySelector<HTMLElement>('#schedule-active-row')!,
  scheduleActiveText: document.querySelector<HTMLElement>('#schedule-active-text')!,
  scheduleCancelBtn: document.querySelector<HTMLButtonElement>('#schedule-cancel-btn')!,
  dailyEnabledSetting: document.querySelector<HTMLInputElement>('#daily-enabled-setting')!,
  dailyTimeSetting: document.querySelector<HTMLInputElement>('#daily-time-setting')!,
  dailyOpenTabSetting: document.querySelector<HTMLInputElement>('#daily-open-tab-setting')!,
  badgeSetting: document.querySelector<HTMLInputElement>('#badge-setting')!,
  settingsFeedback: document.querySelector<HTMLElement>('#settings-feedback')!,
  openDemoSettings: document.querySelector<HTMLButtonElement>('#open-demo-settings')!,
  showIntro: document.querySelector<HTMLButtonElement>('#show-intro')!,
  revokeAccess: document.querySelector<HTMLButtonElement>('#revoke-access')!,
  clearTrigger: document.querySelector<HTMLButtonElement>('#clear-data-trigger')!,
  clearConfirm: document.querySelector<HTMLElement>('#clear-confirm')!,
  clearConfirmFeedback: document.querySelector<HTMLElement>('#clear-confirm-feedback')!,
  clearCancel: document.querySelector<HTMLButtonElement>('#clear-cancel')!,
  clearConfirmBtn: document.querySelector<HTMLButtonElement>('#clear-confirm-btn')!,
  diagnosticLine: document.querySelector<HTMLElement>('#diagnostic-line')!,
};

let activeTab: { id: number; url?: string } | null = null;
let confirmedXTab = false;
let permissionGranted = false;
let permissionDenied = false;
let latestStatus: CollectorStatus | null = null;
let overview: BackgroundOverview | null = null;
let currentSettings: XfiSettings = DEFAULT_SETTINGS;
let settingsLoaded = false;
let busy = false;
let clearViewGeneration = 0;
let clearViewPending = false;
let durableClearPending = false;
let observedClearEpoch = 0;
let refreshing = false;
let primaryKind: PrimaryKind = 'demo';
let lastExportFailure: { code: string; source: 'live' | 'recovery'; forceCopy: boolean } | null = null;
let lastExportedSignature: string | null = null;
let recommendationImportRequest = 0;
let activeSection: TabId = 'capture';
let selectedSourceSlug: string | null = null;
let recItems: RecommendationItem[] = [];
let recFilter = 'all';

function activeCustomFeeds() {
  return {
    xHandle: currentSettings.xHandle || latestStatus?.detectedHandle || '',
    col1Label: currentSettings.col1Label,
    col1Url: currentSettings.col1Url,
    col2Label: currentSettings.col2Label,
    col2Url: currentSettings.col2Url,
  };
}

function resolveCurrentSourceSlug(): string {
  if (confirmedXTab && latestStatus?.state && ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(latestStatus.state)) {
    return latestStatus.sourceSlug || 'fyp';
  }
  if (activeTab?.url?.startsWith('https://x.com/')) {
    return detectSourceSlugFromUrl(activeTab.url, activeCustomFeeds());
  }
  return selectedSourceSlug || 'fyp';
}

function setActiveTab(tab: TabId): void {
  activeSection = tab;
  const showOnboarding = settingsLoaded && !currentSettings.onboardingDone;
  el.tabCapture.setAttribute('aria-selected', String(tab === 'capture'));
  el.tabActions.setAttribute('aria-selected', String(tab === 'actions'));
  el.tabSettings.setAttribute('aria-selected', String(tab === 'settings'));
  el.panelCapture.hidden = showOnboarding || tab !== 'capture';
  el.panelActions.hidden = showOnboarding || tab !== 'actions';
  el.panelSettings.hidden = showOnboarding || tab !== 'settings';
}

function syncFooterDemo(): void {
  el.footerDemo.hidden = !el.onboarding.hidden || !el.secondaryDemo.hidden || primaryKind === 'demo';
}

function syncOnboardingVisibility(): void {
  const showOnboarding = settingsLoaded && !currentSettings.onboardingDone;
  el.onboarding.hidden = !showOnboarding;
  el.tabBar.hidden = showOnboarding;
  setActiveTab(activeSection);
  syncFooterDemo();
}

let lastFeedsSignature = '';

function renderFeedsGrid(): void {
  const sources = buildFeedSources(activeCustomFeeds());
  const currentSlug = resolveCurrentSourceSlug();
  const signature = sources.map((src) => `${src.id}:${src.label}:${src.slug}:${src.url}`).join('|');
  if (signature !== lastFeedsSignature || el.feedsGrid.children.length !== sources.length) {
    lastFeedsSignature = signature;
    el.feedsGrid.innerHTML = '';
    for (const src of sources) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'feed-btn';
      btn.textContent = src.label;
      btn.title = src.url;
      btn.dataset.slug = src.slug;
      btn.addEventListener('click', () => void openFeedSource(src));
      el.feedsGrid.append(btn);
    }
  }
  for (const node of Array.from(el.feedsGrid.querySelectorAll<HTMLButtonElement>('.feed-btn'))) {
    node.setAttribute('aria-pressed', String(node.dataset.slug === currentSlug));
  }
  el.filenamePreview.textContent = expectedExportFilename((overview?.exportCount || 0) + 1, currentSlug);
}

async function openFeedSource(src: FeedSourceConfig): Promise<void> {
  selectedSourceSlug = src.slug;
  if ((src.id === 'likes' || src.id === 'history') && !activeCustomFeeds().xHandle) {
    setFeedback(`Set your @handle in Settings for direct ${src.label}, or open X once so XFI can detect it.`, 'info');
    setActiveTab('settings');
    el.xHandleSetting.focus();
    return;
  }
  try {
    if (activeTab && confirmedXTab && browser.tabs.update) {
      await browser.tabs.update(activeTab.id, { url: src.url });
      setFeedback(`Switched to ${src.label} (exports labeled "${src.slug}").`, 'success');
    } else {
      await browser.tabs.create({ url: src.url });
      setFeedback(`Opened ${src.label} (exports labeled "${src.slug}").`, 'success');
    }
    renderFeedsGrid();
    await new Promise((r) => setTimeout(r, 400));
    await refresh();
  } catch {
    setFeedback(`Could not open ${src.label}.`, 'error');
  }
}

function setFeedback(text: string | null, tone: 'info' | 'success' | 'error' = 'info'): void {
  if (!text) {
    el.feedback.hidden = true;
    el.feedback.textContent = '';
    return;
  }
  el.feedback.hidden = false;
  el.feedback.dataset.tone = tone;
  el.feedback.textContent = text;
}

function setPill(label: PlainStatusLabel): void {
  el.stateLabel.textContent = label;
  const tone = label === 'Capturing'
    ? 'capturing'
    : label === 'Paused'
      ? 'paused'
      : label === 'Export ready'
        ? 'export'
        : label === 'Needs attention'
          ? 'attention'
          : 'ready';
  el.statePill.dataset.tone = tone;
}

async function sendToTab(command: CollectorCommand, tabId = activeTab?.id): Promise<CollectorResponse> {
  if (!tabId) throw new Error('NO_ACTIVE_X_TAB');
  try {
    const scoped = command.type === 'XFI_STATUS' || overview?.clearEpoch == null
      ? command : { ...command, clearEpoch: overview.clearEpoch };
    return await browser.tabs.sendMessage(tabId, scoped) as CollectorResponse;
  } catch {
    throw new Error('COLLECTOR_NOT_LOADED');
  }
}

async function loadOverview(): Promise<void> {
  const generation = clearViewGeneration;
  try {
    const reply = await browser.runtime.sendMessage({ type: 'XFI_GET_OVERVIEW' }) as BackgroundOverview | undefined;
    if (generation === clearViewGeneration && !clearViewPending && reply && typeof reply === 'object') {
      overview = reply;
      if (typeof reply.clearEpoch === 'number') {
        observedClearEpoch = Math.max(observedClearEpoch, reply.clearEpoch);
        durableClearPending = false;
      } else if (reply.clearEpoch === null) durableClearPending = true;
    }
  } catch { /* Retry on next poll. */ }
}

function openDemo(): void {
  void browser.tabs.create({ url: browser.runtime.getURL('/demo.html') });
}

function formatPostsPerMin(distinct: number, elapsedSeconds: number): string {
  if (distinct <= 0 || elapsedSeconds < 5) return '—';
  const rate = (distinct * 60) / elapsedSeconds;
  return rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1);
}

function formatDurationLabel(limitSeconds: number | null, autoExport: boolean): string {
  if (!limitSeconds || limitSeconds >= 28_800) return 'No limit (8h max)';
  const mins = Math.round(limitSeconds / 60);
  return `${mins} min${autoExport ? ' · auto-export' : ''}`;
}

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
    : `${m}:${String(rem).padStart(2, '0')}`;
}

function renderCounters(data: {
  distinct: number; repeats: number; elapsedSeconds: number;
  durationLimitSeconds: number | null; autoExport: boolean;
  organic: number; promoted: number; review: number; partNumber: number;
  continuous: boolean; lastSavedAt: string | null;
}): void {
  el.distinctCount.textContent = String(data.distinct);
  el.repeatCount.textContent = String(data.repeats);
  el.ppmCount.textContent = formatPostsPerMin(data.distinct, data.elapsedSeconds);
  el.organicCount.textContent = String(data.organic);
  el.promotedCount.textContent = String(data.promoted);
  el.reviewCount.textContent = String(data.review);
  el.partWrap.hidden = data.partNumber <= 1;
  el.partNumber.textContent = String(data.partNumber);
  el.continuousChip.hidden = !data.continuous;
  el.autoStopLabel.textContent = formatDurationLabel(data.durationLimitSeconds, data.autoExport);
  el.lastSaved.textContent = formatRelativeTime(data.lastSavedAt);
  if (overview?.lastExport) {
    el.lastExportWrap.hidden = false;
    el.lastExport.textContent = `${overview.lastExport.filename} · ${formatRelativeTime(overview.lastExport.completedAt)}`;
  } else {
    el.lastExportWrap.hidden = true;
  }
}

function setPrimary(kind: PrimaryKind, label: string, disabled = false): void {
  primaryKind = kind;
  el.primaryAction.textContent = label;
  el.primaryAction.disabled = busy || disabled;
}

function showSecondary(opts: {
  scroll?: boolean; scrollLabel?: string; export?: boolean; exportLabel?: string;
  stop?: boolean; demo?: boolean; newCapture?: boolean;
}): void {
  el.secondaryScroll.hidden = !opts.scroll;
  if (opts.scrollLabel) el.secondaryScroll.textContent = opts.scrollLabel;
  el.secondaryScroll.disabled = busy;
  el.secondaryExport.hidden = !opts.export;
  if (opts.exportLabel) el.secondaryExport.textContent = opts.exportLabel;
  el.secondaryExport.disabled = busy;
  el.secondaryStop.hidden = !opts.stop;
  el.secondaryStop.disabled = busy;
  el.secondaryDemo.hidden = !opts.demo;
  el.secondaryDemo.disabled = busy;
  el.secondaryNew.hidden = !opts.newCapture;
  el.secondaryNew.disabled = busy;
  el.secondaryActions.hidden = !(opts.scroll || opts.export || opts.stop || opts.demo || opts.newCapture);
  syncFooterDemo();
}

function hideNotes(): void {
  el.scheduleNote.hidden = true;
  el.recoveryNote.hidden = true;
  el.reviewNote.hidden = true;
  el.warningNote.hidden = true;
  el.pendingBadge.hidden = true;
  el.timerBadge.hidden = true;
  el.sourceBadge.hidden = true;
}

function renderScheduleNote(): void {
  const sched = overview?.schedule;
  if (!sched) { el.scheduleActiveRow.hidden = true; return; }
  const parts: string[] = [];
  if (sched.oneShotAt) {
    const remSec = Math.max(0, Math.floor((Date.parse(sched.oneShotAt) - Date.now()) / 1000));
    if (remSec > 0) parts.push(`Auto-start in ${formatCountdown(remSec)}`);
  }
  if (sched.dailyEnabled && sched.dailyTime) parts.push(`Daily at ${sched.dailyTime}`);
  if (parts.length > 0) {
    el.scheduleActiveRow.hidden = false;
    el.scheduleActiveText.textContent = parts.join(' · ');
    el.scheduleNote.hidden = false;
    el.scheduleNote.textContent = parts.join(' · ');
  } else {
    el.scheduleActiveRow.hidden = true;
    if (sched.lastNotice) {
      el.scheduleNote.hidden = false;
      el.scheduleNote.textContent = sched.lastNotice;
    }
  }
}

function hasUsableRecovery(): RecoverySummary | null {
  const rec = overview?.recovery;
  return rec && rec.observationCount > 0 ? rec : null;
}

function renderDiagnostic(text: string | null): void {
  el.diagnosticLine.hidden = !text;
  el.diagnosticLine.textContent = text ? `Diagnostic: ${text}` : '';
}

function syncPresetButtons(rate: number): void {
  el.scrollRateValue.textContent = `${rate} px/s`;
  for (const btn of el.presetButtons) {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.rate) === rate));
  }
}

function renderView(): void {
  hideNotes();
  renderScheduleNote();
  renderFeedsGrid();
  el.revokeAccess.hidden = !permissionGranted;
  el.speedControl.hidden = !confirmedXTab;
  const activeState: LifecycleState = latestStatus ? (latestStatus.pendingState || latestStatus.state) : 'INACTIVE';
  el.revokeAccess.disabled = !permissionGranted || ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(activeState);

  if (confirmedXTab && latestStatus) {
    const status = latestStatus;
    const displayState = status.pendingState || status.state;
    const savedCount = status.observationCount;
    const totalCount = status.totalObservationCount;
    const slug = resolveCurrentSourceSlug();
    const alreadySaved = hasSavedCurrentCapture(status);

    el.sourceBadge.hidden = false;
    el.sourceBadge.textContent = slug;

    const configuredLimitSec = ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(displayState)
      ? status.durationLimitSeconds
      : currentSettings.durationMinutes > 0 ? currentSettings.durationMinutes * 60 : 28_800;

    renderCounters({
      distinct: totalCount,
      repeats: status.repeatSightingCount,
      elapsedSeconds: status.elapsedSeconds,
      durationLimitSeconds: configuredLimitSec,
      autoExport: currentSettings.autoExportOnDuration,
      organic: status.organicCount,
      promoted: status.promotedCount,
      review: status.reviewFlagCount,
      partNumber: status.partNumber,
      continuous: status.continuousMode === true || currentSettings.continuousMode,
      lastSavedAt: status.lastSavedAt,
    });

    if (status.remainingSeconds !== null && ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN'].includes(displayState)) {
      el.timerBadge.hidden = false;
      el.timerBadge.textContent = `Ends ${formatCountdown(status.remainingSeconds)}`;
    }
    const saveFailed = status.pendingPersistenceFailure || status.hardStopCode === 'RETENTION_FAILURE';
    if (status.pendingObservationCount > 0) {
      el.pendingBadge.hidden = false;
      el.pendingBadge.textContent = `${status.pendingObservationCount} ${saveFailed ? 'unsaved' : 'saving…'}`;
    } else if (!saveFailed && (status.pendingState || status.pendingChanges)) {
      el.pendingBadge.hidden = false;
      el.pendingBadge.textContent = 'Saving…';
    }
    if (status.reviewFlagCount > 0) {
      el.reviewNote.hidden = false;
      el.reviewNote.textContent = status.reviewFlagCount === 1
        ? '1 post flagged for review (stored safely as plain data).'
        : `${status.reviewFlagCount} posts flagged for review (stored safely as plain data).`;
    }
    if (status.localBackupFailed) {
      el.warningNote.hidden = false;
      el.warningNote.textContent = 'This capture may be missing from the restart backup. Export JSON now to keep this capture safe.';
    }

    const diagParts = [`state=${status.state}`, `src=${slug}`];
    if (status.hardStopCode) diagParts.push(`code=${status.hardStopCode}`);
    if (lastExportFailure) diagParts.push(`export=${lastExportFailure.code}`);
    renderDiagnostic(diagParts.join(' · '));

    if (lastExportFailure && savedCount > 0) {
      const info = explainCode(lastExportFailure.code);
      setPill('Needs attention');
      el.statusTitle.textContent = info.title;
      el.statusDetail.textContent = info.detail;
      setPrimary('retry_export', 'Retry export');
      showSecondary({ stop: ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN'].includes(displayState), newCapture: ['STOPPED', 'LIMIT_REACHED', 'ERROR'].includes(displayState) });
      return;
    }
    if (saveFailed) {
      const info = explainCode('RETENTION_FAILURE');
      setPill('Needs attention');
      el.statusTitle.textContent = info.title;
      el.statusDetail.textContent = info.detail;
      setPrimary(savedCount > 0 ? 'export_live' : 'new_capture', savedCount > 0 ? 'Export saved posts' : 'Start new capture');
      showSecondary({ newCapture: savedCount > 0, demo: savedCount === 0 });
      return;
    }
    if (displayState === 'ERROR' || displayState === 'LIMIT_REACHED') {
      const info = explainCode(status.hardStopCode);
      setPill(displayState === 'LIMIT_REACHED' && savedCount > 0 ? 'Export ready' : 'Needs attention');
      el.statusTitle.textContent = info.title;
      el.statusDetail.textContent = info.detail;
      setPrimary(savedCount > 0 ? 'export_live' : 'new_capture', savedCount > 0 ? (alreadySaved ? 'Export another copy' : 'Export JSON') : 'Start new capture');
      showSecondary({ newCapture: savedCount > 0, demo: savedCount === 0 });
      return;
    }
    if (displayState === 'ROLLING_OVER') {
      setPill('Capturing');
      el.statusTitle.textContent = `Saving part ${status.partNumber}…`;
      el.statusDetail.textContent = 'Browser is confirming this batch before continuing.';
      setPrimary('export_live', 'Saving…', true);
      showSecondary({ stop: true });
      return;
    }
    if (displayState === 'CAPTURING') {
      setPill('Capturing');
      if (status.autoScroll) {
        el.statusTitle.textContent = status.scrollPauseReason === 'WAITING_FOR_FEED'
          ? 'Waiting for feed to load…'
          : status.backgroundCapture ? 'Auto-scrolling (background on)' : 'Auto-scrolling & capturing';
        el.statusDetail.textContent = `Scrolling at ${status.scrollRate} px/s. Scroll manually or press Pause anytime.`;
      } else {
        el.statusTitle.textContent = 'Capturing visible posts';
        el.statusDetail.textContent = status.scrollPauseReason === 'END_OF_FEED'
          ? 'Reached the end of the loaded feed. Capture is still listening.'
          : status.scrollPauseReason === 'USER_INPUT'
            ? 'Auto-scroll paused on input. Capture is still active.'
            : 'Scroll normally, or tap Resume scroll.';
      }
      setPrimary('pause', 'Pause');
      showSecondary({ scroll: true, scrollLabel: status.autoScroll ? 'Stop scroll' : 'Resume scroll', stop: true, export: savedCount > 0, exportLabel: 'Export JSON' });
      return;
    }
    if (displayState === 'PAUSED') {
      setPill('Paused');
      el.statusTitle.textContent = 'Capture paused';
      el.statusDetail.textContent = 'Nothing new is being recorded. Resume when ready, or export what you have.';
      setPrimary('resume', 'Resume');
      showSecondary({ stop: true, export: savedCount > 0, exportLabel: 'Export JSON' });
      return;
    }
    if (displayState === 'PAUSED_HIDDEN') {
      setPill('Paused');
      el.statusTitle.textContent = 'Paused while tab is hidden';
      el.statusDetail.textContent = 'Return to this x.com tab to resume, or enable background mode in Settings.';
      setPrimary(savedCount > 0 ? 'export_live' : 'resume', savedCount > 0 ? 'Export JSON' : 'Resume');
      showSecondary({ stop: true });
      return;
    }
    if (displayState === 'STOPPED' && savedCount > 0) {
      setPill('Export ready');
      el.statusTitle.textContent = alreadySaved ? 'Capture already exported' : 'Ready to export';
      el.statusDetail.textContent = alreadySaved
        ? `Saved ${savedCount} distinct ${savedCount === 1 ? 'post' : 'posts'} to Downloads.`
        : `${savedCount} distinct ${savedCount === 1 ? 'post is' : 'posts are'} ready to export as JSON.`;
      setPrimary(alreadySaved ? 'new_capture' : 'export_live', alreadySaved ? 'Start new capture' : 'Export JSON');
      showSecondary(alreadySaved ? { export: true, exportLabel: 'Save another copy' } : { newCapture: true });
      return;
    }
    setPill('Ready');
    el.statusTitle.textContent = 'Ready to capture';
    el.statusDetail.textContent = 'Press Start capturing (or pick a Quick feed below). Exports are labeled automatically.';
    setPrimary('start', 'Start capturing');
    showSecondary({ demo: true });
    return;
  }

  const recovery = hasUsableRecovery();
  const cfgLimit = currentSettings.durationMinutes > 0 ? currentSettings.durationMinutes * 60 : 28_800;
  if (recovery) {
    el.sourceBadge.hidden = false;
    el.sourceBadge.textContent = recovery.sourceSlug || 'capture';
    renderCounters({
      distinct: recovery.totalObservationCount, repeats: recovery.repeatSightingCount, elapsedSeconds: 0,
      durationLimitSeconds: cfgLimit, autoExport: currentSettings.autoExportOnDuration,
      organic: recovery.organicCount, promoted: recovery.promotedCount, review: recovery.reviewFlagCount,
      partNumber: recovery.partNumber, continuous: currentSettings.continuousMode, lastSavedAt: recovery.lastSavedAt,
    });
    el.recoveryNote.hidden = false;
    el.recoveryNote.textContent = 'Showing your last saved capture from this browser.';
  } else {
    renderCounters({
      distinct: 0, repeats: 0, elapsedSeconds: 0, durationLimitSeconds: cfgLimit,
      autoExport: currentSettings.autoExportOnDuration, organic: 0, promoted: 0, review: 0,
      partNumber: 1, continuous: currentSettings.continuousMode, lastSavedAt: null,
    });
  }

  if (lastExportFailure && recovery) {
    const info = explainCode(lastExportFailure.code);
    setPill('Needs attention');
    el.statusTitle.textContent = info.title;
    el.statusDetail.textContent = info.detail;
    setPrimary('retry_export', 'Retry export');
    showSecondary({ demo: true });
    renderDiagnostic(`recovery=present · export=${lastExportFailure.code}`);
    return;
  }
  if (!permissionGranted) {
    if (recovery) {
      setPill('Export ready');
      el.statusTitle.textContent = 'Saved capture ready to export';
      el.statusDetail.textContent = 'Export your saved posts now, or grant x.com access to capture again.';
      setPrimary('export_recovery', 'Export JSON');
      showSecondary({ demo: true });
      return;
    }
    setPill(permissionDenied ? 'Needs attention' : 'Ready');
    el.statusTitle.textContent = permissionDenied ? 'x.com access was declined' : 'Grant access to x.com';
    el.statusDetail.textContent = permissionDenied
      ? 'Nothing was read or saved. Try again whenever you’re ready, or explore the offline demo.'
      : 'XFI only asks for https://x.com when you choose. No capture starts until you press Start.';
    setPrimary(permissionDenied ? 'retry_grant' : 'grant', permissionDenied ? 'Try granting access again' : 'Grant x.com access');
    showSecondary({ demo: true });
    renderDiagnostic(`permission=${permissionDenied ? 'denied' : 'not_granted'}`);
    return;
  }

  const tabUrl = activeTab?.url || '';
  const isXUrl = tabUrl.startsWith('https://x.com/');
  const isKnownNonX = tabUrl.length > 0 && !isXUrl;
  if (isXUrl && activeTab) {
    setPill('Needs attention');
    el.statusTitle.textContent = 'Reload this X tab once';
    el.statusDetail.textContent = 'This tab opened before XFI connected. Reload once to make it ready.';
    setPrimary('reload', 'Reload X tab');
    showSecondary({ export: !!recovery, exportLabel: 'Export saved posts', demo: true });
    renderDiagnostic('permission=granted · tab=x.com · collector=not_loaded');
    return;
  }
  if (recovery) {
    setPill('Export ready');
    el.statusTitle.textContent = isKnownNonX ? 'Saved capture ready to export' : 'Export your saved capture';
    el.statusDetail.textContent = 'Your saved capture is safe here and ready to export.';
    setPrimary('export_recovery', 'Export JSON');
    showSecondary({ demo: true });
    return;
  }
  setPill('Ready');
  el.statusTitle.textContent = isKnownNonX ? 'This tab isn’t x.com' : 'Open x.com to start';
  el.statusDetail.textContent = isKnownNonX
    ? 'Pick a Quick feed below or switch to an x.com tab to capture.'
    : 'Pick a Quick feed below, open x.com, or try the offline demo.';
  setPrimary('demo', 'Try offline demo');
  showSecondary({});
  renderDiagnostic(`permission=granted · tab=${isKnownNonX ? 'unsupported' : 'unconfirmed'}`);
}

function renderRecommendations(): void {
  const pendingCount = recItems.filter((item) => item.status === 'pending').length;
  el.actionsCountPill.hidden = pendingCount === 0;
  el.actionsCountPill.textContent = String(pendingCount);

  for (const chip of el.recFilters) {
    chip.setAttribute('aria-pressed', String(chip.dataset.filter === recFilter));
  }
  const filtered = recFilter === 'all' ? recItems : recItems.filter((item) => item.action === recFilter);
  const doneCount = recItems.filter((item) => item.status !== 'pending').length;
  el.recSummary.textContent = `${pendingCount} pending · ${doneCount} reviewed`;

  el.recList.innerHTML = '';
  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'rec-empty';
    empty.textContent = recItems.length === 0
      ? 'No recommendations yet. Copy the ChatGPT template, analyze your exports, and paste the JSON here.'
      : 'No items match this filter.';
    el.recList.append(empty);
    return;
  }

  for (const item of filtered) {
    const card = document.createElement('article');
    card.className = 'rec-card';
    card.dataset.status = item.status;

    const top = document.createElement('div');
    top.className = 'rec-card-top';
    const badges = document.createElement('div');
    badges.className = 'rec-badges';
    const actionBadge = document.createElement('span');
    actionBadge.className = 'action-badge';
    actionBadge.dataset.action = item.action;
    actionBadge.textContent = item.action;
    badges.append(actionBadge);
    if (item.handle) {
      const handle = document.createElement('span');
      handle.className = 'rec-handle';
      handle.textContent = `@${item.handle}`;
      badges.append(handle);
    }
    const prio = document.createElement('span');
    prio.className = 'rec-priority';
    prio.textContent = item.priority;
    top.append(badges, prio);

    const reason = document.createElement('p');
    reason.className = 'rec-reason';
    reason.textContent = item.reason;

    const actions = document.createElement('div');
    actions.className = 'rec-actions';
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn primary compact';
    openBtn.textContent = 'Open on X';
    openBtn.addEventListener('click', () => { void browser.tabs.create({ url: item.url }); });

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'btn secondary compact';
    doneBtn.textContent = item.status === 'done' ? 'Undo' : 'Done';
    doneBtn.addEventListener('click', () => {
      void updateRecommendationStatus(item.id, item.status === 'done' ? 'pending' : 'done').then((next) => {
        recItems = next;
        renderRecommendations();
      });
    });

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'btn secondary compact';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', () => {
      void updateRecommendationStatus(item.id, 'dismissed').then((next) => {
        recItems = next;
        renderRecommendations();
      });
    });

    actions.append(openBtn, doneBtn, dismissBtn);
    card.append(top, reason, actions);
    el.recList.append(card);
  }
}

async function refresh(): Promise<void> {
  if (refreshing || clearViewPending) return;
  const generation = clearViewGeneration;
  refreshing = true;
  try {
    await loadOverview();
    const currentWindow = await browser.windows.getCurrent();
    const win = currentWindow.type === 'normal'
      ? currentWindow
      : await browser.windows.getLastFocused({ windowTypes: ['normal'] });
    const tabs = win.id == null ? [] : await browser.tabs.query({ active: true, windowId: win.id });
    if (generation !== clearViewGeneration) return;
    const tab = tabs[0];
    activeTab = tab?.id != null ? { id: tab.id, url: tab.url } : null;
    confirmedXTab = false;
    latestStatus = null;
    permissionGranted = await browser.permissions.contains({ origins: [EXACT_PATTERN] });
    if (generation !== clearViewGeneration) return;

    if (permissionGranted && activeTab) {
      try {
        const response = await sendToTab({ type: 'XFI_STATUS' }, activeTab.id);
        if (generation !== clearViewGeneration) return;
        if (response?.ok && response.status) {
          confirmedXTab = true;
          latestStatus = response.status;
          if (!currentSettings.xHandle && response.status.detectedHandle) {
            el.xHandleSetting.placeholder = `detected: @${response.status.detectedHandle}`;
          }
        }
      } catch {
        confirmedXTab = false;
      }
    }
    if (generation === clearViewGeneration) renderView();
  } catch {
    if (generation !== clearViewGeneration) return;
    confirmedXTab = false;
    latestStatus = null;
    setPill('Needs attention');
    el.statusTitle.textContent = 'Couldn’t read the active tab';
    el.statusDetail.textContent = 'Keep a browser window focused and reopen XFI to retry.';
    setPrimary('demo', 'Try offline demo');
    renderDiagnostic('tab_query=failed');
  } finally {
    refreshing = false;
  }
}

function hasSavedCurrentCapture(status: CollectorStatus | null): boolean {
  if (!status?.sessionId || !['STOPPED', 'LIMIT_REACHED', 'ERROR'].includes(status.state)) return false;
  const signature = `${status.sessionId}:${status.observationCount}:${status.state}:${status.snapshotRevision ?? ''}`;
  if (lastExportedSignature === signature) return true;
  const saved = overview?.lastExport;
  return saved?.sessionId === status.sessionId && saved.observationCount === status.observationCount &&
    (saved.snapshotRevision === undefined || status.snapshotRevision === undefined || saved.snapshotRevision === status.snapshotRevision);
}

async function runExport(source: 'live' | 'recovery', forceCopy = false): Promise<void> {
  if (busy || durableClearPending) return;
  const generation = clearViewGeneration;
  busy = true;
  el.primaryAction.disabled = true;
  el.secondaryExport.disabled = true;
  setFeedback('Saving JSON and waiting for browser confirmation…', 'info');
  try {
    const reply = source === 'live' && activeTab
      ? await browser.runtime.sendMessage({ type: 'XFI_SAVE_EXPORT', tabId: activeTab.id, forceCopy, clearEpoch: overview?.clearEpoch ?? 0 }) as SaveExportReply
      : await browser.runtime.sendMessage({ type: 'XFI_EXPORT_SAVED_SESSION', forceCopy, clearEpoch: overview?.clearEpoch ?? 0 }) as SaveExportReply;
    if (generation !== clearViewGeneration) return;
    if (!reply?.ok) {
      const code = reply?.error || 'EXPORT_FAILED';
      lastExportFailure = { code, source, forceCopy };
      const info = explainCode(code);
      setFeedback(`${info.title}. Your posts are still saved—select Retry export.`, 'error');
      return;
    }
    lastExportFailure = null;
    if (reply.sessionId && typeof reply.observationCount === 'number' && latestStatus) {
      lastExportedSignature = `${reply.sessionId}:${reply.observationCount}:${latestStatus.state}:${reply.snapshotRevision ?? ''}`;
    }
    await loadOverview();
    if (generation !== clearViewGeneration) return;
    setFeedback(
      reply.alreadyExported ? `Already saved as ${reply.filename || 'JSON file'}.` : `Saved ${reply.filename || 'JSON file'} to Downloads.`,
      'success',
    );
  } catch {
    if (generation !== clearViewGeneration) return;
    lastExportFailure = { code: 'EXPORT_FAILED', source, forceCopy };
    setFeedback('Export did not complete. Your posts are still saved—select Retry export.', 'error');
  } finally {
    if (generation === clearViewGeneration) { busy = false; await refresh(); }
  }
}

async function runTabCommand(command: CollectorCommand): Promise<CollectorResponse | null> {
  if (busy || durableClearPending || !activeTab) return null;
  const generation = clearViewGeneration;
  busy = true;
  el.primaryAction.disabled = true;
  try {
    const response = await sendToTab(command, activeTab.id);
    if (generation !== clearViewGeneration) return null;
    if (response.status) latestStatus = response.status;
    if (!response.ok) setFeedback(explainCode(response.error).detail, 'error');
    else setFeedback(null);
    return response;
  } catch {
    if (generation === clearViewGeneration) setFeedback('Reload this X tab once so XFI can connect, then try again.', 'error');
    return null;
  } finally {
    if (generation === clearViewGeneration) { busy = false; await refresh(); }
  }
}

function currentStartOptions(): StartOptions {
  return {
    clearEpoch: overview?.clearEpoch ?? 0,
    autoScroll: currentSettings.autoScrollOnStart,
    scrollRate: currentSettings.scrollRate,
    backgroundCapture: currentSettings.backgroundCapture,
    continuousMode: currentSettings.continuousMode,
    batchSize: currentSettings.batchSize,
    sourceSlug: resolveCurrentSourceSlug(),
    durationMinutes: currentSettings.durationMinutes,
    autoExportOnDuration: currentSettings.autoExportOnDuration,
  };
}

async function startCaptureFlow(): Promise<void> {
  if (busy || durableClearPending) return;
  const generation = clearViewGeneration;
  lastExportFailure = null;
  const options = currentStartOptions();
  if (currentSettings.refreshBeforeStart && activeTab) {
    busy = true;
    el.primaryAction.disabled = true;
    setFeedback('Refreshing x.com tab before starting a fresh capture…', 'info');
    try {
      const reply = await browser.runtime.sendMessage({ type: 'XFI_ARM_REFRESH_START', tabId: activeTab.id, options }) as { ok?: boolean; error?: string } | undefined;
      if (generation !== clearViewGeneration) return;
      if (!reply?.ok) throw new Error(reply?.error || 'REFRESH_START_FAILED');
      setFeedback('Reloading x.com; capture will start automatically.', 'success');
    } catch {
      if (generation === clearViewGeneration) setFeedback('Could not refresh tab to start. Try again.', 'error');
    } finally {
      if (generation === clearViewGeneration) { busy = false; await refresh(); }
    }
    return;
  }
  await runTabCommand({ type: 'XFI_START', ...options });
}

async function handleGrantPermission(): Promise<void> {
  if (busy) return;
  busy = true;
  el.primaryAction.disabled = true;
  try {
    const granted = await browser.permissions.request({ origins: [EXACT_PATTERN] });
    permissionGranted = granted;
    permissionDenied = !granted;
    setFeedback(granted ? 'Access granted. Reload your x.com tab once to connect.' : 'Access was declined. Nothing was read or collected.', granted ? 'success' : 'info');
  } catch {
    permissionDenied = true;
    setFeedback('Permission prompt could not complete. Try again or open the offline demo.', 'error');
  } finally {
    busy = false;
    await refresh();
  }
}

async function handlePrimaryClick(): Promise<void> {
  switch (primaryKind) {
    case 'grant':
    case 'retry_grant':
      await handleGrantPermission();
      break;
    case 'reload':
      if (activeTab) {
        setFeedback('Reloading this X tab…', 'info');
        try { await browser.tabs.reload(activeTab.id); await new Promise((r) => setTimeout(r, 600)); }
        catch { setFeedback('Couldn’t reload automatically. Press reload in your browser bar.', 'error'); }
        await refresh();
      }
      break;
    case 'start':
    case 'new_capture':
      await startCaptureFlow();
      break;
    case 'pause':
      await runTabCommand({ type: 'XFI_PAUSE' });
      break;
    case 'resume':
      await runTabCommand({ type: 'XFI_RESUME', ...currentStartOptions() });
      break;
    case 'export_live':
      await runExport('live', hasSavedCurrentCapture(latestStatus));
      break;
    case 'export_recovery':
      await runExport('recovery');
      break;
    case 'retry_export':
      await runExport(lastExportFailure?.source || (confirmedXTab ? 'live' : 'recovery'), lastExportFailure?.forceCopy);
      break;
    case 'demo':
      openDemo();
      break;
  }
}

async function applyScrollRate(rate: number, persist: boolean): Promise<void> {
  el.scrollRateSetting.value = String(rate);
  syncPresetButtons(rate);
  if (confirmedXTab && activeTab) {
    try { await sendToTab({ type: 'XFI_SCROLL_RATE', scrollRate: rate }, activeTab.id); } catch { /* Saved below. */ }
  }
  if (persist) {
    try {
      currentSettings = await saveSettings({ scrollRate: rate });
      syncPresetButtons(currentSettings.scrollRate);
    } catch (error) {
      el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save scroll speed.';
    }
  }
}

async function markOnboardingDone(launchDemo = false): Promise<void> {
  try { currentSettings = await saveSettings({ onboardingDone: true }); }
  catch { currentSettings = { ...currentSettings, onboardingDone: true }; }
  syncOnboardingVisibility();
  if (launchDemo) openDemo();
}

// Navigation tabs
el.tabCapture.addEventListener('click', () => setActiveTab('capture'));
el.tabActions.addEventListener('click', () => setActiveTab('actions'));
el.tabSettings.addEventListener('click', () => setActiveTab('settings'));

// Primary & secondary capture actions
el.primaryAction.addEventListener('click', () => void handlePrimaryClick());
el.secondaryScroll.addEventListener('click', () => {
  void runTabCommand(latestStatus?.autoScroll ? { type: 'XFI_SCROLL_STOP' } : { type: 'XFI_SCROLL_START', scrollRate: currentSettings.scrollRate });
});
el.secondaryExport.addEventListener('click', () => {
  const alreadySaved = confirmedXTab && hasSavedCurrentCapture(latestStatus);
  void runExport(confirmedXTab ? 'live' : 'recovery', alreadySaved);
});
el.secondaryStop.addEventListener('click', () => void runTabCommand({ type: 'XFI_STOP' }));
el.secondaryDemo.addEventListener('click', openDemo);
el.secondaryNew.addEventListener('click', () => void startCaptureFlow());
el.footerDemo.addEventListener('click', openDemo);
el.openDemoSettings.addEventListener('click', openDemo);
el.onboardingDemo.addEventListener('click', () => void markOnboardingDone(true));
el.onboardingDone.addEventListener('click', () => void markOnboardingDone(false));
el.onboardingSkip.addEventListener('click', () => void markOnboardingDone(false));

// Scroll speed live slider & presets
el.scrollRateSetting.addEventListener('input', () => void applyScrollRate(Number(el.scrollRateSetting.value), false));
el.scrollRateSetting.addEventListener('change', () => void applyScrollRate(Number(el.scrollRateSetting.value), true));
for (const btn of el.presetButtons) {
  btn.addEventListener('click', () => {
    const rate = Number(btn.dataset.rate);
    if (Number.isFinite(rate)) void applyScrollRate(rate, true);
  });
}

// Actions / ChatGPT review queue
el.copyTemplateBtn.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(CHATGPT_TEMPLATE_PROMPT);
    el.recFeedback.textContent = 'Copied ChatGPT template to clipboard.';
  } catch {
    el.recInput.value = CHATGPT_TEMPLATE_PROMPT;
    el.recInput.select();
    el.recFeedback.textContent = 'Template placed in the box—press Ctrl+C to copy.';
  }
});

function showRecommendationImportFeedback(request: number, message: string): void {
  if (request === recommendationImportRequest) el.recFeedback.textContent = message;
}

async function importRecText(raw: string, request: number, pasted = false): Promise<void> {
  const parsed = parseRecommendationsInput(raw);
  if (parsed.error) {
    showRecommendationImportFeedback(request, parsed.error);
    return;
  }
  try {
    const res = await mergeRecommendations(parsed.items);
    recItems = await getRecommendations();
    if (pasted && request === recommendationImportRequest && el.recInput.value === raw) el.recInput.value = '';
    showRecommendationImportFeedback(request, `Imported ${res.added} new item(s)${parsed.rejected ? ` (${parsed.rejected} skipped)` : ''}.`);
    renderRecommendations();
  } catch {
    showRecommendationImportFeedback(request, 'Could not save recommendations. Try importing the same JSON again.');
  }
}

el.recImportBtn.addEventListener('click', () => void importRecText(el.recInput.value, ++recommendationImportRequest, true));
el.recFileInput.addEventListener('change', async () => {
  const file = el.recFileInput.files?.[0];
  if (!file) return;
  const request = ++recommendationImportRequest;
  el.recFileInput.value = '';
  let raw: string;
  try { raw = await file.text(); }
  catch {
    showRecommendationImportFeedback(request, 'Could not read that file.');
    return;
  }
  await importRecText(raw, request);
});
for (const chip of el.recFilters) {
  chip.addEventListener('click', () => {
    recFilter = chip.dataset.filter || 'all';
    renderRecommendations();
  });
}
el.recClearDone.addEventListener('click', async () => {
  recItems = await clearRecommendations(true);
  renderRecommendations();
});
el.recClearAll.addEventListener('click', async () => {
  recItems = await clearRecommendations(false);
  el.recFeedback.textContent = 'Review queue cleared.';
  renderRecommendations();
});

// Settings
el.saveFeedsBtn.addEventListener('click', async () => {
  try {
    currentSettings = await saveSettings({
      xHandle: el.xHandleSetting.value,
      col1Label: el.col1LabelSetting.value,
      col1Url: el.col1UrlSetting.value,
      col2Label: el.col2LabelSetting.value,
      col2Url: el.col2UrlSetting.value,
    });
    el.xHandleSetting.value = currentSettings.xHandle;
    el.col1LabelSetting.value = currentSettings.col1Label;
    el.col2LabelSetting.value = currentSettings.col2Label;
    el.settingsFeedback.textContent = 'Feed buttons saved.';
    renderFeedsGrid();
  } catch (error) {
    el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save feeds.';
  }
});

el.saveFolder.addEventListener('click', async () => {
  try {
    currentSettings = await saveSettings({ exportSubfolder: el.exportSubfolder.value.trim() });
    el.exportSubfolder.value = currentSettings.exportSubfolder;
    el.settingsFeedback.textContent = `Saved. Exports go to Downloads/${currentSettings.exportSubfolder}.`;
  } catch (error) {
    el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save folder name.';
  }
});

el.autoScrollSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ autoScrollOnStart: el.autoScrollSetting.checked });
    el.settingsFeedback.textContent = currentSettings.autoScrollOnStart ? 'Auto-scroll enabled on Start.' : 'Manual scrolling only.';
    if (confirmedXTab && latestStatus?.state === 'CAPTURING') {
      await runTabCommand(currentSettings.autoScrollOnStart ? { type: 'XFI_SCROLL_START', scrollRate: currentSettings.scrollRate } : { type: 'XFI_SCROLL_STOP' });
    }
  } catch { el.settingsFeedback.textContent = 'Could not update auto-scroll preference.'; }
});

el.backgroundSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ backgroundCapture: el.backgroundSetting.checked });
    el.settingsFeedback.textContent = currentSettings.backgroundCapture ? 'Background capture allowed (background_scroll).' : 'Foreground-only capture restored.';
  } catch { el.settingsFeedback.textContent = 'Could not update background preference.'; }
});

el.refreshStartSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ refreshBeforeStart: el.refreshStartSetting.checked });
    el.settingsFeedback.textContent = currentSettings.refreshBeforeStart ? 'x.com will refresh before each new capture.' : 'Starts without refreshing.';
  } catch { el.settingsFeedback.textContent = 'Could not update refresh preference.'; }
});

el.continuousSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ continuousMode: el.continuousSetting.checked });
    el.settingsFeedback.textContent = currentSettings.continuousMode
      ? `Continuous mode on: auto-saves every ${currentSettings.batchSize} posts.`
      : 'Continuous mode off.';
  } catch { el.settingsFeedback.textContent = 'Could not update continuous mode.'; }
});

el.batchSizeSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ batchSize: Number(el.batchSizeSetting.value) });
    el.settingsFeedback.textContent = `Batch size set to ${currentSettings.batchSize} posts.`;
  } catch (error) { el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save batch size.'; }
});

el.durationSetting.addEventListener('change', async () => {
  try {
    const minutes = Number(el.durationSetting.value);
    currentSettings = await saveSettings({ durationMinutes: minutes });
    el.settingsFeedback.textContent = minutes > 0 ? `New captures stop after ${minutes} min.` : 'No custom duration limit (8h safety max).';
    renderView();
  } catch (error) { el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save duration.'; }
});

el.durationExportSetting.addEventListener('change', async () => {
  try { currentSettings = await saveSettings({ autoExportOnDuration: el.durationExportSetting.checked }); renderView(); }
  catch { el.settingsFeedback.textContent = 'Could not update auto-export preference.'; }
});

el.countdownStartBtn.addEventListener('click', async () => {
  const delayMinutes = Number(el.countdownMinutes.value);
  try {
    const reply = await browser.runtime.sendMessage({ type: 'XFI_SCHEDULE_SET', delayMinutes }) as { ok?: boolean; error?: string };
    if (!reply?.ok) throw new Error(reply?.error || 'SCHEDULE_FAILED');
    el.settingsFeedback.textContent = `Auto-start armed for ${delayMinutes} min from now.`;
    await refresh();
  } catch (error) { el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not arm countdown.'; }
});

el.scheduleCancelBtn.addEventListener('click', async () => {
  try {
    await browser.runtime.sendMessage({ type: 'XFI_SCHEDULE_CLEAR', which: 'all' });
    currentSettings = await saveSettings({ dailyScheduleEnabled: false });
    el.dailyEnabledSetting.checked = false;
    el.settingsFeedback.textContent = 'Scheduled timers cancelled.';
    await refresh();
  } catch { el.settingsFeedback.textContent = 'Could not cancel timer.'; }
});

async function updateDailySchedule(): Promise<void> {
  try {
    const reply = await browser.runtime.sendMessage({
      type: 'XFI_SCHEDULE_SET',
      dailyEnabled: el.dailyEnabledSetting.checked,
      dailyTime: el.dailyTimeSetting.value,
      openTabOnSchedule: el.dailyOpenTabSetting.checked,
    }) as { ok?: boolean; error?: string };
    if (!reply?.ok) throw new Error(reply?.error || 'SCHEDULE_FAILED');
    currentSettings = await getSettings();
    el.settingsFeedback.textContent = el.dailyEnabledSetting.checked ? `Daily capture scheduled for ${currentSettings.dailyScheduleTime}.` : 'Daily schedule off.';
    await refresh();
  } catch (error) { el.settingsFeedback.textContent = error instanceof Error ? error.message : 'Could not save schedule.'; }
}

el.dailyEnabledSetting.addEventListener('change', () => void updateDailySchedule());
el.dailyTimeSetting.addEventListener('change', () => void updateDailySchedule());
el.dailyOpenTabSetting.addEventListener('change', () => void updateDailySchedule());

el.badgeSetting.addEventListener('change', async () => {
  try {
    currentSettings = await saveSettings({ showPageBadge: el.badgeSetting.checked });
    el.settingsFeedback.textContent = currentSettings.showPageBadge ? 'Badge shown on x.com while active.' : 'On-page badge hidden.';
  } catch { el.settingsFeedback.textContent = 'Could not update badge preference.'; }
});

el.showIntro.addEventListener('click', async () => {
  try { currentSettings = await saveSettings({ onboardingDone: false }); }
  catch { currentSettings = { ...currentSettings, onboardingDone: false }; }
  syncOnboardingVisibility();
});

el.revokeAccess.addEventListener('click', async () => {
  if (latestStatus && ['CAPTURING', 'PAUSED', 'PAUSED_HIDDEN', 'ROLLING_OVER'].includes(latestStatus.state)) {
    el.settingsFeedback.textContent = 'Stop capturing before revoking x.com access.';
    return;
  }
  try {
    const removed = await browser.permissions.remove({ origins: [EXACT_PATTERN] });
    permissionGranted = !removed;
    permissionDenied = false;
    el.settingsFeedback.textContent = removed ? 'x.com access revoked.' : 'Browser kept x.com access.';
  } catch { el.settingsFeedback.textContent = 'Could not revoke access right now.'; }
  await refresh();
});

el.clearTrigger.addEventListener('click', () => { el.clearConfirm.hidden = false; el.clearCancel.focus(); });
el.clearCancel.addEventListener('click', () => { el.clearConfirm.hidden = true; el.clearTrigger.focus(); });
el.clearConfirmBtn.addEventListener('click', async () => {
  if (clearViewPending) return;
  clearViewPending = true;
  clearViewGeneration += 1;
  overview = null;
  latestStatus = null;
  lastExportFailure = null;
  lastExportedSignature = null;
  busy = true;
  el.clearCancel.disabled = true;
  el.clearConfirmBtn.disabled = true;
  el.clearConfirmBtn.textContent = 'Clearing…';
  el.clearConfirmFeedback.hidden = false;
  el.clearConfirmFeedback.textContent = 'Verifying that local capture data was cleared…';
  try {
    const result = await browser.runtime.sendMessage({ type: 'XFI_CLEAR_LOCAL_DATA' }) as { ok?: boolean; error?: string } | undefined;
    if (!result?.ok) throw new Error(result?.error || 'CLEAR_FAILED');
    lastExportFailure = null;
    lastExportedSignature = null;
    latestStatus = null;
    el.clearConfirm.hidden = true;
    el.clearConfirmFeedback.hidden = true;
    el.clearConfirmFeedback.textContent = '';
    el.clearConfirmBtn.textContent = 'Yes, clear data';
    setFeedback('Local capture data cleared. Exported files in Downloads remain on your device.', 'success');
    setActiveTab('capture');
  } catch (error) {
    el.clearConfirmFeedback.textContent = error instanceof Error && error.message === 'COLLECTOR_CLEAR_ACK_PENDING'
      ? 'One or more X tabs did not confirm the clear. Close or reload those tabs, then retry.'
      : 'Could not verify that local data was cleared. Please retry.';
    el.clearConfirmBtn.textContent = 'Retry clear';
  } finally {
    clearViewPending = false;
    el.clearCancel.disabled = false;
    el.clearConfirmBtn.disabled = false;
    if (!el.clearConfirm.hidden && activeSection === 'settings') el.clearConfirmBtn.focus();
    busy = false;
    await refresh();
  }
});

// Other open popups must also abandon pre-clear cached counts and results.
browser.storage?.onChanged?.addListener((changes, area) => {
  if (area !== 'local' || !(CAPTURE_CLEAR_KEY in changes)) return;
  try {
    const marker = parseCaptureClearState(changes[CAPTURE_CLEAR_KEY]?.newValue);
    if (marker.epoch < observedClearEpoch || (marker.epoch === observedClearEpoch &&
        marker.phase === 'clearing' && !durableClearPending && observedClearEpoch > 0)) return;
    const pending = marker.phase === 'clearing';
    if (marker.epoch === observedClearEpoch && pending === durableClearPending) return;
    observedClearEpoch = marker.epoch;
    durableClearPending = pending;
  } catch { durableClearPending = true; }
  clearViewGeneration += 1;
  overview = null;
  latestStatus = null;
  lastExportFailure = null;
  lastExportedSignature = null;
  if (!clearViewPending) {
    busy = false;
    renderView();
    void refresh();
  }
});

// Initialize
void getSettings()
  .then((settings) => {
    currentSettings = settings;
    settingsLoaded = true;
    el.autoScrollSetting.checked = settings.autoScrollOnStart;
    el.backgroundSetting.checked = settings.backgroundCapture;
    el.refreshStartSetting.checked = settings.refreshBeforeStart;
    el.continuousSetting.checked = settings.continuousMode;
    el.batchSizeSetting.value = String(settings.batchSize);
    el.durationSetting.value = String(settings.durationMinutes);
    el.durationExportSetting.checked = settings.autoExportOnDuration;
    el.dailyEnabledSetting.checked = settings.dailyScheduleEnabled;
    el.dailyTimeSetting.value = settings.dailyScheduleTime;
    el.dailyOpenTabSetting.checked = settings.openTabOnSchedule;
    el.xHandleSetting.value = settings.xHandle;
    el.col1LabelSetting.value = settings.col1Label;
    el.col1UrlSetting.value = settings.col1Url;
    el.col2LabelSetting.value = settings.col2Label;
    el.col2UrlSetting.value = settings.col2Url;
    el.scrollRateSetting.value = String(settings.scrollRate);
    syncPresetButtons(settings.scrollRate);
    el.exportSubfolder.value = settings.exportSubfolder;
    el.badgeSetting.checked = settings.showPageBadge;
    syncOnboardingVisibility();
    renderFeedsGrid();
  })
  .catch(() => {
    settingsLoaded = true;
    syncOnboardingVisibility();
    renderFeedsGrid();
  });

void getRecommendations()
  .then((items) => { recItems = items; renderRecommendations(); })
  .catch(() => { renderRecommendations(); });

void refresh();
const refreshTimer = window.setInterval(() => void refresh(), 1000);
window.addEventListener('pagehide', () => window.clearInterval(refreshTimer), { once: true });

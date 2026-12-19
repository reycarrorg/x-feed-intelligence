import { browser } from 'wxt/browser';
import { DEFAULT_CUSTOM_FEEDS, isAllowedXUrl, sanitizeHandle } from './feeds';
import { SCROLL_RATE, validScrollRate } from './paced-scroll';

const KEY = 'xfi_settings_v1';
const LEGACY_RATE_KEY = 'xfi_scroll_rate_v1';

export const BATCH_SIZE_OPTIONS = [50, 100, 250, 500, 1000, 1500] as const;

export interface XfiSettings {
  autoScrollOnStart: boolean;
  scrollRate: number;
  backgroundCapture: boolean;
  refreshBeforeStart: boolean;
  continuousMode: boolean;
  batchSize: number;
  durationMinutes: number; // 0 = no custom timer (uses 8-hour safety ceiling)
  autoExportOnDuration: boolean;
  dailyScheduleEnabled: boolean;
  dailyScheduleTime: string; // HH:MM (24h local time)
  openTabOnSchedule: boolean;
  exportSubfolder: string;
  showPageBadge: boolean;
  onboardingDone: boolean;
  xHandle: string;
  col1Label: string;
  col1Url: string;
  col2Label: string;
  col2Url: string;
}

export const DEFAULT_SETTINGS: XfiSettings = Object.freeze({
  autoScrollOnStart: true,
  scrollRate: SCROLL_RATE.default,
  backgroundCapture: false,
  refreshBeforeStart: false,
  continuousMode: false,
  batchSize: 500,
  durationMinutes: 0,
  autoExportOnDuration: true,
  dailyScheduleEnabled: false,
  dailyScheduleTime: '09:00',
  openTabOnSchedule: false,
  exportSubfolder: 'XFI',
  showPageBadge: true,
  onboardingDone: false,
  xHandle: DEFAULT_CUSTOM_FEEDS.xHandle,
  col1Label: DEFAULT_CUSTOM_FEEDS.col1Label,
  col1Url: DEFAULT_CUSTOM_FEEDS.col1Url,
  col2Label: DEFAULT_CUSTOM_FEEDS.col2Label,
  col2Url: DEFAULT_CUSTOM_FEEDS.col2Url,
});

export function validExportSubfolder(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(value) && value.trim() === value;
}

export function validDurationMinutes(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 480;
}

export function validScheduleTime(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function validBatchSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 10 && value <= 10_000;
}

export async function getSettings(): Promise<XfiSettings> {
  const rawMap = await browser.storage.local.get([KEY, LEGACY_RATE_KEY]);
  const raw = rawMap?.[KEY] as Partial<XfiSettings> | undefined;
  const legacyRate = rawMap?.[LEGACY_RATE_KEY];
  const scrollRate = validScrollRate(raw?.scrollRate)
    ? raw.scrollRate
    : validScrollRate(legacyRate)
      ? legacyRate
      : DEFAULT_SETTINGS.scrollRate;
  return {
    autoScrollOnStart: raw?.autoScrollOnStart === false ? false : DEFAULT_SETTINGS.autoScrollOnStart,
    scrollRate,
    backgroundCapture: raw?.backgroundCapture === true,
    refreshBeforeStart: raw?.refreshBeforeStart === true,
    continuousMode: raw?.continuousMode === true,
    batchSize: validBatchSize(raw?.batchSize) ? raw.batchSize : DEFAULT_SETTINGS.batchSize,
    durationMinutes: validDurationMinutes(raw?.durationMinutes) ? raw.durationMinutes : DEFAULT_SETTINGS.durationMinutes,
    autoExportOnDuration: raw?.autoExportOnDuration === false ? false : DEFAULT_SETTINGS.autoExportOnDuration,
    dailyScheduleEnabled: raw?.dailyScheduleEnabled === true,
    dailyScheduleTime: validScheduleTime(raw?.dailyScheduleTime) ? raw.dailyScheduleTime : DEFAULT_SETTINGS.dailyScheduleTime,
    openTabOnSchedule: raw?.openTabOnSchedule === true,
    exportSubfolder: typeof raw?.exportSubfolder === 'string' && validExportSubfolder(raw.exportSubfolder)
      ? raw.exportSubfolder : DEFAULT_SETTINGS.exportSubfolder,
    showPageBadge: raw?.showPageBadge === false ? false : DEFAULT_SETTINGS.showPageBadge,
    onboardingDone: raw?.onboardingDone === true,
    xHandle: typeof raw?.xHandle === 'string' ? sanitizeHandle(raw.xHandle) : DEFAULT_SETTINGS.xHandle,
    col1Label: typeof raw?.col1Label === 'string' && raw.col1Label.trim() ? raw.col1Label.trim().slice(0, 18) : DEFAULT_SETTINGS.col1Label,
    col1Url: typeof raw?.col1Url === 'string' && isAllowedXUrl(raw.col1Url) ? raw.col1Url : DEFAULT_SETTINGS.col1Url,
    col2Label: typeof raw?.col2Label === 'string' && raw.col2Label.trim() ? raw.col2Label.trim().slice(0, 18) : DEFAULT_SETTINGS.col2Label,
    col2Url: typeof raw?.col2Url === 'string' && isAllowedXUrl(raw.col2Url) ? raw.col2Url : DEFAULT_SETTINGS.col2Url,
  };
}

export async function saveSettings(patch: Partial<XfiSettings>): Promise<XfiSettings> {
  const current = await getSettings();
  const next: XfiSettings = {
    autoScrollOnStart: patch.autoScrollOnStart !== undefined ? patch.autoScrollOnStart : current.autoScrollOnStart,
    scrollRate: patch.scrollRate !== undefined ? patch.scrollRate : current.scrollRate,
    backgroundCapture: patch.backgroundCapture !== undefined ? patch.backgroundCapture : current.backgroundCapture,
    refreshBeforeStart: patch.refreshBeforeStart !== undefined ? patch.refreshBeforeStart : current.refreshBeforeStart,
    continuousMode: patch.continuousMode !== undefined ? patch.continuousMode : current.continuousMode,
    batchSize: patch.batchSize !== undefined ? patch.batchSize : current.batchSize,
    durationMinutes: patch.durationMinutes !== undefined ? patch.durationMinutes : current.durationMinutes,
    autoExportOnDuration: patch.autoExportOnDuration !== undefined ? patch.autoExportOnDuration : current.autoExportOnDuration,
    dailyScheduleEnabled: patch.dailyScheduleEnabled !== undefined ? patch.dailyScheduleEnabled : current.dailyScheduleEnabled,
    dailyScheduleTime: patch.dailyScheduleTime !== undefined ? patch.dailyScheduleTime : current.dailyScheduleTime,
    openTabOnSchedule: patch.openTabOnSchedule !== undefined ? patch.openTabOnSchedule : current.openTabOnSchedule,
    exportSubfolder: patch.exportSubfolder !== undefined ? patch.exportSubfolder : current.exportSubfolder,
    showPageBadge: patch.showPageBadge !== undefined ? patch.showPageBadge : current.showPageBadge,
    onboardingDone: patch.onboardingDone !== undefined ? patch.onboardingDone : current.onboardingDone,
    xHandle: patch.xHandle !== undefined ? sanitizeHandle(patch.xHandle) : current.xHandle,
    col1Label: patch.col1Label !== undefined ? (patch.col1Label.trim().slice(0, 18) || DEFAULT_SETTINGS.col1Label) : current.col1Label,
    col1Url: patch.col1Url !== undefined ? patch.col1Url.trim() : current.col1Url,
    col2Label: patch.col2Label !== undefined ? (patch.col2Label.trim().slice(0, 18) || DEFAULT_SETTINGS.col2Label) : current.col2Label,
    col2Url: patch.col2Url !== undefined ? patch.col2Url.trim() : current.col2Url,
  };
  if (!validExportSubfolder(next.exportSubfolder)) {
    throw new Error('Use one folder name (letters, numbers, spaces, _ or -; at most 40 characters).');
  }
  if (!validScrollRate(next.scrollRate)) {
    throw new Error(`Choose a scroll speed from ${SCROLL_RATE.min} to ${SCROLL_RATE.max} px/s.`);
  }
  if (!validBatchSize(next.batchSize)) {
    throw new Error('Choose a batch size between 10 and 10,000 posts.');
  }
  if (!validDurationMinutes(next.durationMinutes)) {
    throw new Error('Choose a duration from 0 (no limit) to 480 minutes.');
  }
  if (!validScheduleTime(next.dailyScheduleTime)) {
    throw new Error('Enter a valid 24-hour time like 09:00.');
  }
  if (!isAllowedXUrl(next.col1Url) || !isAllowedXUrl(next.col2Url)) {
    throw new Error('Custom column URLs must start with https://x.com/.');
  }
  await browser.storage.local.set({ [KEY]: next });
  return next;
}

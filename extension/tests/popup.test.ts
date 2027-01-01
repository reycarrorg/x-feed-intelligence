import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackgroundOverview, CollectorStatus } from '../lib/contracts';

const POPUP_HTML = readFileSync('entrypoints/popup/index.html', 'utf8');
const POPUP_BODY = POPUP_HTML.match(/<body>([\s\S]*)<script/i)![1]!;

const mocks = vi.hoisted(() => ({
  getLastFocused: vi.fn(),
  getCurrent: vi.fn(),
  query: vi.fn(),
  reload: vi.fn(),
  createTab: vi.fn(),
  updateTab: vi.fn(),
  sendMessage: vi.fn(),
  runtimeSend: vi.fn(),
  contains: vi.fn(),
  request: vi.fn(),
  remove: vi.fn(),
  localData: new Map<string, unknown>(),
  writeReviewQueue: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    windows: { getLastFocused: mocks.getLastFocused, getCurrent: mocks.getCurrent },
    tabs: { query: mocks.query, reload: mocks.reload, create: mocks.createTab, update: mocks.updateTab, sendMessage: mocks.sendMessage },
    runtime: { sendMessage: mocks.runtimeSend, getURL: (path: string) => `chrome-extension://test${path}` },
    permissions: { contains: mocks.contains, request: mocks.request, remove: mocks.remove },
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => mocks.localData.has(k)).map((k) => [k, mocks.localData.get(k)]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          if ('xfi_recommendations_v1' in values) await mocks.writeReviewQueue();
          for (const [k, v] of Object.entries(values)) mocks.localData.set(k, v);
        }),
      },
    },
  },
}));

const baseStatus: CollectorStatus = {
  state: 'ARMED',
  pendingState: null,
  pendingObservationCount: 0,
  pendingChanges: false,
  pendingPersistenceFailure: false,
  observationCount: 0,
  totalObservationCount: 0,
  repeatSightingCount: 0,
  partNumber: 1,
  organicCount: 0,
  promotedCount: 0,
  ambiguousCount: 0,
  reviewFlagCount: 0,
  hardStopCode: null,
  startedAt: null,
  lastSavedAt: null,
  elapsedSeconds: 0,
  durationLimitSeconds: 28_800,
  remainingSeconds: null,
  sessionId: null,
  autoScroll: false,
  backgroundCapture: false,
  scrollRate: 360,
  pauseReason: null,
  scrollPauseReason: null,
  localBackupFailed: false,
  networkRequests: 0,
  accountActions: 0,
};

const emptyOverview: BackgroundOverview = {
  lastExport: null,
  exportCount: 0,
  recovery: null,
  schedule: { oneShotAt: null, dailyEnabled: false, dailyTime: '09:00', nextDailyAt: null, lastNotice: null },
  storageMeta: { version: 2, installedAt: null, updatedAt: null, previousVersion: null },
};

const syntheticReviewJson = JSON.stringify({
  format: 'xfi_recommendations_v1',
  recommendations: [{ action: 'read', url: 'https://x.com/xfisyn_compat/status/9990000000000000013' }],
});

function chooseReviewFile(read: () => Promise<string>): void {
  const input = document.querySelector<HTMLInputElement>('#rec-file-input')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [{ text: read }] });
  input.dispatchEvent(new Event('change'));
}

let tick: () => void;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.clearAllMocks();
  mocks.localData.clear();
  mocks.writeReviewQueue.mockReset().mockResolvedValue(undefined);
  mocks.localData.set('xfi_settings_v1', { autoScrollOnStart: true, scrollRate: 360, exportSubfolder: 'XFI', showPageBadge: true, onboardingDone: true });
  vi.spyOn(window, 'setInterval').mockImplementation((handler) => {
    tick = handler as () => void;
    return 1 as unknown as ReturnType<typeof setInterval>;
  });
  document.body.innerHTML = POPUP_BODY;
  mocks.getLastFocused.mockResolvedValue({ id: 42, type: 'normal' });
  mocks.getCurrent.mockResolvedValue({ id: 99, type: 'popup' });
  mocks.query.mockResolvedValue([{ id: 7, url: 'https://x.com/home' }]);
  mocks.contains.mockResolvedValue(true);
  mocks.sendMessage.mockResolvedValue({ ok: true, status: baseStatus });
  mocks.runtimeSend.mockImplementation(async (msg: { type: string }) => {
    if (msg.type === 'XFI_GET_OVERVIEW') return emptyOverview;
    if (msg.type === 'XFI_CLEAR_LOCAL_DATA') return { ok: true };
    return { ok: true, sessionId: 's1', filename: 'xfi-capture-0001.json', observationCount: 2, sequence: 1, verifiedAt: new Date().toISOString() };
  });
});

describe('consumer popup experience', () => {
  it('distinguishes in-flight saves from failed writes and keeps the saved count exportable', async () => {
    const status: CollectorStatus = {
      ...baseStatus, state: 'CAPTURING', sessionId: 'quota-session', observationCount: 1, totalObservationCount: 1,
      pendingObservationCount: 1, pendingChanges: true,
    };
    mocks.sendMessage.mockResolvedValue({ ok: true, status });
    await import('../entrypoints/popup/main');
    const badge = document.querySelector<HTMLElement>('#pending-badge')!;
    await vi.waitFor(() => expect(badge.textContent).toBe('1 saving…'));
    expect(badge.hidden).toBe(false);

    status.pendingState = 'ERROR';
    status.pendingPersistenceFailure = true;
    tick();
    await vi.waitFor(() => expect(badge.textContent).toBe('1 unsaved'));
    expect(badge.hidden).toBe(false);
    expect(document.querySelector('#distinct-count')?.textContent).toBe('1');
    expect(document.querySelector('#primary-action')?.textContent).toBe('Export saved posts');

    status.state = 'ERROR';
    status.pendingState = null;
    status.pendingPersistenceFailure = false;
    status.pendingChanges = false;
    status.hardStopCode = 'RETENTION_FAILURE';
    tick();
    await vi.waitFor(() => expect(document.querySelector('#diagnostic-line')?.textContent).toContain('RETENTION_FAILURE'));
    expect(badge.textContent).toBe('1 unsaved');
    expect(document.querySelector('#distinct-count')?.textContent).toBe('1');
    expect(document.querySelector('#primary-action')?.textContent).toBe('Export saved posts');
  });

  it('does not show a saving badge for a failed state change without new posts', async () => {
    mocks.sendMessage.mockResolvedValue({ ok: true, status: {
      ...baseStatus, state: 'CAPTURING', pendingState: 'ERROR', pendingChanges: true, pendingPersistenceFailure: true,
    } });
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Needs attention'));
    expect(document.querySelector<HTMLElement>('#pending-badge')!.hidden).toBe(true);
  });

  it('shows skippable first-run onboarding and opens the offline demo without X permission', async () => {
    mocks.localData.set('xfi_settings_v1', { exportSubfolder: 'XFI', showPageBadge: true, onboardingDone: false });
    mocks.contains.mockResolvedValue(false);
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#onboarding')!.hasAttribute('hidden')).toBe(false));
    (document.querySelector('#onboarding-demo') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mocks.createTab).toHaveBeenCalledWith({ url: 'chrome-extension://test/demo.html' }));
    expect(document.querySelector('#onboarding')!.hasAttribute('hidden')).toBe(true);
    expect((mocks.localData.get('xfi_settings_v1') as { onboardingDone: boolean }).onboardingDone).toBe(true);
  });

  it('handles missing and denied x.com permission gracefully with zero collection', async () => {
    mocks.contains.mockResolvedValue(false);
    mocks.request.mockResolvedValueOnce(false);
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#primary-action')?.textContent).toBe('Grant x.com access'));
    expect(document.querySelector('#state-label')?.textContent).toBe('Ready');

    (document.querySelector('#primary-action') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Needs attention'));
    expect(document.querySelector('#primary-action')?.textContent).toBe('Try granting access again');
    expect(document.querySelector('#status-title')?.textContent).toContain('declined');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('distinguishes unsupported tab, un-reloaded X tab, and live connected X tab', async () => {
    mocks.query.mockResolvedValue([{ id: 8, url: 'https://example.org/news' }]);
    mocks.sendMessage.mockRejectedValue(new Error('no receiver'));
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#status-title')?.textContent).toContain('isn’t x.com'));
    expect(document.querySelector('#primary-action')?.textContent).toBe('Try offline demo');

    mocks.query.mockResolvedValue([{ id: 9, url: 'https://x.com/home' }]);
    tick();
    await vi.waitFor(() => expect(document.querySelector('#status-title')?.textContent).toContain('Reload this X tab'));
    expect(document.querySelector('#primary-action')?.textContent).toBe('Reload X tab');
  });

  it('flows through Start, distinct vs repeat counters, Pause, Stop, Export failure, and Retry export', async () => {
    let collectorState: CollectorStatus = { ...baseStatus };
    mocks.sendMessage.mockImplementation(async (_tabId: number, cmd: { type: string }) => {
      if (cmd.type === 'XFI_START') {
        collectorState = { ...collectorState, state: 'CAPTURING', sessionId: 'sess-1', lastSavedAt: new Date().toISOString() };
      } else if (cmd.type === 'XFI_PAUSE') {
        collectorState = { ...collectorState, state: 'PAUSED' };
      } else if (cmd.type === 'XFI_RESUME') {
        collectorState = { ...collectorState, state: 'CAPTURING' };
      } else if (cmd.type === 'XFI_STOP') {
        collectorState = { ...collectorState, state: 'STOPPED' };
      }
      return { ok: true, status: collectorState };
    });

    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#primary-action')?.textContent).toBe('Start capturing'));

    // Start
    (document.querySelector('#primary-action') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Capturing'));
    expect(mocks.sendMessage).toHaveBeenCalledWith(7, {
      type: 'XFI_START',
      clearEpoch: 0,
      autoScroll: true,
      scrollRate: 360,
      backgroundCapture: false,
      continuousMode: false,
      batchSize: 500,
      sourceSlug: 'fyp',
      durationMinutes: 0,
      autoExportOnDuration: true,
    });
    expect(document.querySelector('#primary-action')?.textContent).toBe('Pause');
    expect(document.querySelector('#speed-control')!.hasAttribute('hidden')).toBe(false);

    // Preset speed button updates scroll rate live and persists it.
    (document.querySelector('.preset-btn[data-rate="720"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalledWith(7, { type: 'XFI_SCROLL_RATE', scrollRate: 720 }));
    expect(document.querySelector('#scroll-rate-value')?.textContent).toBe('720 px/s');
    await vi.waitFor(() => expect((mocks.localData.get('xfi_settings_v1') as { scrollRate: number }).scrollRate).toBe(720));

    // Update counters with distinct vs repeat sightings + elapsed time -> Posts/min & auto-stop label
    collectorState = {
      ...collectorState,
      observationCount: 4,
      totalObservationCount: 4,
      repeatSightingCount: 3,
      elapsedSeconds: 30,
      durationLimitSeconds: 1800,
      remainingSeconds: 1770,
      organicCount: 3,
      promotedCount: 1,
      reviewFlagCount: 1,
    };
    tick();
    await vi.waitFor(() => expect(document.querySelector('#distinct-count')?.textContent).toBe('4'));
    expect(document.querySelector('#repeat-count')?.textContent).toBe('3');
    expect(document.querySelector('#ppm-count')?.textContent).toBe('8.0');
    expect(document.querySelector('#auto-stop-label')?.textContent).toContain('30 min');
    expect(document.querySelector('#timer-badge')?.textContent).toBe('Ends 29:30');
    expect(document.querySelector('#last-saved')?.textContent).not.toBe('Not saved yet');

    // Pause -> Resume -> Stop
    (document.querySelector('#primary-action') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Paused'));
    expect(document.querySelector('#primary-action')?.textContent).toBe('Resume');

    (document.querySelector('#secondary-stop') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Export ready'));
    expect(document.querySelector('#primary-action')?.textContent).toBe('Export JSON');

    // Export fails -> Needs attention + Retry export, NO success toast, data intact!
    mocks.runtimeSend.mockImplementationOnce(async () => ({ ok: false, error: 'DOWNLOAD_INTERRUPTED', retryable: true }));
    (document.querySelector('#primary-action') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#primary-action')?.textContent).toBe('Retry export'));
    expect(document.querySelector('#state-label')?.textContent).toBe('Needs attention');
    expect(document.querySelector('#distinct-count')?.textContent).toBe('4');
    expect(document.querySelector('#feedback')?.getAttribute('data-tone')).toBe('error');

    // Retry succeeds -> verified filename shown!
    mocks.runtimeSend.mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'XFI_GET_OVERVIEW') {
        return {
          ...emptyOverview,
          lastExport: { sessionId: 'sess-1', filename: 'xfi-capture-0001.json', sequence: 1, observationCount: 4, partNumber: 1, completedAt: new Date().toISOString() },
        };
      }
      return { ok: true, sessionId: 'sess-1', filename: 'xfi-capture-0001.json', sequence: 1, observationCount: 4, verifiedAt: new Date().toISOString() };
    });
    (document.querySelector('#primary-action') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector('#feedback')?.getAttribute('data-tone')).toBe('success'));
    expect(document.querySelector('#feedback')?.textContent).toContain('xfi-capture-0001.json');
    expect(document.querySelector('#last-export')?.textContent).toContain('xfi-capture-0001.json');
  });

  it('offers one-click export of a recovered capture on a non-X tab and confirms Clear local data', async () => {
    mocks.query.mockResolvedValue([{ id: 12, url: 'https://example.org/' }]);
    mocks.sendMessage.mockRejectedValue(new Error('not x'));
    mocks.runtimeSend.mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'XFI_GET_OVERVIEW') {
        return {
          ...emptyOverview,
          recovery: {
            sessionId: 'rec-1',
            state: 'STOPPED',
            observationCount: 5,
            totalObservationCount: 5,
            repeatSightingCount: 2,
            organicCount: 4,
            promotedCount: 1,
            ambiguousCount: 0,
            reviewFlagCount: 0,
            partNumber: 1,
            startedAt: new Date().toISOString(),
            lastSavedAt: new Date().toISOString(),
            hardStopCode: null,
            tabId: 7,
            localBackupFailed: false,
            exportVerified: null,
          },
        };
      }
      if (msg.type === 'XFI_CLEAR_LOCAL_DATA') return { ok: true };
      return { ok: true, sessionId: 'rec-1', filename: 'xfi-capture-0003.json', observationCount: 5, sequence: 3, verifiedAt: new Date().toISOString() };
    });

    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#state-label')?.textContent).toBe('Export ready'));
    expect(document.querySelector('#distinct-count')?.textContent).toBe('5');
    expect(document.querySelector('#repeat-count')?.textContent).toBe('2');

    // Open Settings tab -> Clear local data confirmation flow
    (document.querySelector('#tab-settings') as HTMLButtonElement).click();
    (document.querySelector('#clear-data-trigger') as HTMLButtonElement).click();
    expect(document.querySelector('#clear-confirm')!.hasAttribute('hidden')).toBe(false);
    expect(document.querySelector('#clear-confirm-text')?.textContent).toContain('Downloads folder stay on your device');

    // Cancel keeps data intact
    (document.querySelector('#clear-cancel') as HTMLButtonElement).click();
    expect(mocks.runtimeSend).not.toHaveBeenCalledWith({ type: 'XFI_CLEAR_LOCAL_DATA' });

    // Confirm clears data
    (document.querySelector('#clear-data-trigger') as HTMLButtonElement).click();
    (document.querySelector('#clear-confirm-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mocks.runtimeSend).toHaveBeenCalledWith({ type: 'XFI_CLEAR_LOCAL_DATA' }));
    expect(document.querySelector('#feedback')?.textContent).toContain('Downloads remain on your device');
  });

  it('shows missing Clear acknowledgments beside Retry in the visible Settings dialog', async () => {
    let clears = 0;
    mocks.runtimeSend.mockImplementation(async ({ type }: { type: string }) => {
      if (type === 'XFI_GET_OVERVIEW') return emptyOverview;
      if (type === 'XFI_CLEAR_LOCAL_DATA') {
        return ++clears === 1 ? { ok: false, error: 'COLLECTOR_CLEAR_ACK_PENDING' } : { ok: true };
      }
      return undefined;
    });
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelector('#tab-bar')?.hasAttribute('hidden')).toBe(false));
    (document.querySelector('#tab-settings') as HTMLButtonElement).click();
    (document.querySelector('#clear-data-trigger') as HTMLButtonElement).click();
    const confirm = document.querySelector<HTMLButtonElement>('#clear-confirm-btn')!;
    const notice = document.querySelector('#clear-confirm-feedback')!;
    confirm.click();
    await vi.waitFor(() => expect(confirm.textContent).toBe('Retry clear'));
    expect(notice.textContent).toContain('Close or reload those tabs, then retry');
    expect(notice.closest('[hidden]')).toBeNull();
    expect(document.activeElement).toBe(confirm);
    confirm.click();
    await vi.waitFor(() => expect(document.querySelector('#feedback')?.textContent).toContain('Downloads remain'));
    expect(notice.closest('[hidden]')).not.toBeNull();
    expect(confirm.textContent).toBe('Yes, clear data');
  });

  it('keeps the malformed file error when an earlier valid paste finishes saving', async () => {
    await import('../entrypoints/popup/main');
    document.querySelector<HTMLButtonElement>('#tab-actions')!.click();
    const input = document.querySelector<HTMLTextAreaElement>('#rec-input')!;
    const feedback = document.querySelector<HTMLElement>('#rec-feedback')!;
    let resumeWrite!: () => void;
    const pendingWrite = new Promise<void>((resolve) => { resumeWrite = resolve; });
    mocks.writeReviewQueue.mockImplementationOnce(() => pendingWrite);
    input.value = syntheticReviewJson;
    document.querySelector<HTMLButtonElement>('#rec-import-btn')!.click();
    const parseError = 'Could not parse JSON. Paste the JSON block returned by ChatGPT.';
    try {
      await vi.waitFor(() => expect(mocks.writeReviewQueue).toHaveBeenCalledOnce());
      chooseReviewFile(async () => '{"format":"xfi_recommendations_v1",');
      await vi.waitFor(() => expect(feedback.textContent).toBe(parseError));
      input.value = 'A newer draft';
    } finally {
      resumeWrite();
    }
    await vi.waitFor(() => expect(document.querySelectorAll('#rec-list .rec-card')).toHaveLength(1));
    expect(feedback.textContent).toBe(parseError);
    expect(input.value).toBe('A newer draft');
    expect(mocks.createTab).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('distinguishes a recommendation save failure from a read failure and retries the file', async () => {
    await import('../entrypoints/popup/main');
    document.querySelector<HTMLButtonElement>('#tab-actions')!.click();
    const feedback = document.querySelector<HTMLElement>('#rec-feedback')!;
    chooseReviewFile(async () => { throw Error('Synthetic file read failure'); });
    await vi.waitFor(() => expect(feedback.textContent).toBe('Could not read that file.'));

    mocks.writeReviewQueue.mockRejectedValueOnce(Error('Synthetic queue storage failure'));
    chooseReviewFile(async () => syntheticReviewJson);
    await vi.waitFor(() => expect(mocks.writeReviewQueue).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(feedback.textContent).toBe('Could not save recommendations. Try importing the same JSON again.'));
    expect(mocks.localData.has('xfi_recommendations_v1')).toBe(false);

    chooseReviewFile(async () => syntheticReviewJson);
    await vi.waitFor(() => expect(feedback.textContent).toBe('Imported 1 new item(s).'));
    expect(document.querySelector('#rec-list .rec-card')?.getAttribute('data-status')).toBe('pending');
    expect(mocks.createTab).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('switches across Quick feeds and imports, filters, and reviews ChatGPT recommendations in Actions', async () => {
    await import('../entrypoints/popup/main');
    await vi.waitFor(() => expect(document.querySelectorAll('#feeds-grid .feed-btn')).toHaveLength(6));
    (document.querySelector('#feeds-grid .feed-btn[data-slug="ai"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(mocks.updateTab).toHaveBeenCalledWith(7, { url: 'https://x.com/search?q=AI&src=typed_query&f=live' }));

    (document.querySelector('#tab-actions') as HTMLButtonElement).click();
    expect(document.querySelector('#panel-actions')!.hasAttribute('hidden')).toBe(false);

    const payload = JSON.stringify({
      format: 'xfi_recommendations_v1',
      recommendations: [
        { action: 'follow', handle: 'ai_builder', url: 'https://x.com/ai_builder', reason: 'Strong eval benchmarks', priority: 'high' },
        { action: 'mute', handle: 'spam_acct', url: 'https://x.com/spam_acct', reason: 'Repetitive engagement bait', priority: 'low' },
      ],
    });
    (document.querySelector('#rec-input') as HTMLTextAreaElement).value = payload;
    (document.querySelector('#rec-import-btn') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelectorAll('#rec-list .rec-card')).toHaveLength(2));
    expect(document.querySelector('#actions-count-pill')?.textContent).toBe('2');

    // Filter to Follow only
    (document.querySelector('.filter-chip[data-filter="follow"]') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#rec-list .rec-card')).toHaveLength(1);

    // Mark Done -> pending count updates to 1
    const buttons = Array.from(document.querySelectorAll('#rec-list .rec-card button')) as HTMLButtonElement[];
    buttons.find((b) => b.textContent === 'Done')!.click();
    await vi.waitFor(() => expect(document.querySelector('#actions-count-pill')?.textContent).toBe('1'));

    vi.resetModules();
    document.body.innerHTML = POPUP_BODY;
    await import('../entrypoints/popup/main');
    document.querySelector<HTMLButtonElement>('#tab-actions')!.click();
    await vi.waitFor(() => expect(document.querySelectorAll('#rec-list .rec-card[data-status="done"]')).toHaveLength(1));
    chooseReviewFile(async () => payload);
    await vi.waitFor(() => expect(document.querySelector('#rec-feedback')?.textContent).toBe('Imported 0 new item(s).'));
    expect(document.querySelectorAll('#rec-list .rec-card')).toHaveLength(2);
    expect(document.querySelectorAll('#rec-list .rec-card[data-status="done"]')).toHaveLength(1);
  });
});

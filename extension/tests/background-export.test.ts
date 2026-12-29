import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  messageListener: null as null | ((message: unknown, sender: { id?: string; tab?: unknown; url?: string }) => Promise<unknown> | undefined),
  changedListener: null as null | ((delta: { id: number; state?: { current: string } }) => void),
  installedListener: null as null | ((details: { reason: string; previousVersion?: string }) => void),
  alarmListener: null as null | ((alarm: { name: string }) => void),
  alarmCreate: vi.fn(async () => undefined),
  alarmClear: vi.fn(async () => true),
  tabReload: vi.fn(async () => undefined),
  tabQuery: vi.fn(async () => [] as Array<{ id: number; active?: boolean }>),
  permContains: vi.fn(async () => false),
  sendTab: vi.fn(),
  download: vi.fn(),
  search: vi.fn(),
  localData: new Map<string, unknown>(),
  sessionData: new Map<string, unknown>(),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    runtime: {
      id: 'test-extension',
      getURL: (path: string) => `moz-extension://test${path}`,
      onMessage: { addListener: (listener: typeof mocks.messageListener) => { mocks.messageListener = listener; } },
      onInstalled: { addListener: (listener: typeof mocks.installedListener) => { mocks.installedListener = listener; } },
    },
    tabs: { sendMessage: mocks.sendTab, reload: mocks.tabReload, query: mocks.tabQuery, onRemoved: { addListener: vi.fn() } },
    permissions: { contains: mocks.permContains },
    alarms: {
      create: mocks.alarmCreate,
      clear: mocks.alarmClear,
      onAlarm: { addListener: (listener: typeof mocks.alarmListener) => { mocks.alarmListener = listener; } },
    },
    downloads: {
      download: mocks.download,
      search: mocks.search,
      removeFile: vi.fn(),
      onChanged: { addListener: (listener: typeof mocks.changedListener) => { mocks.changedListener = listener; } },
    },
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => mocks.localData.has(k)).map((k) => [k, mocks.localData.get(k)]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(values)) mocks.localData.set(k, v);
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) mocks.localData.delete(k);
        }),
      },
      session: {
        get: vi.fn(async (keys: string | string[] | null) => {
          if (keys === null) return Object.fromEntries(mocks.sessionData.entries());
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => mocks.sessionData.has(k)).map((k) => [k, mocks.sessionData.get(k)]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(values)) mocks.sessionData.set(k, v);
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) mocks.sessionData.delete(k);
        }),
      },
    },
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.localData.clear();
  mocks.sessionData.clear();
  mocks.localData.set('xfi_owned_exports_v1', { nextSequence: 1, items: [] });
  vi.stubGlobal('defineBackground', (main: () => void) => { main(); return main; });
  mocks.search.mockResolvedValue([]);
  mocks.download.mockResolvedValue(101);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:moz-extension://test/export') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

function seedExportableTab(sessionId: string, state: 'STOPPED' | 'ROLLING_OVER' = 'STOPPED'): void {
  mocks.sessionData.set('xfi_tab_session_v1_7', { revision: 2, sessionId, state, observations: [{}], events: [] });
  mocks.sessionData.set('xfi_tab_session_v1_owner_7', { clientId: 'client', documentStartedAt: 123 });
}

describe('background-owned verified export and recovery', () => {
  it('waits for browser download completion before replying ok and releasing its blob URL', async () => {
    const json = '{"observations":[]}';
    mocks.sendTab.mockImplementation(async (_tabId: number, command: { type: string }) => {
      if (command.type === 'XFI_EXPORT') {
        return {
          ok: true,
          status: { state: 'STOPPED', observationCount: 1, partNumber: 1, sourceSlug: 'fyp' },
          export: { id: 'snapshot', sessionId: 'session-1', chunkCount: 1, totalBytes: json.length },
        };
      }
      if (command.type === 'XFI_EXPORT_CHUNK') return { ok: true, chunk: json };
      return { ok: true };
    });
    seedExportableTab('session-1');
    let downloadState = 'in_progress';
    mocks.search.mockImplementation(async () => [{
      id: 101,
      url: 'blob:moz-extension://test/export',
      filename: downloadState === 'complete' ? '/Downloads/XFI/xfi-fyp-2026-12-19_02-00-0001.json' : '',
      state: downloadState,
    }]);
    await import('../entrypoints/background');
    let settled = false;
    const promise = mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'test-extension', url: 'moz-extension://test/popup.html' })!
      .then((res) => { settled = true; return res; });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(settled).toBe(false);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    downloadState = 'complete';
    mocks.changedListener!({ id: 101, state: { current: 'complete' } });
    const reply = await promise as { ok: boolean; sessionId: string; filename: string; sequence: number; observationCount: number };
    expect(reply).toMatchObject({
      ok: true,
      sessionId: 'session-1',
      sequence: 1,
      observationCount: 1,
    });
    expect(reply.filename).toMatch(/^xfi-fyp-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-0001\.json$/);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:moz-extension://test/export');
    expect(mocks.sendTab).toHaveBeenCalledWith(7, { type: 'XFI_EXPORT_RELEASE', exportId: 'snapshot' });
  });

  it('returns retryable error when download is interrupted and allows clean retry', async () => {
    const json = '{"observations":[1]}';
    mocks.sendTab.mockImplementation(async (_tabId: number, command: { type: string }) => {
      if (command.type === 'XFI_EXPORT') {
        return {
          ok: true,
          status: { state: 'STOPPED', observationCount: 1, partNumber: 1 },
          export: { id: 'snapshot', sessionId: 'session-retry', chunkCount: 1, totalBytes: json.length },
        };
      }
      if (command.type === 'XFI_EXPORT_CHUNK') return { ok: true, chunk: json };
      return { ok: true };
    });
    seedExportableTab('session-retry');
    mocks.search.mockResolvedValueOnce([{ id: 101, url: 'blob:moz-extension://test/export', filename: '', state: 'interrupted' }]);
    await import('../entrypoints/background');

    const first = await mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'test-extension', url: 'moz-extension://test/popup.html' });
    expect(first).toEqual({ ok: false, error: 'DOWNLOAD_INTERRUPTED', retryable: true });

    mocks.download.mockResolvedValueOnce(102);
    mocks.search.mockResolvedValue([{ id: 102, url: 'blob:moz-extension://test/export', filename: '/Downloads/XFI/xfi-capture-2026-12-19_02-00-0002.json', state: 'complete' }]);
    const retry = await mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'test-extension', url: 'moz-extension://test/popup.html' }) as { ok: boolean; filename: string; sequence: number };
    expect(retry).toMatchObject({ ok: true, sequence: 2 });
    expect(retry.filename).toMatch(/^xfi-capture-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-0002\.json$/);

    // Re-running on the exact same frozen session returns the already-verified file without downloading a duplicate.
    const dup = await mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'test-extension', url: 'moz-extension://test/popup.html' });
    expect(dup).toMatchObject({ ok: true, alreadyExported: true, filename: retry.filename });
    expect(mocks.download).toHaveBeenCalledTimes(2);
  });

  it('rejects privileged messages from content scripts or other extensions', async () => {
    await import('../entrypoints/background');
    expect(mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'test-extension', tab: { id: 7 }, url: 'https://x.com' })).toBeUndefined();
    expect(mocks.messageListener!({ type: 'XFI_CLEAR_LOCAL_DATA' }, { id: 'test-extension', tab: { id: 7 }, url: 'https://x.com' })).toBeUndefined();
    expect(mocks.messageListener!({ type: 'XFI_SAVE_EXPORT', tabId: 7 }, { id: 'other-extension', url: 'moz-extension://test/popup.html' })).toBeUndefined();
    expect(mocks.download).not.toHaveBeenCalled();
  });

  it('verifies a continuous part completed before acknowledging the next part', async () => {
    const json = '{"observations":[1]}';
    mocks.sendTab.mockImplementation(async (_tabId: number, command: { type: string }) => {
      if (command.type === 'XFI_EXPORT') {
        return {
          ok: true,
          status: { state: 'ROLLING_OVER', observationCount: 1, partNumber: 1 },
          export: { id: 'snapshot', sessionId: 'session', chunkCount: 1, totalBytes: json.length },
        };
      }
      if (command.type === 'XFI_EXPORT_CHUNK') return { ok: true, chunk: json };
      return { ok: true };
    });
    seedExportableTab('session', 'ROLLING_OVER');
    mocks.search.mockResolvedValue([{ id: 101, url: 'blob:moz-extension://test/export', filename: '/Downloads/XFI/xfi-capture-2026-12-19_02-00-0001.json', state: 'complete' }]);
    await import('../entrypoints/background');
    const reply = await mocks.messageListener!({ type: 'XFI_AUTO_SAVE_EXPORT', clientId: 'client', sessionId: 'session' }, { id: 'test-extension', tab: { id: 7 }, url: 'https://x.com/home' }) as { ok: boolean; sessionId: string; filename: string; sequence: number };
    expect(reply).toMatchObject({ ok: true, sessionId: 'session', sequence: 1 });
    expect(reply.filename).toMatch(/^xfi-capture-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-0001\.json$/);
    expect(mocks.sendTab).toHaveBeenCalledWith(7, { type: 'XFI_ROLLOVER_COMPLETE', sessionId: 'session' });
    expect((mocks.localData.get('xfi_owned_exports_v1') as { items: unknown[] }).items).toMatchObject([{ state: 'complete', continuousPart: true }]);
  });

  it('preserves existing captures and settings on extension update and exports recovered sessions', async () => {
    mocks.localData.set('xfi_settings_v1', { exportSubfolder: 'Kept', showPageBadge: false, onboardingDone: true });
    mocks.localData.set('xfi_recovery_session_v1', {
      tabId: 5,
      snapshot: {
        revision: 3,
        sessionId: 'recovered-1',
        state: 'STOPPED',
        startedAt: Date.now() - 2000,
        stoppedAt: Date.now() - 1000,
        stopCode: null,
        ambiguousCount: 0,
        promotionCounts: { organic: 1, promoted: 0, ambiguous: 0 },
        observationBytes: 200,
        repeatSightingCount: 2,
        events: [{ event_code: 'SESSION_STARTED', at: '2026-12-01T00:00:00.000Z', safe_detail_code: null }],
        observations: [{
          observation_id: 'recovered-1-observation-000',
          session_id: 'recovered-1',
          appearance_index: 0,
          top_level: true,
          visibility_ratio: 1,
          document_visible: true,
          platform_post_id: '9001',
          canonical_permalink: 'https://x.com/example/status/9001',
          visible_text: 'Recovered post text after browser restart.',
          authors: [{ local_author_id: 'author-example', platform_author_id: null, display_name: 'Example', handle: 'example', role: 'original', identity_confidence: 0.95, uncertainty_codes: [] }],
          relationships: [],
          media: [],
          promotion: { status: 'organic', evidence: ['none'], confidence: 0.8 },
          provenance: [{ provenance_id: 'p1', modality: 'live_dom', collector_version: 'v', parser_or_ocr_version: 'p', field: 'visible_card', observed_at: '2026-12-01T00:00:00.000Z', video_time_ms: null, crop_xywh: null, confidence: 0.9 }],
          uncertainty: [],
          input_location: { viewport_time_ms: 100, video_time_ms: null, crop_xywh: null },
          preview_grade: 'C',
          preview_reasons: ['requires local analysis'],
        }],
      },
    });
    await import('../entrypoints/background');
    mocks.installedListener!({ reason: 'update', previousVersion: '0.6.0' });
    await vi.waitFor(() => expect(mocks.localData.get('xfi_storage_meta_v1')).toMatchObject({ previousVersion: '0.6.0' }));
    expect(mocks.localData.get('xfi_settings_v1')).toEqual({ exportSubfolder: 'Kept', showPageBadge: false, onboardingDone: true });
    expect(mocks.localData.get('xfi_recovery_session_v1')).toBeTruthy();

    mocks.search.mockResolvedValue([{ id: 101, url: 'blob:moz-extension://test/export', filename: '/Downloads/Kept/xfi-capture-2026-12-19_02-00-0001.json', state: 'complete' }]);
    const exported = await mocks.messageListener!({ type: 'XFI_EXPORT_SAVED_SESSION' }, { id: 'test-extension', url: 'moz-extension://test/popup.html' }) as { ok: boolean; sessionId: string; filename: string; observationCount: number };
    expect(exported).toMatchObject({ ok: true, sessionId: 'recovered-1', observationCount: 1 });
    expect(exported.filename).toMatch(/^xfi-capture-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-0001\.json$/);

    // Clearing local data clears in-browser capture & session records while keeping settings and sequence ledger.
    mocks.sessionData.set('xfi_tab_session_v1_5', { revision: 3 });
    const cleared = await mocks.messageListener!({ type: 'XFI_CLEAR_LOCAL_DATA' }, { id: 'test-extension', url: 'moz-extension://test/popup.html' });
    expect(cleared).toEqual({ ok: true });
    expect(mocks.localData.has('xfi_recovery_session_v1')).toBe(false);
    expect(mocks.sessionData.has('xfi_tab_session_v1_5')).toBe(false);
    expect(mocks.localData.get('xfi_settings_v1')).toEqual({ exportSubfolder: 'Kept', showPageBadge: false, onboardingDone: true });
    expect((mocks.localData.get('xfi_owned_exports_v1') as { nextSequence: number }).nextSequence).toBe(2);
  });

  it('arms refresh-before-start, consumes it once, and manages countdown/daily alarms safely', async () => {
    await import('../entrypoints/background');
    const armed = await mocks.messageListener!(
      { type: 'XFI_ARM_REFRESH_START', tabId: 7, options: { autoScroll: true, scrollRate: 500, durationMinutes: 15 } },
      { id: 'test-extension', url: 'moz-extension://test/popup.html' },
    );
    expect(armed).toEqual({ ok: true });
    expect(mocks.tabReload).toHaveBeenCalledWith(7);

    const firstRead = await mocks.messageListener!(
      { type: 'XFI_CONSUME_PENDING_START', documentStartedAt: Date.now() },
      { id: 'test-extension', tab: { id: 7 }, url: 'https://x.com/home' },
    );
    expect(firstRead).toMatchObject({ start: true, options: { autoScroll: true, scrollRate: 500, durationMinutes: 15 } });
    const secondRead = await mocks.messageListener!(
      { type: 'XFI_CONSUME_PENDING_START', documentStartedAt: Date.now() },
      { id: 'test-extension', tab: { id: 7 }, url: 'https://x.com/home' },
    );
    expect(secondRead).toEqual({ start: false });

    const scheduled = await mocks.messageListener!(
      { type: 'XFI_SCHEDULE_SET', delayMinutes: 5, dailyEnabled: true, dailyTime: '08:30' },
      { id: 'test-extension', url: 'moz-extension://test/popup.html' },
    );
    expect(scheduled).toMatchObject({ ok: true, schedule: { dailyEnabled: true, dailyTime: '08:30' } });
    expect(mocks.alarmCreate).toHaveBeenCalledWith('xfi_oneshot_start', expect.any(Object));
    expect(mocks.alarmCreate).toHaveBeenCalledWith('xfi_daily_schedule', expect.objectContaining({ periodInMinutes: 1440 }));

    // Alarm skips cleanly when x.com permission is off.
    mocks.permContains.mockResolvedValueOnce(false);
    mocks.alarmListener!({ name: 'xfi_oneshot_start' });
    await vi.waitFor(() => expect((mocks.localData.get('xfi_schedule_meta_v1') as { lastNotice?: string } | undefined)?.lastNotice).toContain('x.com access is off'));
  });
});

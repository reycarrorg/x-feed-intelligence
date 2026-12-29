import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));

vi.mock('wxt/browser', () => ({ browser: { storage: { local: { get: mocks.get, set: mocks.set } } } }));

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.get.mockResolvedValue({});
  mocks.set.mockResolvedValue(undefined);
});

describe('saved extension settings', () => {
  it('defaults to manual scrolling (360 px/s when enabled), continuous off, background off, timers off, XFI folder, badge on', async () => {
    const { DEFAULT_SETTINGS, getSettings } = await import('../lib/settings');
    expect(DEFAULT_SETTINGS).toEqual({
      autoScrollOnStart: false,
      scrollRate: 360,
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
      xHandle: '',
      col1Label: 'AI',
      col1Url: 'https://x.com/search?q=AI&src=typed_query&f=live',
      col2Label: 'Education',
      col2Url: 'https://x.com/search?q=education+OR+learning&src=typed_query&f=live',
    });
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('starts assisted scrolling only for an explicit saved boolean true', async () => {
    const { getSettings } = await import('../lib/settings');
    for (const value of [undefined, null, false, 'true', 'false', 1, {}, true]) {
      mocks.get.mockResolvedValue({ xfi_settings_v1: { autoScrollOnStart: value } });
      expect((await getSettings()).autoScrollOnStart).toBe(value === true);
    }
  });

  it('migrates legacy scroll rate and falls back safely for unsafe folder, duration, time, batch size, and URLs', async () => {
    mocks.get.mockResolvedValue({
      xfi_settings_v1: {
        autoScrollOnStart: false,
        exportSubfolder: '../Desktop',
        durationMinutes: 9999,
        dailyScheduleTime: '25:99',
        batchSize: 2,
        xHandle: '@bad!handle',
        col1Url: 'https://evil.example/ai',
      },
      xfi_scroll_rate_v1: 600,
    });
    const { getSettings, DEFAULT_SETTINGS } = await import('../lib/settings');
    expect(await getSettings()).toMatchObject({
      autoScrollOnStart: false,
      scrollRate: 600,
      exportSubfolder: 'XFI',
      durationMinutes: 0,
      dailyScheduleTime: '09:00',
      backgroundCapture: false,
      continuousMode: false,
      batchSize: 500,
      xHandle: '',
      col1Url: DEFAULT_SETTINGS.col1Url,
    });
  });

  it('preserves valid folder names from older versions when patching another setting', async () => {
    mocks.get.mockResolvedValue({
      xfi_settings_v1: { autoScrollOnStart: true, exportSubfolder: 'SavedResearch' },
    });
    const { saveSettings } = await import('../lib/settings');
    const saved = await saveSettings({ onboardingDone: true, backgroundCapture: true, durationMinutes: 30, continuousMode: true, batchSize: 250 });
    expect(saved).toMatchObject({
      autoScrollOnStart: true,
      exportSubfolder: 'SavedResearch',
      onboardingDone: true,
      backgroundCapture: true,
      durationMinutes: 30,
      continuousMode: true,
      batchSize: 250,
    });
    expect(mocks.set).toHaveBeenCalledWith({ xfi_settings_v1: saved });
  });

  it('validates folder path, scroll speed, duration range, batch size, 24h schedule time, and x.com custom URLs', async () => {
    const { saveSettings } = await import('../lib/settings');
    await saveSettings({
      exportSubfolder: 'XFI Exports',
      scrollRate: 520,
      durationMinutes: 45,
      dailyScheduleTime: '07:30',
      batchSize: 1000,
      xHandle: '@builder_dev',
      col1Label: 'Systems',
      col1Url: 'https://x.com/i/lists/12345',
    });
    await expect(saveSettings({ exportSubfolder: 'folder/subfolder' })).rejects.toThrow();
    await expect(saveSettings({ scrollRate: 10 })).rejects.toThrow();
    await expect(saveSettings({ durationMinutes: 600 })).rejects.toThrow();
    await expect(saveSettings({ dailyScheduleTime: '9am' })).rejects.toThrow();
    await expect(saveSettings({ batchSize: 5 })).rejects.toThrow();
    await expect(saveSettings({ col1Url: 'https://example.org/list' })).rejects.toThrow();
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ledger: {
    nextSequence: 1,
    items: [] as Array<{ id: number; sequence: number; url: string; filename: string | null; state: string; continuousPart?: true }>,
  },
  downloads: new Map<number, { id: number; url: string; filename: string; state: string }>(),
  download: vi.fn(),
  removeFile: vi.fn(),
}));

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: {
        get: vi.fn(async () => ({ xfi_owned_exports_v1: mocks.ledger })),
        set: vi.fn(async (value: { xfi_owned_exports_v1: typeof mocks.ledger }) => { mocks.ledger = value.xfi_owned_exports_v1; }),
      },
    },
    downloads: {
      download: mocks.download,
      search: vi.fn(async ({ id }: { id: number }) => mocks.downloads.has(id) ? [mocks.downloads.get(id)] : []),
      removeFile: mocks.removeFile,
    },
  },
}));

beforeEach(() => {
  mocks.ledger = { nextSequence: 1, items: [] };
  mocks.downloads.clear();
  mocks.download.mockReset();
  mocks.removeFile.mockReset().mockResolvedValue(undefined);
});

describe('owned export ledger (never deletes user files)', () => {
  it('uses a relative configured subfolder, source label, hour-minute stamp, and disables Save As', async () => {
    const { startOwnedExport } = await import('../lib/export-retention');
    mocks.download.mockResolvedValueOnce(90);
    await startOwnedExport('blob:extension/manual', false, 'ai');
    expect(mocks.download).toHaveBeenCalledWith({
      url: 'blob:extension/manual',
      filename: expect.stringMatching(/^XFI\/xfi-ai-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-0001\.json$/),
      saveAs: false,
      conflictAction: 'uniquify',
    });
  });

  it('never deletes completed export files even past ten saves', async () => {
    const { startOwnedExport, reconcileOwnedExports, getExportCount } = await import('../lib/export-retention');
    for (let sequence = 1; sequence <= 15; sequence += 1) {
      const id = 100 + sequence;
      const url = `blob:extension/${sequence}`;
      mocks.download.mockResolvedValueOnce(id);
      const started = await startOwnedExport(url, false, 'fyp');
      mocks.downloads.set(id, {
        id,
        url,
        filename: `/Downloads/XFI/${started.filename}`,
        state: 'complete',
      });
    }
    const result = await reconcileOwnedExports();
    expect(mocks.removeFile).not.toHaveBeenCalled();
    expect(result.retained).toBe(15);
    expect(await getExportCount()).toBe(15);
    expect(mocks.ledger.items).toHaveLength(15);
  });

  it('drops interrupted entries from pending tracking without touching disk files', async () => {
    const { startOwnedExport, reconcileOwnedExports } = await import('../lib/export-retention');
    mocks.download.mockResolvedValueOnce(201);
    await startOwnedExport('blob:extension/interrupted');
    mocks.downloads.set(201, { id: 201, url: 'blob:extension/interrupted', filename: '', state: 'interrupted' });
    await reconcileOwnedExports();
    expect(mocks.removeFile).not.toHaveBeenCalled();
    expect(mocks.ledger.items).toHaveLength(0);
    expect(mocks.ledger.nextSequence).toBe(2);
  });

  it('retains renamed completed exports and warns if a tracked file disappears', async () => {
    const { startOwnedExport, reconcileOwnedExports } = await import('../lib/export-retention');
    mocks.download.mockResolvedValueOnce(301);
    await startOwnedExport('blob:extension/renamed');
    mocks.downloads.set(301, { id: 301, url: 'blob:extension/renamed', filename: '/Downloads/custom.json', state: 'complete' });
    expect((await reconcileOwnedExports()).warning).toBeNull();
    expect(mocks.ledger.items[0]!.state).toBe('complete');

    mocks.downloads.delete(301);
    const missing = await reconcileOwnedExports();
    expect(missing.warning).toContain('no file was removed');
    expect(mocks.removeFile).not.toHaveBeenCalled();
  });
});

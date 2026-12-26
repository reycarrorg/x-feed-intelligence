import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('wxt/browser', () => ({ browser: { runtime: { onMessage: { addListener: mocks.add } } } }));
beforeEach(() => { vi.resetModules(); mocks.add.mockClear(); });
afterEach(() => { vi.unstubAllEnvs(); });

it('keeps Chromium message channels open until the asynchronous response completes', async () => {
  vi.stubEnv('BROWSER', 'chrome');
  const { registerMessageHandler } = await import('../lib/message-handler');
  registerMessageHandler((message) => message === 'ours' ? Promise.resolve({ ok: true }) : undefined);
  const listener = mocks.add.mock.calls[0]![0];
  const reply = vi.fn();
  expect(listener('ours', {}, reply)).toBe(true);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledExactlyOnceWith({ ok: true }));
  reply.mockClear();
  expect(listener('offscreen-only', {}, reply)).toBeUndefined();
  expect(reply).not.toHaveBeenCalled();
});

it('returns an explicit error response if a Chromium handler rejects', async () => {
  vi.stubEnv('BROWSER', 'chrome');
  const { registerMessageHandler } = await import('../lib/message-handler');
  registerMessageHandler(() => Promise.reject(new Error('internal')));
  const reply = vi.fn();
  expect(mocks.add.mock.calls[0]![0]('ours', {}, reply)).toBe(true);
  await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ ok: false, error: 'MESSAGE_HANDLER_FAILED' }));
});

it('retains native Promise handling on Firefox', async () => {
  vi.stubEnv('BROWSER', 'firefox');
  const { registerMessageHandler } = await import('../lib/message-handler');
  const handler = vi.fn(async () => ({ ok: true }));
  registerMessageHandler(handler);
  expect(mocks.add).toHaveBeenCalledExactlyOnceWith(handler);
});

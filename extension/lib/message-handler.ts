import { browser } from 'wxt/browser';

type Listener = Parameters<typeof browser.runtime.onMessage.addListener>[0];
type Sender = Parameters<Listener>[1];
type AsyncHandler = (message: unknown, sender: Sender) => Promise<unknown> | undefined;

/** Chromium's Promise-listener support is still being rolled out. */
export function registerMessageHandler(handler: AsyncHandler): void {
  if (import.meta.env.BROWSER !== 'chrome' && import.meta.env.BROWSER !== 'edge') {
    browser.runtime.onMessage.addListener(handler);
    return;
  }
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    const response = handler(message, sender);
    if (response === undefined) return undefined;
    void response.then(sendResponse, () => sendResponse({ ok: false, error: 'MESSAGE_HANDLER_FAILED' }));
    // A literal true keeps the channel alive until sendResponse, also on older
    // Chromium versions. Unrelated messages remain unclaimed above.
    return true;
  });
}

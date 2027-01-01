import { browser } from 'wxt/browser';
import { sanitizeSlug } from './feeds';
import { getSettings } from './settings';

const KEY = 'xfi_owned_exports_v1';
type Owned = {
  id: number;
  sequence: number;
  url: string;
  filename: string | null;
  state: 'pending' | 'complete';
  continuousPart?: true;
  retryKey?: string;
};
type Launch = Pick<Owned, 'sequence' | 'url' | 'continuousPart' | 'retryKey'> & { reservedAt: number };
type Ledger = { nextSequence: number; items: Owned[]; launch?: Launch; clearedLaunches?: Array<Omit<Launch, 'retryKey'>> };
const MAX_TRACKED_DOWNLOADS = 200;
const LAUNCH_LOOKUP_GRACE_MS = 10_000;
export type OwnedDownload = Pick<Owned, 'id' | 'sequence' | 'url'>;

let pendingLedgerOperation: Promise<unknown> = Promise.resolve();
function inLedgerOrder<T>(operation: () => Promise<T>): Promise<T> {
  const result = pendingLedgerOperation.catch(() => undefined).then(operation);
  pendingLedgerOperation = result.then(() => undefined, () => undefined);
  return result;
}

async function read(): Promise<Ledger> {
  const value = (await browser.storage.local.get(KEY))[KEY] as Ledger | undefined;
  if (!value || !Number.isSafeInteger(value.nextSequence) || value.nextSequence < 1 || !Array.isArray(value.items)) {
    return { nextSequence: 1, items: [] };
  }
  return value;
}

async function write(ledger: Ledger): Promise<void> {
  await browser.storage.local.set({ [KEY]: ledger });
}

function formatHourMinuteStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}`;
}

/**
 * Generates sequential, timestamped (date + hour + minute only) filenames:
 *   xfi-<source>-YYYY-MM-DD_HH-mm-0001.json
 * Keeps chronological sorting and avoids collisions in synced folders like Drive.
 */
export function expectedExportFilename(sequence: number, sourceSlug = 'capture', date = new Date()): string {
  const slug = sanitizeSlug(sourceSlug, 'capture');
  const stamp = formatHourMinuteStamp(date);
  return `xfi-${slug}-${stamp}-${String(sequence).padStart(4, '0')}.json`;
}

export function exportBasename(path: string): string {
  return path.split(/[\\/]/).pop() || '';
}

async function exactItem(item: Owned): Promise<{ id: number; url: string; filename: string; state: string } | null> {
  const matches = await browser.downloads.search({ id: item.id });
  const found = matches.length === 1 ? matches[0]! : null;
  if (!found || found.id !== item.id || found.url !== item.url) return null;
  if (item.filename && found.filename !== item.filename) return null;
  return found;
}

function findLaunch(ledger: Ledger, url: string): Launch | undefined {
  return ledger.launch?.url === url ? ledger.launch : ledger.clearedLaunches?.find((launch) => launch.url === url);
}

function forgetLaunch(ledger: Ledger, url: string): void {
  if (ledger.launch?.url === url) {
    delete ledger.launch;
    return;
  }
  const remaining = ledger.clearedLaunches?.filter((launch) => launch.url !== url);
  if (remaining?.length) ledger.clearedLaunches = remaining;
  else delete ledger.clearedLaunches;
}

function assignDownload(ledger: Ledger, launch: Launch, id: number): void {
  const { reservedAt: _reservedAt, ...metadata } = launch;
  ledger.items.push({ ...metadata, id, filename: null, state: 'pending' });
  forgetLaunch(ledger, launch.url);
}

async function exactLaunchDownload(launch: Launch) {
  // The background may have stopped between browser dispatch and saving the
  // returned download ID. Only the exact, unique Blob URL can reattach it.
  const matches = (await browser.downloads.search({ url: launch.url })).filter((item) => item.url === launch.url);
  if (matches.length > 1) throw new Error('DOWNLOAD_NOT_VERIFIED');
  return matches[0];
}

async function reconcileLaunch(ledger: Ledger): Promise<void> {
  const launch = ledger.launch;
  if (!launch) return;
  const found = await exactLaunchDownload(launch);
  if (found) {
    assignDownload(ledger, launch, found.id);
  } else if (Date.now() - launch.reservedAt >= LAUNCH_LOOKUP_GRACE_MS) {
    // A worker can also stop before dispatch. Give a launching item time to
    // appear in browser history, then allow the user to retry a missing item.
    delete ledger.launch;
  } else {
    return;
  }
  await write(ledger);
}

/**
 * Reconciles tracked export states without ever deleting user-saved JSON files.
 * Files already saved to Downloads remain on disk until the user removes them.
 */
export function reconcileOwnedExports(onFinished?: (item: OwnedDownload) => void): Promise<{ retained: number; warning: string | null }> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    await reconcileLaunch(ledger);
    let warning: string | null = null;
    let changed = false;
    for (const launch of ledger.clearedLaunches ?? []) {
      const found = await exactLaunchDownload(launch).catch(() => undefined);
      if (found) {
        assignDownload(ledger, launch, found.id);
        changed = true;
      }
    }
    for (const item of [...ledger.items]) {
      const found = await exactItem(item);
      if (!found) {
        warning = 'A tracked download changed or moved; no file was removed.';
        continue;
      }
      if (found.state === 'interrupted') {
        onFinished?.(item);
        ledger.items = ledger.items.filter((owned) => owned.id !== item.id);
        changed = true;
        continue;
      }
      if (found.state === 'complete' && item.state === 'pending') {
        onFinished?.(item);
        item.state = 'complete';
        item.filename = found.filename;
        changed = true;
      }
    }
    const completed = ledger.items.filter((item) => item.state === 'complete');
    if (ledger.items.length > MAX_TRACKED_DOWNLOADS && completed.length) {
      const removableIds = new Set(
        completed.sort((a, b) => a.sequence - b.sequence).slice(0, ledger.items.length - MAX_TRACKED_DOWNLOADS).map((item) => item.id),
      );
      ledger.items = ledger.items.filter((item) => !removableIds.has(item.id));
      changed = true;
    }
    if (changed) await write(ledger);
    return { retained: completed.length, warning };
  });
}

export async function startOwnedExport(
  url: string,
  continuousPart = false,
  sourceSlug = 'capture',
  beforeDownload?: () => void,
  retryKey?: string,
): Promise<OwnedDownload & { filename: string }> {
  const settings = await getSettings();
  const launch = await inLedgerOrder(async () => {
    const ledger = await read();
    await reconcileLaunch(ledger);
    if (ledger.launch) throw new Error('DOWNLOAD_NOT_VERIFIED');
    const reservation: Launch = {
      sequence: ledger.nextSequence,
      url,
      reservedAt: Date.now(),
      ...(continuousPart ? { continuousPart: true } : {}),
      ...(retryKey ? { retryKey } : {}),
    };
    beforeDownload?.();
    ledger.launch = reservation;
    ledger.nextSequence += 1;
    await write(ledger);
    return reservation;
  });
  const sequence = launch.sequence;
  const leafName = expectedExportFilename(sequence, sourceSlug);
  let id: number;
  try {
    // Clear can finish while the settings or browser download APIs are waiting.
    beforeDownload?.();
    id = await browser.downloads.download({
      url,
      filename: `${settings.exportSubfolder}/${leafName}`,
      saveAs: false,
      conflictAction: 'uniquify',
    });
  } catch (error) {
    await inLedgerOrder(async () => {
      const ledger = await read();
      if (!findLaunch(ledger, url)) return;
      forgetLaunch(ledger, url);
      await write(ledger);
    }).catch(() => undefined);
    throw error;
  }
  // Hold the Blob and verify the actual transfer even if the second write
  // fails. A later worker can recover its ID using the saved reservation.
  await inLedgerOrder(async () => {
    const ledger = await read();
    const pending = findLaunch(ledger, url);
    if (!pending) return;
    assignDownload(ledger, pending, id);
    await write(ledger);
  }).catch(() => undefined);
  return { id, sequence, url, filename: leafName };
}

// Search the newest attempt only. An intentional copy can share a key with
// earlier verified files, and it must not fall back to one of those files.
export function findUnverifiedOwnedExport(retryKey: string, verifiedId?: number): Promise<OwnedDownload | null> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    await reconcileLaunch(ledger);
    if (ledger.launch?.retryKey === retryKey) throw new Error('DOWNLOAD_NOT_VERIFIED');
    const latest = ledger.items.findLast((item) => item.retryKey === retryKey);
    if (!latest || latest.id === verifiedId) return null;
    const item = await exactItem(latest);
    return item && (item.state === 'in_progress' || item.state === 'complete') ? latest : null;
  });
}

export function clearOwnedExportRetryKeys(): Promise<void> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    if (!ledger.launch && !ledger.items.some((item) => item.retryKey)) return;
    if (ledger.launch) {
      // Preserve ownership if the browser has already accepted the file, but
      // free the launch slot and erase the connection to the cleared capture.
      const { retryKey: _retryKey, ...detached } = ledger.launch;
      ledger.clearedLaunches = [...(ledger.clearedLaunches ?? []), detached].slice(-MAX_TRACKED_DOWNLOADS);
      delete ledger.launch;
    }
    for (const item of ledger.items) delete item.retryKey;
    await write(ledger);
    const persisted = await read();
    if (persisted.launch || persisted.items.some((item) => item.retryKey)) throw new Error('CLEAR_NOT_VERIFIED');
  });
}

export function getExportCount(): Promise<number> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    return ledger.items.filter((item) => item.state === 'complete').length;
  });
}

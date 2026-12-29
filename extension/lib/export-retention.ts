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
};
type Ledger = { nextSequence: number; items: Owned[] };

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

/**
 * Reconciles tracked export states without ever deleting user-saved JSON files.
 * Files already saved to Downloads remain on disk until the user removes them.
 */
export function reconcileOwnedExports(): Promise<{ retained: number; warning: string | null }> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    let warning: string | null = null;
    for (const item of [...ledger.items]) {
      const found = await exactItem(item);
      if (!found) {
        warning = 'A tracked download changed or moved; no file was removed.';
        continue;
      }
      if (found.state === 'interrupted') {
        ledger.items = ledger.items.filter((owned) => owned.id !== item.id);
        continue;
      }
      if (found.state === 'complete' && item.state === 'pending') {
        item.state = 'complete';
        item.filename = found.filename;
      }
    }
    const completed = ledger.items.filter((item) => item.state === 'complete');
    if (ledger.items.length > 200) {
      const removableIds = new Set(
        completed.sort((a, b) => a.sequence - b.sequence).slice(0, ledger.items.length - 200).map((item) => item.id),
      );
      ledger.items = ledger.items.filter((item) => !removableIds.has(item.id));
    }
    await write(ledger);
    return { retained: completed.length, warning };
  });
}

export function startOwnedExport(
  url: string,
  continuousPart = false,
  sourceSlug = 'capture',
  beforeDownload?: () => void,
): Promise<{ id: number; sequence: number; filename: string }> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    const sequence = ledger.nextSequence;
    const settings = await getSettings();
    const leafName = expectedExportFilename(sequence, sourceSlug);
    // Keep the caller's synchronous fence adjacent to irreversible dispatch.
    beforeDownload?.();
    const id = await browser.downloads.download({
      url,
      filename: `${settings.exportSubfolder}/${leafName}`,
      saveAs: false,
      conflictAction: 'uniquify',
    });
    ledger.nextSequence += 1;
    ledger.items.push({
      id,
      sequence,
      url,
      filename: null,
      state: 'pending',
      ...(continuousPart ? { continuousPart: true } : {}),
    });
    await write(ledger);
    return { id, sequence, filename: leafName };
  });
}

export function getExportCount(): Promise<number> {
  return inLedgerOrder(async () => {
    const ledger = await read();
    return ledger.items.filter((item) => item.state === 'complete').length;
  });
}

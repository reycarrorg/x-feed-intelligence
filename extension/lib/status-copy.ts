import type { LifecycleState, PlainStatusLabel } from './contracts';

export interface NoticeCopy {
  title: string;
  detail: string;
  retryable?: boolean;
}

export function plainStateLabel(
  state: LifecycleState,
  opts: { observationCount?: number; hasError?: boolean } = {},
): PlainStatusLabel {
  if (opts.hasError) return 'Needs attention';
  switch (state) {
    case 'CAPTURING':
    case 'ROLLING_OVER':
      return 'Capturing';
    case 'PAUSED':
    case 'PAUSED_HIDDEN':
      return 'Paused';
    case 'STOPPED':
    case 'LIMIT_REACHED':
      return (opts.observationCount || 0) > 0 ? 'Export ready' : 'Ready';
    case 'ERROR':
      return 'Needs attention';
    case 'ARMED':
    case 'INACTIVE':
    default:
      return 'Ready';
  }
}

export function explainCode(code: string | null | undefined): NoticeCopy {
  switch (code) {
    case 'LOGIN_SURFACE':
    case 'SIGN_OUT_STATE':
      return {
        title: 'Sign-in page detected',
        detail: 'XFI stopped because X is asking you to sign in. Sign in normally if you want, then start a new capture.',
      };
    case 'CAPTCHA_OR_TURNSTILE':
    case 'VERIFICATION_CHALLENGE':
      return {
        title: 'Verification check detected',
        detail: 'XFI stopped automatically at a verification prompt. Complete it yourself in the browser before starting again.',
      };
    case 'ACCOUNT_LOCK':
    case 'UNUSUAL_ACTIVITY':
      return {
        title: 'Account alert detected',
        detail: 'XFI stopped because X displayed an account restriction or unusual activity notice. Your saved posts remain intact.',
      };
    case 'RATE_LIMIT':
      return {
        title: 'Rate limit reached',
        detail: 'XFI stopped because X reported a rate limit. Wait a while before browsing and capturing again.',
      };
    case 'CONSENT_SURFACE':
      return {
        title: 'Notice prompt detected',
        detail: 'XFI stopped because X displayed a terms or privacy prompt. Dismiss it manually, then resume with a new capture.',
      };
    case 'WRONG_ORIGIN':
    case 'IFRAME_BOUNDARY':
      return {
        title: 'Unsupported page context',
        detail: 'XFI only captures directly on top-level https://x.com pages.',
      };
    case 'AMBIGUITY_LIMIT':
      return {
        title: 'Too many incomplete cards',
        detail: 'XFI stopped because many visible cards lacked a clear author or post ID. Export what was saved and check the feed layout.',
      };
    case 'REFRESH_RECOVERY_LIMIT':
      return {
        title: 'Safe storage limit reached',
        detail: 'XFI stopped before exceeding browser recovery limits. Export this file before starting a new capture.',
      };
    case 'PACKET_LIMIT':
      return {
        title: 'Maximum file size reached',
        detail: 'XFI stopped before exceeding the 15 MiB export limit. Export this file before starting a new capture.',
      };
    case 'QUEUE_LIMIT':
      return {
        title: 'Part limit reached',
        detail: 'This capture part reached the maximum post count. Export it before starting another capture.',
      };
    case 'DURATION_LIMIT':
      return {
        title: 'Session time limit reached',
        detail: 'This session reached the 8-hour safety limit. Export your saved posts and start a fresh capture if needed.',
      };
    case 'RETENTION_FAILURE':
    case 'SESSION_STORAGE_WRITE_FAILED':
    case 'SESSION_STORAGE_LIMIT':
    case 'DISK_OR_MEMORY_LIMIT':
      return {
        title: 'Browser storage is full or unavailable',
        detail: 'XFI stopped so it won’t show unsaved posts. Export your saved posts right away before continuing.',
        retryable: true,
      };
    case 'DOWNLOAD_INTERRUPTED':
    case 'USER_CANCELED':
      return {
        title: 'Export did not finish',
        detail: 'The file save was cancelled or interrupted. Your captured posts are still safely queued—select Retry export.',
        retryable: true,
      };
    case 'DOWNLOAD_NOT_VERIFIED':
      return {
        title: 'Export could not be confirmed',
        detail: 'Your browser did not confirm the download completed yet. Check Downloads or select Retry export.',
        retryable: true,
      };
    case 'AUTO_EXPORT_INTERRUPTED':
    case 'AUTO_EXPORT_FAILED':
      return {
        title: 'Automatic part save stopped',
        detail: 'Saving the previous part was interrupted. Your captured posts are still intact—select Export JSON to save them.',
        retryable: true,
      };
    case 'EXPORT_BUSY':
      return {
        title: 'Another export is still finishing',
        detail: 'Wait a moment for the current save to finish, then try again.',
        retryable: true,
      };
    case 'NOTHING_TO_EXPORT':
    case 'NO_SAVED_SESSION':
      return {
        title: 'Nothing captured yet',
        detail: 'Start capturing while scrolling visible posts on x.com, or try the offline demo first.',
      };
    case 'COLLECTOR_NOT_LOADED':
      return {
        title: 'Reload the X tab to connect',
        detail: 'This X tab was opened before XFI had permission. Reload it once and XFI will connect.',
      };
    case 'EXPORT_SIZE_MISMATCH':
    case 'EXPORT_CHUNK_FAILED':
    case 'BLOB_PREPARE_FAILED':
    case 'BLOB_APPEND_FAILED':
    case 'BLOB_SEAL_FAILED':
    case 'EXPORT_FAILED':
    case 'MESSAGE_HANDLER_FAILED':
      return {
        title: 'Export hit an unexpected snag',
        detail: 'Your captured posts are still safely kept in this browser. Select Retry export to try saving again.',
        retryable: true,
      };
    case 'INJECTION_CONTENT':
      return {
        title: 'Flagged post detected',
        detail: 'A visible post contained instruction-like text. It is stored only as plain data and cannot control XFI.',
      };
    default:
      return {
        title: 'Session paused for safety',
        detail: 'Your saved posts are still safe in this browser. Export them or open Troubleshooting under Settings & help for details.',
        retryable: true,
      };
  }
}

export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return 'Not saved yet';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Not saved yet';
  const deltaSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (deltaSec < 10) return 'Just now';
  if (deltaSec < 60) return `${deltaSec}s ago`;
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin}m ago`;
  try {
    return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(parsed));
  } catch {
    return new Date(parsed).toISOString().slice(11, 16);
  }
}

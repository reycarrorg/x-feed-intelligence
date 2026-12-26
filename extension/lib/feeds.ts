export type FeedSourceId = 'fyp' | 'history' | 'likes' | 'bookmarks' | 'col1' | 'col2';

export interface FeedSourceConfig {
  id: FeedSourceId;
  label: string;
  slug: string;
  url: string;
}

export interface CustomFeedPrefs {
  xHandle: string; // optional, no leading '@'
  col1Label: string;
  col1Url: string;
  col2Label: string;
  col2Url: string;
}

export const DEFAULT_CUSTOM_FEEDS: CustomFeedPrefs = Object.freeze({
  xHandle: '',
  col1Label: 'AI',
  col1Url: 'https://x.com/search?q=AI&src=typed_query&f=live',
  col2Label: 'Education',
  col2Url: 'https://x.com/search?q=education+OR+learning&src=typed_query&f=live',
});

export function sanitizeSlug(value: string, fallback = 'feed'): string {
  const slug = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return slug || fallback;
}

export function sanitizeHandle(value: string): string {
  const cleaned = value.trim().replace(/^@+/, '');
  return /^[A-Za-z0-9_]{1,15}$/.test(cleaned) ? cleaned : '';
}

export function isAllowedXUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.hostname === 'x.com' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function buildFeedSources(prefs: CustomFeedPrefs): FeedSourceConfig[] {
  const handle = sanitizeHandle(prefs.xHandle);
  const col1Label = prefs.col1Label.trim().slice(0, 18) || DEFAULT_CUSTOM_FEEDS.col1Label;
  const col2Label = prefs.col2Label.trim().slice(0, 18) || DEFAULT_CUSTOM_FEEDS.col2Label;
  const col1Url = isAllowedXUrl(prefs.col1Url) ? prefs.col1Url : DEFAULT_CUSTOM_FEEDS.col1Url;
  const col2Url = isAllowedXUrl(prefs.col2Url) ? prefs.col2Url : DEFAULT_CUSTOM_FEEDS.col2Url;
  return [
    { id: 'fyp', label: 'For You', slug: 'fyp', url: 'https://x.com/home' },
    { id: 'history', label: 'History', slug: 'history', url: handle ? `https://x.com/${handle}` : 'https://x.com/home' },
    { id: 'likes', label: 'Likes', slug: 'likes', url: handle ? `https://x.com/${handle}/likes` : 'https://x.com/home' },
    { id: 'bookmarks', label: 'Bookmarks', slug: 'bookmarks', url: 'https://x.com/i/bookmarks' },
    { id: 'col1', label: col1Label, slug: sanitizeSlug(col1Label, 'ai'), url: col1Url },
    { id: 'col2', label: col2Label, slug: sanitizeSlug(col2Label, 'education'), url: col2Url },
  ];
}

/** Detect a matching source label purely from an https://x.com URL. */
export function detectSourceSlugFromUrl(url: string | null | undefined, prefs: CustomFeedPrefs): string {
  if (!url) return 'fyp';
  try {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://x.com') return 'feed';
    const path = parsed.pathname.toLowerCase();
    if (path.startsWith('/i/bookmarks')) return 'bookmarks';
    if (/^\/[a-z0-9_]{1,15}\/likes(?:\/|$)/.test(path)) return 'likes';
    if (path === '/home' || path === '/') return 'fyp';
    const handle = sanitizeHandle(prefs.xHandle).toLowerCase();
    if (handle && (path === `/${handle}` || path === `/${handle}/with_replies`)) return 'history';
    const col1Url = isAllowedXUrl(prefs.col1Url) ? new URL(prefs.col1Url) : null;
    if (col1Url && parsed.pathname === col1Url.pathname && parsed.searchParams.get('q') === col1Url.searchParams.get('q')) {
      return sanitizeSlug(prefs.col1Label, 'ai');
    }
    const col2Url = isAllowedXUrl(prefs.col2Url) ? new URL(prefs.col2Url) : null;
    if (col2Url && parsed.pathname === col2Url.pathname && parsed.searchParams.get('q') === col2Url.searchParams.get('q')) {
      return sanitizeSlug(prefs.col2Label, 'education');
    }
    if (path.startsWith('/search')) {
      const q = parsed.searchParams.get('q') || '';
      return q ? sanitizeSlug(q, 'search') : 'search';
    }
    if (path.startsWith('/i/lists/')) return 'list';
    return 'feed';
  } catch {
    return 'feed';
  }
}

export function sourceEventDetail(slug: string): string {
  const safe = sanitizeSlug(slug, 'feed').toUpperCase().replace(/-/g, '_');
  return `SOURCE_${safe}`.slice(0, 64);
}

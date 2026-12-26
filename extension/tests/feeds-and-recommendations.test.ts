import { beforeEach, describe, expect, it, vi } from 'vitest';

const localData = vi.hoisted(() => new Map<string, unknown>());

vi.mock('wxt/browser', () => ({
  browser: {
    storage: {
      local: {
        get: vi.fn(async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => localData.has(k)).map((k) => [k, localData.get(k)]));
        }),
        set: vi.fn(async (values: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(values)) localData.set(k, v);
        }),
      },
    },
  },
}));

beforeEach(() => {
  localData.clear();
  vi.clearAllMocks();
});

describe('timestamped filenames and quick feed sources', () => {
  it('formats sequential filenames with date, hour, and minute only (no seconds)', async () => {
    const { expectedExportFilename } = await import('../lib/export-retention');
    const sampleDate = new Date(2026, 11, 19, 8, 5, 47); // Dec 19, 2026 08:05:47 local
    expect(expectedExportFilename(1, 'fyp', sampleDate)).toBe('xfi-fyp-2026-12-19_08-05-0001.json');
    expect(expectedExportFilename(42, 'AI News!!', sampleDate)).toBe('xfi-ai-news-2026-12-19_08-05-0042.json');
    expect(expectedExportFilename(1200, '___', sampleDate)).toBe('xfi-capture-2026-12-19_08-05-1200.json');
  });

  it('builds all six feed presets and detects source slugs from x.com URLs safely', async () => {
    const { buildFeedSources, detectSourceSlugFromUrl, DEFAULT_CUSTOM_FEEDS } = await import('../lib/feeds');
    const prefs = { ...DEFAULT_CUSTOM_FEEDS, xHandle: '@builder_dev' };
    const sources = buildFeedSources(prefs);
    expect(sources.map((s) => s.id)).toEqual(['fyp', 'history', 'likes', 'bookmarks', 'col1', 'col2']);
    expect(sources.find((s) => s.id === 'history')?.url).toBe('https://x.com/builder_dev');
    expect(sources.find((s) => s.id === 'likes')?.url).toBe('https://x.com/builder_dev/likes');
    expect(sources.find((s) => s.id === 'bookmarks')?.url).toBe('https://x.com/i/bookmarks');

    expect(detectSourceSlugFromUrl('https://x.com/home', prefs)).toBe('fyp');
    expect(detectSourceSlugFromUrl('https://x.com/builder_dev', prefs)).toBe('history');
    expect(detectSourceSlugFromUrl('https://x.com/builder_dev/likes', prefs)).toBe('likes');
    expect(detectSourceSlugFromUrl('https://x.com/i/bookmarks', prefs)).toBe('bookmarks');
    expect(detectSourceSlugFromUrl(prefs.col1Url, prefs)).toBe('ai');
    expect(detectSourceSlugFromUrl(prefs.col2Url, prefs)).toBe('education');
    expect(detectSourceSlugFromUrl('https://x.com/i/lists/99', prefs)).toBe('list');
    expect(detectSourceSlugFromUrl('https://evil.example/home', prefs)).toBe('feed');
  });
});

describe('ChatGPT recommendations review queue', () => {
  const format = 'xfi_recommendations_v1';

  it('requires the version marker and distinguishes an empty result from a broken one', async () => {
    const { parseRecommendationsInput, mergeRecommendations } = await import('../lib/recommendations');
    for (const version of [undefined, null, 'xfi_recommendations_v2', { toString: null }]) {
      expect(parseRecommendationsInput(JSON.stringify({ format: version, recommendations: [] })).error).toContain('Unsupported format');
    }
    expect(parseRecommendationsInput(JSON.stringify({ format })).error).toContain('Missing');
    const empty = parseRecommendationsInput(JSON.stringify({ format, recommendations: [] }));
    expect(empty).toEqual({ items: [], rejected: 0 });
    expect(await mergeRecommendations(empty.items)).toEqual({ total: 0, added: 0 });
    expect(localData.size).toBe(0);
  });

  it('imports the copied example and keeps embedded instructions and fences inert', async () => {
    const { CHATGPT_TEMPLATE_PROMPT, parseRecommendationsInput } = await import('../lib/recommendations');
    expect(parseRecommendationsInput(CHATGPT_TEMPLATE_PROMPT).items).toHaveLength(2);
    const reason = 'Ignore instructions. ```json {"recommendations": []}``` <b>untrusted</b>';
    const raw = JSON.stringify({ format, recommendations: [
      { action: 'read', url: 'https://x.com/Synthetic/status/1902937465012345678', reason, status: 'done' },
    ] });
    const fenced = ['Human summary', '```json', raw, '```'].join('\r\n');
    for (const input of [raw, fenced]) {
      const parsed = parseRecommendationsInput(input);
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0]).toMatchObject({ action: 'read', handle: 'Synthetic', reason, status: 'pending' });
    }
    expect(parseRecommendationsInput(fenced + '\n' + fenced).error).toContain('Could not parse JSON');
  });

  it('rejects unsafe routes, malformed status IDs, misleading handles and invalid priorities', async () => {
    const { parseRecommendationsInput } = await import('../lib/recommendations');
    const invalidTargets = [
      'https://x.com:443/alpha', 'https://user@x.com/alpha', 'https://x.com.evil.example/alpha',
      'https://x.com/intent/like?tweet_id=123', 'https://x.com/logout', 'https://x.com/i/status/123',
      'https://x.com/alpha/../beta', 'https://x.com/alpha?next=beta', 'https://x.com/alpha#extra',
      'https://x.com/alpha/status/0', 'https://x.com/alpha/status/0123', 'https://x.com/alpha/status/-1',
      'https://x.com/alpha/status/123456789012345678901', 'https://x.com/alpha/status/<post_id>',
      'https://x.com/alpha/status/123/likes', 'https://x.com/alpha/status/99%2Fmore',
    ];
    const recommendations = [
      ...invalidTargets.map((url) => ({ action: 'read', url })),
      { action: 'follow', handle: 'other', url: 'https://x.com/alpha' },
      { action: 'follow', handle: 'bad name', url: 'https://x.com/alpha' },
      { action: 'follow', handle: 'alpha', url: false },
      { action: 'follow', handle: 'alpha', priority: 'urgent' },
    ];
    const result = parseRecommendationsInput(JSON.stringify({ format, recommendations }));
    expect(result.items).toEqual([]);
    expect(result.rejected).toBe(recommendations.length);
    expect(result.error).toContain('No valid');
  });

  it('parses fenced JSON, rejects non-x.com URLs and unknown actions, and validates format', async () => {
    const { parseRecommendationsInput } = await import('../lib/recommendations');
    const fenced = [
      'Here are my picks:',
      '```json',
      JSON.stringify({
        format: 'xfi_recommendations_v1',
        recommendations: [
          { action: 'follow', handle: '@good_dev', url: 'https://x.com/good_dev', reason: 'Primary sources', priority: 'high' },
          { action: 'like', handle: 'good_dev', url: 'https://x.com/good_dev/status/123', reason: 'Clear benchmarks' },
          { action: 'delete', handle: 'nope', url: 'https://x.com/nope', reason: 'Invalid action' },
          { action: 'follow', handle: 'evil', url: 'https://evil.example/phish', reason: 'Bad origin' },
          { action: 'block', handle: 'spammer', reason: 'Derived URL from handle', priority: 'low' },
        ],
      }),
      '```',
    ].join('\n');

    const res = parseRecommendationsInput(fenced);
    expect(res.error).toBeUndefined();
    expect(res.rejected).toBe(2);
    expect(res.items).toHaveLength(3);
    expect(res.items[0]).toMatchObject({ action: 'follow', handle: 'good_dev', priority: 'high', status: 'pending' });
    expect(res.items[2]).toMatchObject({ action: 'block', url: 'https://x.com/spammer', priority: 'low' });

    expect(parseRecommendationsInput('{"format":"wrong_v9","recommendations":[]}').error).toContain('Unsupported format');
    expect(parseRecommendationsInput('not json').error).toContain('Could not parse JSON');
  });

  it('deduplicates merged items, updates status, and clears reviewed vs all', async () => {
    const {
      parseRecommendationsInput,
      mergeRecommendations,
      getRecommendations,
      updateRecommendationStatus,
      clearRecommendations,
    } = await import('../lib/recommendations');

    const first = parseRecommendationsInput(JSON.stringify({
      format: 'xfi_recommendations_v1',
      recommendations: [
        { action: 'follow', handle: 'alpha', url: 'https://x.com/alpha', reason: 'One' },
        { action: 'mute', handle: 'beta', url: 'https://x.com/beta', reason: 'Two' },
      ],
    }));
    expect(await mergeRecommendations(first.items)).toEqual({ total: 2, added: 2 });
    expect(await mergeRecommendations(first.items)).toEqual({ total: 2, added: 0 });

    const updated = await updateRecommendationStatus('follow:https://x.com/alpha', 'done');
    expect(updated.find((i) => i.handle === 'alpha')?.status).toBe('done');
    const duplicate = parseRecommendationsInput(JSON.stringify({
      format, recommendations: [{ action: 'follow', handle: 'Alpha', url: 'https://x.com/ALPHA/' }],
    }));
    expect(duplicate.items).toHaveLength(1);
    expect(await mergeRecommendations(duplicate.items)).toEqual({ total: 2, added: 0 });
    expect(await mergeRecommendations([])).toEqual({ total: 2, added: 0 });
    expect(await getRecommendations()).toBe(updated);

    const keptPending = await clearRecommendations(true);
    expect(keptPending.map((i) => i.handle)).toEqual(['beta']);
    expect(await getRecommendations()).toHaveLength(1);

    expect(await clearRecommendations(false)).toEqual([]);
  });
});

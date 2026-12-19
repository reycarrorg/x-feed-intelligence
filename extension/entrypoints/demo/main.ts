import { COLLECTOR_VERSION, LIMITS, PARSER_VERSION, type CollectorSessionSnapshot, type LifecycleState } from '../../lib/contracts';
import { buildV2Envelope, byteLength, countReviewFlagged } from '../../lib/envelope';
import { PacedScroller, SCROLL_RATE } from '../../lib/paced-scroll';
import { cardAreaVisibilityRatio, parseCard, SELECTORS, viewportVisibilityRatio } from '../../lib/parser';
import { explainCode, formatRelativeTime, plainStateLabel } from '../../lib/status-copy';

type DemoState = Extract<LifecycleState, 'ARMED' | 'CAPTURING' | 'PAUSED' | 'STOPPED' | 'ERROR'>;

const longParagraph = 'This synthetic long-form card is intentionally taller than a typical desktop viewport to prove that XFI captures long posts accurately while keeping exported text within strict schema v2.0.0 bounds. ';
document.querySelector('#long-post-body')!.textContent = Array.from(
  { length: 22 },
  (_, index) => `Section ${index + 1}: ${longParagraph}`,
).join('\n\n');

const el = {
  pill: document.querySelector<HTMLElement>('#demo-pill')!,
  stateLabel: document.querySelector<HTMLElement>('#demo-state-label')!,
  distinct: document.querySelector<HTMLElement>('#demo-distinct')!,
  repeats: document.querySelector<HTMLElement>('#demo-repeats')!,
  ppm: document.querySelector<HTMLElement>('#demo-ppm')!,
  organic: document.querySelector<HTMLElement>('#demo-organic')!,
  promoted: document.querySelector<HTMLElement>('#demo-promoted')!,
  review: document.querySelector<HTMLElement>('#demo-review')!,
  saved: document.querySelector<HTMLElement>('#demo-saved')!,
  primary: document.querySelector<HTMLButtonElement>('#demo-primary')!,
  stop: document.querySelector<HTMLButtonElement>('#demo-stop')!,
  exportBtn: document.querySelector<HTMLButtonElement>('#demo-export')!,
  previewBtn: document.querySelector<HTMLButtonElement>('#demo-preview-btn')!,
  wallBtn: document.querySelector<HTMLButtonElement>('#demo-wall-btn')!,
  wallBanner: document.querySelector<HTMLElement>('#demo-wall-banner')!,
  wallClear: document.querySelector<HTMLButtonElement>('#demo-wall-clear')!,
  reset: document.querySelector<HTMLButtonElement>('#demo-reset')!,
  statusLine: document.querySelector<HTMLElement>('#demo-status-line')!,
  previewPanel: document.querySelector<HTMLElement>('#demo-preview-panel')!,
  previewJson: document.querySelector<HTMLElement>('#demo-preview-json')!,
  previewClose: document.querySelector<HTMLButtonElement>('#demo-preview-close')!,
  autoScroll: document.querySelector<HTMLInputElement>('#demo-auto-scroll')!,
  scrollRate: document.querySelector<HTMLInputElement>('#demo-scroll-rate')!,
  scrollRateValue: document.querySelector<HTMLOutputElement>('#demo-scroll-rate-value')!,
  feed: document.querySelector<HTMLElement>('#demo-feed')!,
};

let state: DemoState = 'ARMED';
let sessionId = `live-dom-demo-${crypto.randomUUID()}`;
let startedAt: number | null = null;
let stoppedAt: number | null = null;
let lastSavedAt: string | null = null;
let stopCode: string | null = null;
let observations: Array<Record<string, unknown>> = [];
let events: Array<{ event_code: string; at: string; safe_detail_code: string | null }> = [];
let identityIndexes = new Map<string, number>();
let promotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
let repeatSightings = 0;
let observationBytes = 0;
let activeVisibleNodes = new WeakSet<Element>();
let observer: IntersectionObserver | null = null;
let scrollRaf: number | null = null;
let assistedEver = false;
let demoAutoScrolling = false;
let demoScrollRate: number = SCROLL_RATE.default;
let demoScrollStalls = 0;

const demoScroller = new PacedScroller(
  () => demoScrollRate,
  () => demoAutoScrolling && state === 'CAPTURING' && document.visibilityState === 'visible',
  () => { demoScrollStalls = 0; },
  (_target, atEnd) => {
    demoScrollStalls += 1;
    if (atEnd || demoScrollStalls >= 6) {
      stopDemoScroll();
      render();
    }
  },
);

const stopDemoScrollOnInput = (event: Event): void => {
  if (!event.isTrusted || !demoAutoScrolling) return;
  stopDemoScroll();
  render();
};

function startDemoScroll(): void {
  if (!el.autoScroll.checked || state !== 'CAPTURING' || document.visibilityState !== 'visible') return;
  const root = document.scrollingElement;
  if (!(root instanceof HTMLElement)) return;
  demoAutoScrolling = true;
  assistedEver = true;
  demoScrollStalls = 0;
  pushEvent('ASSISTED_SCROLL_STARTED');
  for (const type of ['wheel', 'touchstart', 'keydown']) {
    document.addEventListener(type, stopDemoScrollOnInput, { capture: true, passive: true });
  }
  demoScroller.run(root);
}

function stopDemoScroll(): void {
  demoScroller.stop();
  for (const type of ['wheel', 'touchstart', 'keydown']) {
    document.removeEventListener(type, stopDemoScrollOnInput, true);
  }
  if (demoAutoScrolling) pushEvent('ASSISTED_SCROLL_STOPPED', 'USER_STOP');
  demoAutoScrolling = false;
}

function pushEvent(code: string, detail: string | null = null): void {
  if (events.length >= LIMITS.maxEvents) {
    const routine = events.findIndex((item) => item.event_code === 'OBSERVATION_ACCEPTED' || item.event_code === 'OBSERVATION_UPDATED');
    events.splice(routine >= 0 ? routine : 1, 1);
  }
  events.push({ event_code: code, at: new Date().toISOString(), safe_detail_code: detail });
}

function buildSnapshot(): CollectorSessionSnapshot {
  return {
    revision: observations.length + events.length + 1,
    state,
    observations,
    events,
    sessionId,
    startedAt,
    stoppedAt,
    lastSavedAt,
    stopCode,
    ambiguousCount: 0,
    promotionCounts,
    observationBytes,
    repeatSightingCount: repeatSightings,
    assistedEver,
  };
}

function processCard(article: Element): void {
  if (state !== 'CAPTURING' || !startedAt) return;
  const effectiveRatio = viewportVisibilityRatio(article);
  if (effectiveRatio < LIMITS.minimumVisibilityRatio) {
    activeVisibleNodes.delete(article);
    return;
  }
  const rawArea = cardAreaVisibilityRatio(article);
  const parsed = parseCard(article);
  const idKey = parsed.platformPostId || parsed.canonicalPermalink || parsed.visibleText || '';
  if (!idKey) return;

  const existingIndex = identityIndexes.get(idKey);
  if (existingIndex !== undefined) {
    if (!activeVisibleNodes.has(article)) {
      repeatSightings += 1;
      activeVisibleNodes.add(article);
      const existing = observations[existingIndex];
      if (existing) existing.last_observed_at = new Date().toISOString();
      lastSavedAt = new Date().toISOString();
      article.setAttribute('data-xfi-seen', 'true');
      render();
    }
    return;
  }

  activeVisibleNodes.add(article);
  const appearance = observations.length;
  const observationId = `${sessionId}-observation-${String(appearance).padStart(3, '0')}`;
  const provenanceId = `${sessionId}-provenance-${String(appearance).padStart(3, '0')}`;
  const codes = [...parsed.uncertaintyCodes];
  if (rawArea < LIMITS.minimumVisibilityRatio && !codes.includes('LONG_CARD_PARTIAL_VIEW')) {
    codes.push('LONG_CARD_PARTIAL_VIEW');
  }
  const obs: Record<string, unknown> = {
    observation_id: observationId,
    session_id: sessionId,
    appearance_index: appearance,
    top_level: true,
    visibility_ratio: Number(Math.max(LIMITS.minimumVisibilityRatio, Math.min(1, effectiveRatio)).toFixed(6)),
    document_visible: true,
    platform_post_id: parsed.platformPostId,
    canonical_permalink: parsed.canonicalPermalink,
    visible_text: parsed.visibleText,
    first_observed_at: new Date().toISOString(),
    last_observed_at: new Date().toISOString(),
    outbound_links: parsed.outboundLinks,
    quote_context: parsed.quote
      ? {
        platform_post_id: parsed.quote.id,
        canonical_permalink: parsed.quote.permalink,
        display_name: parsed.quote.displayName,
        handle: parsed.quote.handle,
        visible_text: parsed.quote.text,
        media: parsed.quote.media.map((item) => ({ kind: item.kind, alt_text: item.altText })),
      }
      : null,
    displayed_timestamp: parsed.displayedTimestamp,
    authors: [{
      local_author_id: parsed.handle ? `author-${parsed.handle.toLowerCase()}` : `author-${appearance}`,
      platform_author_id: null,
      display_name: parsed.displayName,
      handle: parsed.handle,
      role: parsed.quote ? 'quoting' : 'original',
      identity_confidence: parsed.handle ? 0.95 : 0.35,
      uncertainty_codes: parsed.handle ? [] : ['MISSING_AUTHOR_HANDLE'],
    }],
    relationships: parsed.quote?.id
      ? [{
        kind: 'quotes',
        source_local_post_id: `${observationId}-quoted-source`,
        source_platform_post_id: parsed.quote.id,
        confidence: 0.9,
        provenance_ids: [provenanceId],
      }]
      : [],
    media: parsed.media.map((item, index) => ({
      local_media_id: `${observationId}-media-${index}`,
      kind: item.kind,
      alt_text: item.altText,
      visible_description: null,
      perceptual_fingerprint: null,
      binary_collected: false,
      confidence: item.altText ? 0.9 : 0.6,
      provenance_ids: [provenanceId],
    })),
    promotion: {
      status: parsed.promotion,
      evidence: [parsed.promotionEvidence],
      confidence: parsed.promotion === 'organic' ? 0.8 : 1,
    },
    provenance: [{
      provenance_id: provenanceId,
      modality: 'live_dom',
      collector_version: COLLECTOR_VERSION,
      parser_or_ocr_version: PARSER_VERSION,
      field: 'visible_card',
      observed_at: new Date().toISOString(),
      video_time_ms: null,
      crop_xywh: null,
      confidence: 0.9,
    }],
    uncertainty: codes.map((code) => ({
      code,
      field: code === 'PROMPT_INJECTION' ? 'visible_text' : 'observation',
      severity: 'review',
      requires_review: true,
      safe_detail: code === 'PROMPT_INJECTION'
        ? 'Visible post contains instruction-like text; it remains inert data.'
        : code === 'LONG_CARD_PARTIAL_VIEW'
          ? 'Card is taller than the viewport and was captured while filling the visible area.'
          : null,
    })),
    input_location: {
      viewport_time_ms: Date.now() - startedAt,
      video_time_ms: null,
      crop_xywh: null,
    },
    preview_grade: parsed.preview.grade,
    preview_reasons: parsed.preview.reasons,
  };
  identityIndexes.set(idKey, appearance);
  observations.push(obs);
  observationBytes += byteLength(obs) + 1;
  promotionCounts[parsed.promotion] += 1;
  pushEvent('OBSERVATION_ACCEPTED', 'COUNT_ONLY');
  lastSavedAt = new Date().toISOString();
  article.setAttribute('data-xfi-seen', 'true');
  render();
}

function scanVisible(): void {
  if (state !== 'CAPTURING') return;
  el.feed.querySelectorAll(SELECTORS.post).forEach((card) => {
    const ratio = viewportVisibilityRatio(card);
    if (ratio >= LIMITS.minimumVisibilityRatio) processCard(card);
    else activeVisibleNodes.delete(card);
  });
}

const onScroll = (): void => {
  if (state !== 'CAPTURING' || scrollRaf !== null) return;
  scrollRaf = window.requestAnimationFrame(() => {
    scrollRaf = null;
    scanVisible();
  });
};

function attachObservers(): void {
  if (observer) return;
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting && viewportVisibilityRatio(entry.target) >= LIMITS.minimumVisibilityRatio) {
        processCard(entry.target);
      } else {
        activeVisibleNodes.delete(entry.target);
      }
    }
  }, { threshold: [0, 0.1, 0.25, LIMITS.minimumVisibilityRatio, 1] });
  el.feed.querySelectorAll(SELECTORS.post).forEach((card) => observer!.observe(card));
  window.addEventListener('scroll', onScroll, { passive: true });
  scanVisible();
}

function detachObservers(): void {
  stopDemoScroll();
  observer?.disconnect();
  observer = null;
  window.removeEventListener('scroll', onScroll);
  if (scrollRaf !== null) {
    window.cancelAnimationFrame(scrollRaf);
    scrollRaf = null;
  }
}

function render(): void {
  const plain = plainStateLabel(state, { observationCount: observations.length });
  el.stateLabel.textContent = plain;
  el.pill.dataset.tone = plain === 'Capturing'
    ? 'capturing'
    : plain === 'Paused'
      ? 'paused'
      : plain === 'Export ready'
        ? 'export'
        : plain === 'Needs attention'
          ? 'attention'
          : 'ready';
  el.distinct.textContent = String(observations.length);
  el.repeats.textContent = String(repeatSightings);
  const elapsedSec = startedAt ? Math.max(0, Math.floor(((stoppedAt ?? Date.now()) - startedAt) / 1000)) : 0;
  el.ppm.textContent = observations.length > 0 && elapsedSec >= 5
    ? ((observations.length * 60) / elapsedSec >= 100 ? String(Math.round((observations.length * 60) / elapsedSec)) : ((observations.length * 60) / elapsedSec).toFixed(1))
    : '—';
  el.organic.textContent = String(promotionCounts.organic);
  el.promoted.textContent = String(promotionCounts.promoted);
  el.review.textContent = String(countReviewFlagged(observations));
  el.saved.textContent = formatRelativeTime(lastSavedAt);

  el.stop.disabled = state !== 'CAPTURING' && state !== 'PAUSED';
  el.exportBtn.disabled = observations.length === 0;
  el.previewBtn.disabled = observations.length === 0;

  if (state === 'ARMED') {
    el.primary.textContent = 'Start demo capture';
    el.statusLine.textContent = 'Press Start demo capture to smoothly auto-scroll and capture these sample posts. Nothing leaves this tab.';
  } else if (state === 'CAPTURING') {
    el.primary.textContent = 'Pause';
    el.statusLine.textContent = demoAutoScrolling
      ? 'Auto-scrolling and capturing visible sample posts. Scroll manually or press Pause anytime.'
      : 'Capturing visible sample posts as you scroll. Repeat appearances increment Repeat sightings only.';
  } else if (state === 'PAUSED') {
    el.primary.textContent = 'Resume';
    el.statusLine.textContent = 'Demo paused. Resume to keep scrolling, or export/preview what you captured.';
  } else if (state === 'STOPPED') {
    el.primary.textContent = 'Start new demo capture';
    el.statusLine.textContent = observations.length > 0
      ? `Stopped with ${observations.length} distinct posts and ${repeatSightings} repeat sightings. Select Export sample JSON or Preview JSON.`
      : 'Stopped with no posts captured yet. Press Start new demo capture to try again.';
  } else {
    el.primary.textContent = 'Clear wall & restart';
    const info = explainCode(stopCode);
    el.statusLine.textContent = `${info.title}: ${info.detail}`;
  }
}

function resetDemo(): void {
  detachObservers();
  state = 'ARMED';
  sessionId = `live-dom-demo-${crypto.randomUUID()}`;
  startedAt = null;
  stoppedAt = null;
  lastSavedAt = null;
  stopCode = null;
  observations = [];
  events = [];
  identityIndexes.clear();
  promotionCounts = { organic: 0, promoted: 0, ambiguous: 0 };
  repeatSightings = 0;
  observationBytes = 0;
  activeVisibleNodes = new WeakSet();
  assistedEver = false;
  demoScrollStalls = 0;
  el.wallBanner.hidden = true;
  el.previewPanel.hidden = true;
  el.feed.querySelectorAll('[data-xfi-seen]').forEach((node) => node.removeAttribute('data-xfi-seen'));
  render();
}

el.primary.addEventListener('click', () => {
  if (state === 'ARMED' || state === 'STOPPED') {
    if (state === 'STOPPED') resetDemo();
    if (!el.wallBanner.hidden) {
      state = 'ERROR';
      stopCode = 'VERIFICATION_CHALLENGE';
      stoppedAt = Date.now();
      pushEvent('VERIFICATION_CHALLENGE');
      render();
      return;
    }
    state = 'CAPTURING';
    startedAt = Date.now();
    pushEvent('SESSION_STARTED');
    attachObservers();
    startDemoScroll();
    render();
  } else if (state === 'CAPTURING') {
    detachObservers();
    state = 'PAUSED';
    pushEvent('STOPPED_USER', 'PAUSED_USER');
    render();
  } else if (state === 'PAUSED') {
    if (!el.wallBanner.hidden) {
      state = 'ERROR';
      stopCode = 'VERIFICATION_CHALLENGE';
      stoppedAt = Date.now();
      pushEvent('VERIFICATION_CHALLENGE');
      render();
      return;
    }
    state = 'CAPTURING';
    pushEvent('SESSION_CONTINUED', 'RESUMED_USER');
    attachObservers();
    startDemoScroll();
    render();
  } else if (state === 'ERROR') {
    resetDemo();
  }
});

el.stop.addEventListener('click', () => {
  detachObservers();
  state = 'STOPPED';
  stoppedAt = Date.now();
  pushEvent('STOPPED_USER');
  render();
});

el.wallBtn.addEventListener('click', () => {
  el.wallBanner.hidden = false;
  if (state === 'CAPTURING' || state === 'PAUSED') {
    detachObservers();
    state = 'ERROR';
    stopCode = 'VERIFICATION_CHALLENGE';
    stoppedAt = Date.now();
    pushEvent('VERIFICATION_CHALLENGE');
    render();
  } else {
    el.statusLine.textContent = 'Simulated verification wall is visible. Press Start demo capture to see XFI stop safely.';
  }
});

el.wallClear.addEventListener('click', () => {
  el.wallBanner.hidden = true;
  if (state === 'ERROR') {
    state = 'STOPPED';
    stopCode = null;
    render();
  }
});

el.exportBtn.addEventListener('click', async () => {
  if (observations.length === 0) return;
  const { json } = await buildV2Envelope(buildSnapshot());
  const blob = new Blob([json + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'xfi-demo-capture.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  el.statusLine.textContent = `Download started for xfi-demo-capture.json (${observations.length} distinct posts, ${repeatSightings} repeat sightings).`;
});

el.previewBtn.addEventListener('click', async () => {
  if (observations.length === 0) return;
  const { packet } = await buildV2Envelope(buildSnapshot());
  el.previewJson.textContent = JSON.stringify(packet, null, 2);
  el.previewPanel.hidden = false;
  el.previewJson.focus();
});

el.previewClose.addEventListener('click', () => {
  el.previewPanel.hidden = true;
});

el.reset.addEventListener('click', resetDemo);

el.scrollRate.addEventListener('input', () => {
  demoScrollRate = Number(el.scrollRate.value);
  el.scrollRateValue.textContent = `${demoScrollRate} px/s`;
});

el.autoScroll.addEventListener('change', () => {
  if (!el.autoScroll.checked) stopDemoScroll();
  else if (state === 'CAPTURING') startDemoScroll();
  render();
});

render();

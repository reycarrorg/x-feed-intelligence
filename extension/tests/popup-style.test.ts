import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('consumer popup layout and safety contract', () => {
  it('supports compact widths, light/dark themes, reduced motion, and visible focus rings', () => {
    const css = readFileSync('entrypoints/popup/style.css', 'utf8');
    expect(css).toContain('color-scheme: light dark');
    expect(css).toContain('prefers-color-scheme: dark');
    expect(css).toContain('prefers-reduced-motion: reduce');
    expect(css).toContain('min-width: 320px');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('max-width: 100%');
  });

  it('keeps 3-tab layout, quick feeds, Actions review queue, continuous mode, onboarding, and confirmed clear-data', () => {
    const html = readFileSync('entrypoints/popup/index.html', 'utf8');
    expect(html).toContain('id="onboarding"');
    expect(html).toContain('id="onboarding-skip"');
    expect(html).toContain('id="onboarding-demo"');
    expect(html).toContain('id="tab-capture"');
    expect(html).toContain('id="tab-actions"');
    expect(html).toContain('id="tab-settings"');
    expect(html).toContain('id="feeds-grid"');
    expect(html).toContain('id="rec-input"');
    expect(html).toContain('id="copy-template-btn"');
    expect(html).toContain('id="continuous-setting"');
    expect(html).toContain('id="batch-size-setting"');
    expect(html).toContain('id="filename-preview"');
    expect(html).toContain('id="primary-action"');
    expect(html).toContain('id="distinct-count"');
    expect(html).toContain('id="repeat-count"');
    expect(html).toContain('id="ppm-count"');
    expect(html).toContain('id="auto-stop-label"');
    expect(html).toContain('id="last-saved"');
    expect(html).toContain('id="clear-confirm"');
    expect(html).toContain('stay on your device');
    expect(html).toContain('id="export-subfolder"');
    expect(html).toContain('value="XFI"');
    expect(html).toContain('id="badge-setting"');
    expect(html).toContain('id="auto-scroll-setting"');
    expect(html).not.toMatch(/<input[^>]*id="auto-scroll-setting"[^>]*checked/i);
    expect(html).toContain('id="scroll-rate-setting"');
    expect(html).toContain('id="secondary-scroll"');
    expect(html).not.toContain('Hands-free scroll');
    expect(html).not.toContain('Keep control on this X page');
  });
});

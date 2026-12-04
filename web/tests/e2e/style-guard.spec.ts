import { expect, test } from '@playwright/test';
import { CONSOLE_DEMOS } from '../../src/surfaces/desktop/cmd/console/demos.ts';
import { DESKTOP_DEMOS } from '../../src/surfaces/desktop/demos.ts';
import { audit, collectErrors, settle } from './shots.ts';

// Style guard of every desktop panel demo and every catalog component, dark and light (the page demos are in smoke.spec.ts);
// the rules are in shots.ts audit. On the desktop panels, visible text is also drawn at an effective opacity >= 0.9.
// The catalog mount shows each component with all its demos side by side, so only the text and shadow rules apply there.

/** Every desktop panel demo, plus each 控制台 demo. */
const PANEL_DEMOS = [
  ...DESKTOP_DEMOS,
  ...Object.keys(CONSOLE_DEMOS).map((name) => ({ name, path: '/console', params: { demo: name } })),
];

for (const scheme of ['dark', 'light'] as const) {
  test(`style guard ${scheme}: every catalog component`, async ({ page }) => {
    test.setTimeout(300_000);
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto('tests/fixtures/catalog/index.html#?');
    const entries = await page.evaluate(() => window.__EF_CATALOG__ ?? []);
    expect(entries.length).toBeGreaterThan(0);
    const hits: string[] = [];
    // Every demo also renders without a console error or an uncaught exception.
    const errors: string[] = [];
    let current = '';
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`${current}: console: ${m.text()}`);
    });
    page.on('pageerror', (e) => errors.push(`${current}: pageerror: ${e.message}`));
    for (const { name } of entries) {
      current = name;
      await page.goto('about:blank');
      await page.goto(`tests/fixtures/catalog/index.html#?c=${name}&still=1`);
      await expect(page.locator(`[data-component="${name}"]`)).toBeVisible();
      await settle(page);
      hits.push(...(await audit(page, false)).map((h) => `${name}: ${h}`));
    }
    expect(hits).toEqual([]);
    expect(errors).toEqual([]);
  });

  test(`style guard ${scheme}: desktop panels`, async ({ page }) => {
    test.setTimeout(300_000);
    await page.emulateMedia({ colorScheme: scheme });
    const errors = collectErrors(page);
    const hits: string[] = [];
    for (const demo of PANEL_DEMOS) {
      const qs = new URLSearchParams({ ...demo.params, still: '1' }).toString();
      await page.goto('about:blank');
      await page.goto(`stack.html#${demo.path}?${qs}`);
      await expect(page.locator(`[data-surface-root="${demo.path.slice(1)}"]`)).toBeAttached();
      await settle(page);
      hits.push(...(await audit(page, true, true)).map((h) => `${demo.name}: ${h}`));
    }
    expect(hits).toEqual([]);
    expect(errors).toEqual([]);
  });

  // Shadows are for buttons and frames that show what lies in front; the bubble card and its tail cast none.
  test(`style guard ${scheme}: the bubble card casts no shadow`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    for (const demo of PANEL_DEMOS.filter((d) => d.path === '/bubble')) {
      const qs = new URLSearchParams({ ...demo.params, still: '1' }).toString();
      await page.goto('about:blank');
      await page.goto(`stack.html#/bubble?${qs}`);
      await expect(page.locator('[data-surface-root="bubble"]')).toBeAttached();
      await settle(page);
      const shadows = await page.locator('[data-bubble], [data-bubble] svg, [data-bubble] svg *').evaluateAll((els) =>
        els.flatMap((el) => {
          const s = getComputedStyle(el);
          return [s.boxShadow, s.filter, s.backdropFilter].filter((v) => v !== 'none').map((v) => `${el.tagName.toLowerCase()}: ${v}`);
        }),
      );
      expect(shadows, demo.name).toEqual([]);
    }
  });
}

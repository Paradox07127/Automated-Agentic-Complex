import { expect, test } from '@playwright/test';
import { CONSOLE_DEMOS } from '../../src/surfaces/desktop/cmd/console/demos.ts';
import { DESKTOP_DEMOS } from '../../src/surfaces/desktop/demos.ts';
import { audit, collectErrors, settle } from './shots.ts';

// Style guard of every desktop panel demo and every catalog component (the page demos are in smoke.spec.ts);
// the rules are in shots.ts audit. On the desktop panels, visible text is also drawn at an effective opacity >= 0.9.
// The catalog mount shows each component with all its demos side by side, so only the text and shadow rules apply there.
// Dark only: the light theme recolours shadows but keeps their geometry and the type sizes.

/** Every desktop panel demo, plus each 控制台 demo. */
const PANEL_DEMOS = [
  ...DESKTOP_DEMOS,
  ...Object.keys(CONSOLE_DEMOS).map((name) => ({
    name,
    path: '/console',
    params: { demo: name },
  })),
];
// The catalog and the panel demos are split over PARTS tests so the workers run them side by side.
const PARTS = 8;

// The game's art never ships in the repo: game-ui/ answers with an empty description and a 1 x 1 transparent picture.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
test.beforeEach(async ({ page }) => {
  await page.route('**/game-ui/**', (route) =>
    route.request().url().endsWith('.json')
      ? route.fulfill({ contentType: 'application/json', body: '{}' })
      : route.fulfill({ contentType: 'image/png', body: PIXEL }),
  );
});

for (let part = 0; part < PARTS; part++) {
  test(`style guard: every catalog component (${part + 1}/${PARTS})`, async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await page.goto('tests/fixtures/catalog/index.html#?');
    // src/i18n.ts awaits the display language at top level, so the catalog's module can finish after the load event.
    await page.waitForFunction(() => window.__EF_CATALOG__ !== undefined);
    const entries = await page.evaluate(() => window.__EF_CATALOG__ ?? []);
    expect(entries.length).toBeGreaterThan(0);
    const hits: string[] = [];
    // Every demo also renders without a console error or an uncaught exception.
    const errors: string[] = [];
    let current = '';
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`${current}: console: ${m.text()}`);
    });
    page.on('pageerror', (e) =>
      errors.push(`${current}: pageerror: ${e.message}`),
    );
    for (const { name } of entries.filter((_, i) => i % PARTS === part)) {
      current = name;
      await page.goto('about:blank');
      await page.goto(`tests/fixtures/catalog/index.html#?c=${name}&still=1`);
      await expect(page.locator(`[data-component='${name}']`)).toBeVisible();
      await settle(page);
      hits.push(...(await audit(page, false)).map((h) => `${name}: ${h}`));
    }
    expect(hits).toEqual([]);
    expect(errors).toEqual([]);
  });

  test(`style guard: desktop panels (${part + 1}/${PARTS})`, async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const errors = collectErrors(page);
    const hits: string[] = [];
    for (const demo of PANEL_DEMOS.filter((_, i) => i % PARTS === part)) {
      const qs = new URLSearchParams({ ...demo.params, still: '1' }).toString();
      await page.goto('about:blank');
      await page.goto(`stack.html#${demo.path}?${qs}`);
      await expect(
        page.locator(`[data-surface-root='${demo.path.slice(1)}']`),
      ).toBeAttached();
      await settle(page);
      hits.push(
        ...(await audit(page, true, true)).map((h) => `${demo.name}: ${h}`),
      );
      // Shadows are for buttons and frames that show what lies in front; the bubble card and its tail cast none.
      if (demo.path === '/bubble') {
        const shadows = await page
          .locator('[data-bubble], [data-bubble] svg, [data-bubble] svg *')
          .evaluateAll((els) =>
            els.flatMap((el) => {
              const s = getComputedStyle(el);
              return [s.boxShadow, s.filter, s.backdropFilter]
                .filter((v) => v !== 'none')
                .map((v) => `${el.tagName.toLowerCase()}: ${v}`);
            }),
          );
        hits.push(...shadows.map((h) => `${demo.name}: bubble ${h}`));
      }
    }
    expect(hits).toEqual([]);
    expect(errors).toEqual([]);
  });
}

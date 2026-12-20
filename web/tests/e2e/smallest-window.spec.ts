import { expect, test, type Page } from '@playwright/test';

// The smallest window (900×600), or the width where a column first narrows, with what the fake bridge cannot hand over put
// into the page: the longest names a row can carry, and the game's sprites on. Text stays inside its box and keeps its
// contrast on the ground it is drawn on.

async function open(page: Page, hash: string, width = 900, height = 600) {
  await page.setViewportSize({ width, height });
  await page.goto(`main.html#/${hash}`);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** WCAG contrast of two computed colours, `rgb(…)` or `color(srgb …)`. */
function contrast(a: string, b: string): number {
  const rgb = (c: string) => {
    const n = c.match(/[\d.]+/g)!.map(Number);
    return c.startsWith('color(') ? n.slice(0, 3) : n.slice(0, 3).map((v) => v / 255);
  };
  const lum = (c: string) => {
    const [r, g, b] = rgb(c).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

test('the day calendar keeps its date and count readable on every shade, and marks today and focus on the fullest one', async ({ page }) => {
  await open(page, 'overview?plugins=all&still=1&lang=en&range=30');
  const cells = await page.locator('[data-cal-day][data-l]').evaluateAll((all) =>
    all.map((c) => ({ l: c.getAttribute('data-l'), ink: getComputedStyle(c).color, bg: getComputedStyle(c).backgroundColor })),
  );
  expect(new Set(cells.map((c) => c.l))).toEqual(new Set(['1', '2', '3', '4']));
  for (const c of cells) expect(contrast(c.ink, c.bg), `level ${c.l}`).toBeGreaterThanOrEqual(4.5);

  // The fullest day can be today.
  const full = page.locator('[data-cal-day][data-l="4"]').first();
  await full.evaluate((c) => c.setAttribute('data-cur', ''));
  const mark = await full.evaluate((c) => ({ shadow: getComputedStyle(c).boxShadow, bg: getComputedStyle(c).backgroundColor }));
  expect(contrast(mark.shadow.match(/^(rgb|color)\([^)]*\)/)![0], mark.bg)).toBeGreaterThanOrEqual(3);
  await page.keyboard.press('Tab');
  await full.focus();
  const ring = await full.evaluate((c) => ({ outline: getComputedStyle(c).outlineColor, bg: getComputedStyle(c).backgroundColor, on: c.matches(':focus-visible') }));
  expect(ring.on).toBe(true);
  expect(contrast(ring.outline, ring.bg)).toBeGreaterThanOrEqual(3);
});

test('the hour panel foot wraps a day masked in every kind instead of running out of the panel', async ({ page }) => {
  await open(page, 'overview?plugins=all&still=1&lang=en');
  const kinds = page.getByRole('region', { name: 'By Hour' }).locator('em').filter({ hasText: '·' });
  const fit = await kinds.evaluate((em) => {
    em.textContent = 'Keys 3 · Email 2 · Phone 1 · Private keys 1 · Cards 1 · ID numbers 1 · SSN 1';
    const panel = em.closest('section')!.getBoundingClientRect();
    return { em: em.getBoundingClientRect().right, panel: panel.right };
  });
  expect(fit.em).toBeLessThanOrEqual(fit.panel);
});

for (const theme of ['light', 'dark'] as const) {
  test(`a stored failure's cause takes her bubble's ink under the game's sprites in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await open(page, 'chat?plugins=all&still=1&lang=en');
    const ink = await page.evaluate(() => {
      document.documentElement.dataset.kit = '';
      const rules = [...document.styleSheets].flatMap((s) => [...s.cssRules]) as CSSStyleRule[];
      const cls = (n: string) => rules.map((r) => r.selectorText ?? '').join(' ').match(new RegExp(`_${n}_[\\w-]+`))![0];
      const bub = [...document.querySelectorAll('[data-kind="ai"] [data-bub]')].at(-1)!;
      // The line TextMessage draws for a failed turn whose cause agentd's error log kept.
      const cause = document.createElement('p');
      cause.className = `${cls('ended')} ${cls('cause')}`;
      cause.textContent = 'upstream 529: overloaded_error';
      bub.append(cause);
      return { cause: getComputedStyle(cause).color, bubble: getComputedStyle(bub).color };
    });
    expect(ink.cause).toBe(ink.bubble);
  });
}

test('setup results keep a long failure inside its column, clear of its button, beside her figure', async ({ page }) => {
  // From this width her figure takes the left of the page and the results narrow.
  await open(page, 'onboarding?lang=ja', 1100, 700);
  const guide = page.locator('[data-page="onboarding"]');
  for (let i = 0; i < 3; i++) await guide.getByRole('button', { name: '次へ' }).click();
  const failed = '完了しませんでした。再試行し、失敗が続くときは ⓘ のエラーの種類を確認してください';
  // The voice row with the Breeze download's failure as its lamp.
  const row = guide.locator('[data-stub="StatusLamp"]').nth(2);
  await expect(row).toBeVisible();
  const fit = await row.evaluate((lamp, text) => {
    lamp.lastElementChild!.textContent = text;
    const cell = lamp.parentElement!;
    return { lamp: lamp.lastElementChild!.getBoundingClientRect().right, cell: cell.getBoundingClientRect().right, next: cell.nextElementSibling!.getBoundingClientRect().left };
  }, failed);
  expect(fit.lamp).toBeLessThanOrEqual(fit.cell + 0.5);
  expect(fit.lamp).toBeLessThanOrEqual(fit.next);
});

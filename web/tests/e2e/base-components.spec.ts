import { expect, test, type Page } from '@playwright/test';

// Base components in the component catalog; each demo opens from the catalog mount, tests/fixtures/catalog/index.html#?c=<Name>&d=<demo>.

const open = async (page: Page, c: string, d: string, extra = '') => {
  await page.goto('about:blank');
  await page.goto(`tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1${extra}`);
  await expect(page.locator(`[data-demo="${c}-${d}"]`)).toBeVisible();
};

test('Dialog: a long body scrolls while the footer stays on screen', async ({ page }) => {
  await open(page, 'Dialog', 'long');
  const dialog = page.getByRole('dialog');
  const body = dialog.locator('[data-part="body"]');
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  const foot = await dialog.locator('[data-part="foot"]').boundingBox();
  expect(foot!.y + foot!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
});

test('GameWheel: a two-word English slot name reads in full', async ({ page }) => {
  await open(page, 'GameWheel', 'ring');
  const name = page.locator('[role="menuitem"] > span:nth-child(2)').first();
  await name.evaluate((el) => {
    el.textContent = 'Stop collaborating';
  });
  expect(await name.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test('AlertTip: the app\'s reduce-motion switch skips its entrance', async ({ page }) => {
  await page.goto('tests/fixtures/catalog/index.html#?c=AlertTip&d=default');
  const tip = page.locator('[data-stub="AlertTip"]').first();
  await expect(tip).toBeVisible();
  const name = await tip.evaluate((el) => {
    document.documentElement.setAttribute('data-reduce-motion', '');
    return getComputedStyle(el).animationName;
  });
  expect(name).toBe('none');
});

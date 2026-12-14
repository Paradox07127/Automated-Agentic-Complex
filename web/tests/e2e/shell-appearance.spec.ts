import { expect, test, type Locator, type Page } from '@playwright/test';

// Main and the desktop panels follow the system appearance; the shell header and sidebar carry no decoration.

const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);

for (const [entry, ready] of [
  ['main.html#/overview?still=1', 'main[data-route-id="overview"]'],
  ['stack.html#/bubble?demo=thought&still=1', '[data-surface-root="bubble"]'],
] as const) {
  test(`${entry.split('#')[0]} data-theme follows the system appearance while open`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto(entry);
    await expect(page.locator(ready)).toBeAttached();
    await expect.poll(() => theme(page)).toBe('dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expect.poll(() => theme(page)).toBe('light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => theme(page)).toBe('dark');
  });
}

test('main theme= in the URL wins over the system appearance', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('main.html#/overview?still=1&theme=light');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await expect.poll(() => theme(page)).toBe('light');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('main.html#/overview?still=1&theme=dark');
  await expect(page.locator('main[data-route-id="overview"]')).toBeVisible();
  await expect.poll(() => theme(page)).toBe('dark');
});

test("Q and E step through the page's own tabs and wrap, do nothing while typing, and Esc goes home", async ({ page }) => {
  await page.goto('main.html#/settings?still=1');
  const tabs = page.getByRole('tablist', { name: '设置分组' });
  const selected = () => tabs.getByRole('tab', { selected: true });
  const all = await tabs.getByRole('tab').evaluateAll((els) => els.map((e) => e.getAttribute('title')!));
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[1]!);
  await page.keyboard.press('q');
  await page.keyboard.press('q');
  await expect(selected()).toHaveAttribute('title', all.at(-1)!);
  await page.keyboard.press('e');
  await expect(selected()).toHaveAttribute('title', all[0]!);
  await expect(page.locator('main[data-route-id="settings"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
  await page.goto('main.html#/chat?plugins=all&still=1');
  const input = page.getByRole('textbox', { name: '消息' });
  await input.click();
  await page.keyboard.type('qe');
  await page.keyboard.press('Escape');
  await expect(page.locator('main[data-route-id="chat"]')).toBeVisible();
  await expect(input).toHaveValue('qe');
});

test('focus follows the picked tab, so no tab that is not selected draws a ring after Q, E or another key', async ({ page }) => {
  await page.goto('main.html#/settings?still=1');
  const tabs = page.getByRole('tablist', { name: '设置分组' }).getByRole('tab');
  const ringed = () => tabs.evaluateAll((els) => els.filter((el) => el.getAttribute('aria-selected') !== 'true' && getComputedStyle(el).outlineStyle !== 'none').map((el) => el.getAttribute('title')));
  await tabs.nth(1).click();
  await page.keyboard.press('a');
  expect(await ringed()).toEqual([]);
  await page.keyboard.press('e');
  await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
  expect(await ringed()).toEqual([]);
});

test('tabs that do not fit show an arrow at that end, the arrow scrolls them into view, and a picked tab scrolls in', async ({ page }) => {
  // A 700 wide window leaves some of the settings tabs out.
  await page.setViewportSize({ width: 700, height: 600 });
  await page.goto('main.html#/settings?still=1');
  const nav = page.getByRole('navigation', { name: '主导航' });
  const prev = nav.getByRole('button', { name: '向左滚动页签' });
  const next = nav.getByRole('button', { name: '向右滚动页签' });
  const shown = (title: string) =>
    nav.locator(`[data-slot="tabs"] [role="tab"][title="${title}"]`).evaluate((el) => {
      const p = el.closest('[data-slot="tabs"]')!.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      return r.left >= p.left && r.right <= p.right;
    });
  await expect(next).toBeVisible();
  const all = await nav.locator('[data-slot="tabs"] [role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('title')!));
  const [first, last] = [all[0]!, all.at(-1)!];
  const plate = nav.locator('[data-slot="tabs"]');
  // A press has paged once the plate has moved and holds still across two frames.
  const press = async (arrow: Locator) => {
    const from = await plate.evaluate((el) => el.scrollLeft);
    await arrow.click();
    const rest = () => plate.evaluate((el, from) => new Promise<boolean>((r) => requestAnimationFrame(() => {
      const x = el.scrollLeft;
      requestAnimationFrame(() => r(x !== from && el.scrollLeft === x));
    })), from);
    await expect.poll(rest).toBe(true);
  };
  await expect(next).toBeVisible();
  await expect(prev).toBeHidden();
  expect(await shown(last)).toBe(false);
  // Each arrow press pages one plate width, until nothing is left on that side.
  for (let i = 0; i < 3 && (await next.isVisible()); i++) await press(next);
  await expect.poll(() => shown(last)).toBe(true);
  await expect(next).toBeHidden();
  await expect(prev).toBeVisible();
  for (let i = 0; i < 3 && (await prev.isVisible()); i++) await press(prev);
  await expect(next).toBeVisible();
  await expect.poll(() => shown(first)).toBe(true);
  await expect(prev).toBeHidden();
  // Q from the first group wraps to the last, which scrolls into view; its name is written in the cell.
  await page.keyboard.press('q');
  await expect(nav.getByRole('tab', { selected: true })).toHaveAttribute('title', last);
  await expect.poll(() => shown(last)).toBe(true);
  await expect(nav.getByRole('tab', { selected: true })).toContainText(last);
  await page.setViewportSize({ width: 1385, height: 770 });
  await expect(next).toBeHidden();
  await expect(prev).toBeHidden();
});

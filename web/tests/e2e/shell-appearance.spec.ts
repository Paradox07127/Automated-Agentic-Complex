import { expect, test, type Page } from '@playwright/test';

// Main and the desktop panels follow the system appearance.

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

for (const [asked, entry, part] of [
  ['switch', 'main.html#/overview?plugins=all', '[data-stub="GameSeg"] button'],
  ['system', 'main.html#/overview?plugins=all', '[data-stub="GameSeg"] button'],
  ['system', 'stack.html#/bubble?demo=thought', '[data-talk]'],
] as const) {
  test(`less motion asked by the ${asked} stops ${entry}, also while it is open`, async ({ page }) => {
    const moves = () => page.locator(part).first().evaluate((el) => getComputedStyle(el).transitionDuration !== '0s');
    await page.goto(entry);
    await expect.poll(moves).toBe(true);
    // The shell's preload sets the attribute for the switch 减少动效.
    if (asked === 'switch') await page.evaluate(() => document.documentElement.setAttribute('data-reduce-motion', ''));
    else await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(moves).toBe(false);
  });
}

test('less motion brings a card table key in at once', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('stack.html#/cards?demo=peek');
  const key = page.locator('[data-tone] > button').first();
  // Polled: the page may draw the card anew between finding the key and reading its style.
  await expect.poll(() => key.evaluate((el) => getComputedStyle(el).animationDuration)).toBe('0.001s');
});

test('a high-contrast theme leaves a slider its line and its handle over the opaque panel', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active', contrast: 'more' });
  await page.goto('stack.html#/camera?still=1');
  const slider = page.locator('[data-stub="Slider"]').first();
  const colors = await slider.evaluate((el) => {
    const fill = (e: Element) => getComputedStyle(e).backgroundColor;
    let panel: Element = el;
    while (fill(panel) === 'rgba(0, 0, 0, 0)') panel = panel.parentElement!;
    return [panel, ...el.querySelectorAll('i')].slice(0, 3).map(fill);
  });
  expect(new Set(colors).size, colors.join(' ')).toBe(3);
});

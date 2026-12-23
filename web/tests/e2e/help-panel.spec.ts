import { expect, test, type Page } from '@playwright/test';

async function open(page: Page) {
  await page.goto('main.html#/home?still=1');
  await expect(page.locator('main[data-route-id="home"]')).toBeVisible();
}

const panel = (page: Page) => page.getByRole('dialog', { name: '公告' });

test('an entry’s 去设置 to a feature’s row picks the feature on the canvas and lands on that row in its details', async ({ page }) => {
  await open(page);
  await page.evaluate(() => void window.dispatchEvent(new CustomEvent('agentic-complex:help-open', { detail: { entryId: 'no-voice' } })));
  await expect(panel(page).getByRole('tab', { name: /排障/ })).toHaveAttribute('aria-selected', 'true');
  await panel(page).getByRole('button', { name: '去设置' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  await expect(page.locator('[data-node="voice"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-tts');
  await expect(page.locator('[data-nav-hl]')).toBeInViewport();
});

test('the keyboard alone: arrows change tab and article, Esc closes and focus goes back', async ({ page }) => {
  await open(page);
  const back = page.getByRole('button', { name: /^公告，/ });
  await back.focus();
  await page.keyboard.press('Enter');
  const strip = panel(page).locator('[data-strip][aria-current]');
  await expect(strip).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(panel(page).getByRole('tab', { name: /使用手册/ })).toHaveAttribute('aria-selected', 'true');
  await expect(strip).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('快捷键');
  await expect(strip).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(back).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('tab', { name: /公告/ })).toHaveAttribute('aria-selected', 'true');
  await expect(strip).toBeFocused();
});

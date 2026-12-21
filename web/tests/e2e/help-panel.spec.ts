import { expect, test, type Locator, type Page } from '@playwright/test';

async function open(page: Page, route: string, query = '') {
  await page.goto('about:blank');
  await page.goto(`main.html#/${route}?still=1${query ? `&${query}` : ''}`);
  await expect(page.locator(`main[data-route-id="${route}"]`)).toBeVisible();
}

const panel = (page: Page) => page.getByRole('dialog', { name: '公告' });

async function help(page: Page, detail?: { tab?: string; entryId?: string }) {
  await page.evaluate((d) => void window.dispatchEvent(new CustomEvent('agentic-complex:help-open', { detail: d })), detail);
  await expect(panel(page)).toBeVisible();
}

/** Text in the window that runs past its own box or past the window's sides; a clamped title ends in an ellipsis. */
function overflow(dialog: Locator): Promise<string[]> {
  return dialog.evaluate((root) => {
    const box = root.getBoundingClientRect();
    const hits: string[] = [];
    for (const el of root.querySelectorAll<HTMLElement>('*')) {
      if (![...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0) continue;
      const clips = getComputedStyle(el).overflowX !== 'visible' && getComputedStyle(el).webkitLineClamp === 'none' && el.scrollWidth > el.clientWidth + 1;
      if (clips || r.left < box.left - 1 || r.right > box.right + 1) hits.push(`${el.tagName} "${el.textContent!.trim().slice(0, 24)}"`);
    }
    return hits;
  });
}

test('an entry’s 去设置 to a feature’s row picks the feature on the canvas and lands on that row in its details', async ({ page }) => {
  await open(page, 'home');
  await help(page, { entryId: 'no-voice' });
  await expect(panel(page).getByRole('tab', { name: /排障/ })).toHaveAttribute('aria-selected', 'true');
  await panel(page).getByRole('button', { name: '去设置' }).click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.locator('main[data-route-id="features"]')).toBeVisible();
  await expect(page.locator('[data-node="voice"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-nav-hl]')).toHaveAttribute('data-nav-target', 'set-tts');
  await expect(page.locator('[data-nav-hl]')).toBeInViewport();
});

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`every tab and the longest entry fit in the smallest window (${lang})`, async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await open(page, 'home', `lang=${lang}`);
    const dialog = page.locator('[role="dialog"]');
    for (const detail of [{ tab: 'notice' }, { tab: 'trouble' }, { entryId: 'first-steps' }, { entryId: 'permissions' }, { entryId: 'screen-live' }]) {
      await page.evaluate((d) => void window.dispatchEvent(new CustomEvent('agentic-complex:help-open', { detail: d })), detail);
      await expect(dialog.locator('article')).toBeVisible();
      expect(await overflow(dialog), JSON.stringify(detail)).toEqual([]);
    }
  });

test('the keyboard alone: arrows change tab and article, Esc closes and focus goes back', async ({ page }) => {
  await open(page, 'home');
  const back = page.getByRole('button', { name: /^公告/ });
  await back.focus();
  await page.keyboard.press('Enter');
  const strip = panel(page).locator('[data-strip][aria-current]');
  await expect(strip).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(panel(page).getByRole('tab', { name: /使用手册/ })).toHaveAttribute('aria-selected', 'true');
  await expect(strip).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(panel(page).getByRole('heading', { level: 2 })).toHaveText('快捷键一览');
  await expect(strip).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toHaveCount(0);
  await expect(back).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page).getByRole('tab', { name: /公告/ })).toHaveAttribute('aria-selected', 'true');
  await expect(strip).toBeFocused();
});

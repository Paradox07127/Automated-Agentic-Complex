import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// Her wheel on `stack.html#/cmd` (one level of 8 slots), and 快速输入, which opens in the bubble (`#/bubble`).

async function open(page: Page, params: Record<string, string>, path = '/cmd') {
  await page.goto('about:blank');
  await page.goto(`stack.html#${path}?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

/** 快速输入 in the bubble, opened by the fake bridge's `open input` command. */
const openInput = (page: Page, params: Record<string, string> = {}) => open(page, { ...params, mode: 'input' }, '/bubble');

test('wheel: 6 opens the chat page; Esc closes it', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '她的轮盘' }).press('Escape');
  await expect(page.getByRole('menu', { name: '她的轮盘' })).toHaveCount(0);

  await open(page, { mode: 'ring' });
  await page.getByRole('menu', { name: '她的轮盘' }).press('6');
  await expect(page).toHaveURL(/main\.html#\/chat/);
  expect(errors).toEqual([]);
});

/** The opening wheel with every animation held at `ms`; quickmenuIn keeps the content hidden for its first 250 ms. */
async function openAt(page: Page, ms: number, kit = false) {
  await page.goto('about:blank');
  await page.goto('stack.html#/cmd?mode=ring');
  await page.getByRole('menu', { name: '她的轮盘' }).waitFor();
  await page.evaluate(
    ([ms, kit]) => {
      if (kit) document.documentElement.dataset.kit = '';
      for (const a of document.getAnimations()) {
        a.pause();
        a.currentTime = ms;
      }
    },
    [ms, kit] as const,
  );
}

test('wheel: the first slot springs out as the wheel shows, not before', async ({ page }) => {
  await openAt(page, 250);
  const slot = page.getByRole('menuitem').first();
  expect(Number(await slot.evaluate((e) => getComputedStyle(e).opacity))).toBeLessThan(0.5);
});

test('wheel: under the game sprites the rings light when the line ring would', async ({ page }) => {
  await openAt(page, 400, true);
  const shown = await page.evaluate(() => {
    const ring = [...document.querySelectorAll('[data-stub="GameWheel"] i')].find((e) => getComputedStyle(e).backgroundImage.includes('cycle04'))!;
    let o = 1;
    for (let e: Element | null = ring; e && e.getAttribute('data-g') !== 'content'; e = e.parentElement) o *= Number(getComputedStyle(e).opacity);
    return o;
  });
  expect(shown).toBeLessThan(0.05);
});

test('快速输入: ⏎ while composing does not send; a sent line goes into the 通讯窗 log and the box starts afresh', async ({ page }) => {
  const errors = collectErrors(page);
  await openInput(page);
  const box = page.getByRole('textbox');
  await box.click();
  await box.fill('你好');
  await box.dispatchEvent('compositionstart', { data: '' });
  await box.press('Enter');
  await expect(page.getByRole('status')).toHaveCount(0);
  // A real input method takes this ⏎; the synthetic one only adds a line break.
  await expect(box).toHaveValue(/^你好\s*$/);
  await box.dispatchEvent('compositionend', { data: '' });
  await page.waitForTimeout(100);
  await box.press('Enter');
  await expect(page.locator('[data-comm-log]')).toContainText('你好');
  await expect(page.getByRole('textbox')).toHaveValue('');
  expect(errors).toEqual([]);
});

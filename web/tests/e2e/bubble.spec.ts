import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// The bubble beside her head (`stack.html#/bubble`) in every preset: nothing runs out sideways, no text under 13 px,
// and the bubble stays within 300 px. 快速输入 opens as the 通讯窗, in a 452 x 452 panel.

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

for (const [theme, text] of [['dark', 'rgb(237, 237, 237)'], ['light', 'rgb(22, 22, 22)']] as const) {
  test(`${theme} 通讯窗: the input takes the panel's theme, and nothing in the 420 px window runs out sideways`, async ({ page }) => {
    await open(page, { mode: 'input', theme });
    const comm = page.locator('[data-comm]');
    const dialog = comm.getByRole('dialog', { name: '快速输入' });
    await expect(dialog).toBeVisible();
    expect(await dialog.getByRole('textbox').evaluate((el) => getComputedStyle(el).color)).toBe(text);
    expect(await comm.evaluate((c) => [c.getBoundingClientRect().width, c.scrollWidth - c.clientWidth])).toEqual([420, 0]);
    expect(await page.locator('[data-surface-root="bubble"]').evaluate((r) => [r.getBoundingClientRect().width, r.getBoundingClientRect().height])).toEqual([452, 452]);
  });
}

test('demo=comm: two rounds in the log, the long answer whole, scrolled to its newest words with the top faded', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'input', demo: 'comm' });
  const log = page.locator('[data-comm-log]');
  await expect(log.locator(':scope > *')).toHaveCount(4);
  await expect(log).toHaveAttribute('data-fade', '');
  const at = await log.evaluate((el) => ({ over: el.scrollHeight > el.clientHeight, left: el.scrollHeight - el.scrollTop - el.clientHeight }));
  expect(at.over).toBe(true);
  expect(at.left).toBeLessThan(2);
  expect(await page.locator('[data-comm]').evaluate((c) => c.getBoundingClientRect().height)).toBeLessThanOrEqual(420);
  expect(errors).toEqual([]);
});

test('reply and the feedback icons show on hover; reply opens the 通讯窗 with the thought', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { demo: 'thought' });
  const card = page.locator('[data-bubble]');
  await card.hover();
  await expect(card.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  for (const name of ['有帮助', '减少此类提示']) await expect(card.getByRole('button', { name, exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: '更多操作' })).toHaveCount(0);
  await page.getByRole('button', { name: '回复', exact: true }).click();
  const comm = page.locator('[data-comm]');
  await expect(comm.getByRole('dialog', { name: '快速输入' })).toBeVisible();
  await expect(comm.locator('[data-comm-log]')).toContainText('测试又红了');
  await comm.getByRole('textbox').press('Escape');
  await expect(page.getByRole('dialog', { name: '快速输入' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('the tail leaves the card edge toward her head, on the bubble and on the confirm card', async ({ page }) => {
  await open(page, { demo: 'thought' });
  await expect(page.locator('[data-bubble]')).toHaveAttribute('data-tail', 'right');
  await open(page, { demo: 'confirm' });
  await expect(page.locator('[data-confirm]')).toHaveAttribute('data-tail', 'right');
});

test('an approval with a long summary and a long command keeps its decision row inside the card and the panel', async ({ page }) => {
  await open(page, { demo: 'confirm' });
  const card = page.locator('[data-confirm]');
  await expect(card).toBeVisible();
  // The demo's approval is short: its title, origin and command are made long in place.
  await card.evaluate((c) => {
    const long = (s: string, n: number) => Array.from({ length: n }, () => s).join('');
    c.querySelector('h4')!.textContent = long('在补桌面叠卡设计说明时运行构建脚本并清理旧产物，', 4);
    c.querySelector('h4 + p')!.textContent = long('Codex │ 补桌面叠卡的设计说明，', 3);
    c.querySelector('q')!.textContent = long('rm -rf build/ && swift build --configuration release && ', 6);
  });
  const panel = (await page.locator('[data-surface-root="bubble"]').boundingBox())!;
  const box = (await card.boundingBox())!;
  expect(box.height).toBeLessThanOrEqual(300);
  for (const name of ['详情', '拒绝', '批准']) {
    const b = (await card.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(b.y + b.height, name).toBeLessThanOrEqual(box.y + box.height);
    expect(b.y + b.height, name).toBeLessThanOrEqual(panel.y + panel.height);
  }
});

test('with nothing to say there is no bubble', async ({ page }) => {
  await open(page, {});
  await expect(page.locator('[data-surface-root="bubble"]')).toBeAttached();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  await expect(page.locator('[data-bubble], [data-confirm]')).toHaveCount(0);
});


import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// The bubble beside her head (`stack.html#/bubble`): its hover row, the confirm card's decision row, and 快速输入,
// which opens as the 通讯窗.

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('hovering and replying opens the 通讯窗 with the thought', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { demo: 'thought' });
  const card = page.locator('[data-bubble]');
  await card.hover();
  await expect(card.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回复', exact: true }).click();
  const comm = page.locator('[data-comm]');
  await expect(comm.getByRole('dialog', { name: '快速输入' })).toBeVisible();
  await expect(comm.locator('[data-comm-log]')).toContainText('测试又红了');
  await comm.getByRole('textbox').press('Escape');
  await expect(page.getByRole('dialog', { name: '快速输入' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('an approval with a long summary and a long command keeps its decision row inside the card and the panel', async ({ page }) => {
  await open(page, { demo: 'confirm' });
  const card = page.locator('[data-confirm]');
  await expect(card).toBeVisible();
  // The demo's approval is short: its title, origin and command are made long in place.
  await card.evaluate((c) => {
    const long = (s: string, n: number) => Array.from({ length: n }, () => s).join('');
    const q = c.querySelector('q')!;
    c.querySelector('[data-drag]')!.firstChild!.nodeValue = long('在补桌面叠卡设计说明时运行构建脚本并清理旧产物，', 4);
    q.parentElement!.firstChild!.nodeValue = long('Codex 想在「补桌面叠卡的设计说明」里运行，', 3);
    q.textContent = long('rm -rf build/ && swift build --configuration release && ', 6);
  });
  const panel = (await page.locator('[data-surface-root="bubble"]').boundingBox())!;
  const box = (await card.boundingBox())!;
  for (const name of ['拒绝', '批准']) {
    const b = (await card.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(b.y + b.height, name).toBeLessThanOrEqual(box.y + box.height);
    expect(b.y + b.height, name).toBeLessThanOrEqual(panel.y + panel.height);
  }
});

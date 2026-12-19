import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

// The bubble beside her head (`stack.html#/bubble`): its hover row, the confirm card's decision row, and 快速输入,
// which opens as the 通讯窗.

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('通讯窗: the white capsule is the same in both themes, and nothing in the 通讯窗 runs out sideways or past the panel', async ({ page }) => {
  const colors: string[] = [];
  for (const theme of ['dark', 'light']) {
    await open(page, { mode: 'input', theme });
    const capsule = page.locator('[data-comm]').getByRole('dialog', { name: '快速输入' });
    await expect(capsule).toBeVisible();
    colors.push(await capsule.getByRole('textbox').evaluate((el) => getComputedStyle(el).color));
    await open(page, { mode: 'input', demo: 'comm', theme });
    const comm = page.locator('[data-comm]');
    await expect(comm.getByRole('dialog', { name: '快速输入' })).toBeVisible();
    // ✕ sits on the corner, half out of the window by design; everything else stays inside its right edge.
    const close = comm.getByRole('button', { name: '关闭', exact: true });
    const out = await comm.evaluate((c) => {
      const right = c.getBoundingClientRect().right;
      const x = c.querySelector('[data-stub="CloseKey"]')!.parentElement!;
      return [...c.querySelectorAll('*')].filter((el) => !x.contains(el) && el.getBoundingClientRect().right > right + 0.5).length;
    });
    expect(out, theme).toBe(0);
    const panel = (await page.locator('[data-surface-root="bubble"]').boundingBox())!;
    for (const box of [(await comm.boundingBox())!, (await close.boundingBox())!]) {
      expect(box.x + box.width, theme).toBeLessThanOrEqual(panel.x + panel.width);
      expect(box.y, theme).toBeGreaterThanOrEqual(panel.y);
      expect(box.y + box.height, theme).toBeLessThanOrEqual(panel.y + panel.height);
    }
  }
  expect(colors[0]).toBe(colors[1]);
});

test('demo=stack: her three lines of one batch all show in the talk float, the newest last', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { demo: 'stack' });
  const rows = page.locator('[data-talk] [data-talk-row]');
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toContainText('整理成提交说明');
  // 回复 turns it into the 通讯窗 in place: same panel, the rows in the same order.
  const panel = (await page.locator('[data-surface-root="bubble"]').boundingBox())!;
  await page.locator('[data-talk]').getByRole('button', { name: '回复', exact: true }).click();
  const log = page.locator('[data-comm] [data-comm-log] > *');
  await expect(log).toHaveCount(3);
  await expect(log.first()).toContainText('构建失败在第 42 行');
  expect(await page.locator('[data-surface-root="bubble"]').boundingBox()).toEqual(panel);
  expect(errors).toEqual([]);
});

test('demo=comm: two rounds in the log, the long answer whole, scrolled to its newest words with the top faded', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { mode: 'input', demo: 'comm' });
  const log = page.locator('[data-comm-log]');
  await expect(log).toHaveAttribute('data-fade', '');
  const at = await log.evaluate((el) => ({ over: el.scrollHeight > el.clientHeight, left: el.scrollHeight - el.scrollTop - el.clientHeight }));
  expect(at.over).toBe(true);
  expect(at.left).toBeLessThan(2);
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


test('✕ of her bubble, of a notice strip, of the talk float and of the 通讯窗 rides the card’s top right corner, half out, and stays inside the panel', async ({ page }) => {
  // The talk float and the 通讯窗 have it on the window's corner, over the title band.
  const cards = [[{ demo: 'thought' }, '[data-bubble]'], [{ demo: 'done' }, '[data-strip]'], [{ demo: 'talk' }, '[data-talk]'], [{ mode: 'input', demo: 'comm' }, '[data-comm]']] as const;
  for (const [params, card] of cards) {
    await open(page, params);
    const box = page.locator(card).first();
    await box.hover();
    const close = box.getByRole('button', { name: '关闭', exact: true });
    await expect(close).toBeVisible();
    const c = (await box.boundingBox())!;
    const x = (await close.boundingBox())!;
    expect(x.y, card).toBeLessThan(c.y);
    expect(x.y + x.height, card).toBeGreaterThan(c.y);
    expect(x.x, card).toBeLessThan(c.x + c.width);
    expect(x.x + x.width, card).toBeGreaterThan(c.x + c.width);
    const panel = (await page.locator('[data-surface-root="bubble"]').boundingBox())!;
    expect(x.y, card).toBeGreaterThanOrEqual(panel.y);
    expect(x.x + x.width, card).toBeLessThanOrEqual(panel.x + panel.width);
  }
});

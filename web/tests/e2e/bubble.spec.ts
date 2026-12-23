import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/features.json' with { type: 'json' };
import { collectErrors } from './shots.ts';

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

for (const lang of ['zh-Hans', 'en', 'ja'])
  test(`a dangerous call with a long command shows its rule whole and keeps both decisions inside the card in ${lang}`, async ({ page }) => {
    await open(page, { demo: 'confirm-danger', lang });
    const card = page.locator('[data-confirm]');
    const alarm = card.locator('[data-risk]');
    await expect(alarm).toBeVisible();
    await alarm.evaluate((p, text) => void (p.textContent = text), en.approval.dangerRule.recursive_permissions);
    await card.locator('q').evaluate((q) => void (q.textContent = 'rm -rf build/ && swift build --configuration release && '.repeat(6)));
    expect(await alarm.evaluate((p) => p.scrollWidth <= p.clientWidth && p.scrollHeight <= p.clientHeight)).toBe(true);
    const [deny, allow] = await card.locator('[data-stub="PopWin"] > :last-child button').all();
    await allow!.click();
    await expect(allow!).toContainText(/确认批准|Confirm|承認確定/);
    const box = (await card.boundingBox())!;
    for (const key of [deny!, allow!]) {
      const b = (await key.boundingBox())!;
      expect(b.x).toBeGreaterThanOrEqual(box.x);
      expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width);
      expect(b.y + b.height).toBeLessThanOrEqual(box.y + box.height);
    }
  });

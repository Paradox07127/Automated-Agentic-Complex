import { expect, test, type Page } from '@playwright/test';
import en from '../../../protocol/i18n/en/features.json' with { type: 'json' };
import { collectErrors } from './shots.ts';

async function open(page: Page, params: Record<string, string>) {
  await page.goto('about:blank');
  await page.goto(`stack.html#/bubble?${new URLSearchParams({ ...params, still: '1' }).toString()}`);
}

test('hovering and replying grows the bubble into the talk window with the thought', async ({ page }) => {
  const errors = collectErrors(page);
  await open(page, { demo: 'thought' });
  const card = page.locator('[data-talk="bubble"]');
  await card.hover();
  await expect(card.getByRole('button', { name: '回复', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回复', exact: true }).click();
  const talk = page.locator('[data-talk="window"]');
  await expect(talk.getByRole('dialog', { name: '快速输入' })).toBeVisible();
  await expect(talk.getByRole('log')).toContainText('测试又红了');
  await talk.getByRole('textbox').press('Escape');
  await expect(page.getByRole('dialog', { name: '快速输入' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a line longer than the bubble holds opens the window and fills it between the two avatar columns', async ({ page }) => {
  await open(page, { demo: 'passage' });
  const talk = page.locator('[data-talk="window"]');
  await expect(talk).toBeVisible();
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running'));
  const [win, face, say] = await Promise.all([talk, talk.locator('[data-stub="CommFace"]'), talk.locator('[data-say]')].map(async (l) => (await l.boundingBox())!));
  const gutter = say!.x - win!.x;
  expect(gutter).toBeGreaterThanOrEqual(face!.x + face!.width - win!.x);
  // The user's column at the right is as wide as hers at the left, within the bubble's tail.
  expect(win!.x + win!.width - (say!.x + say!.width)).toBeLessThanOrEqual(gutter + 8);
  expect(await talk.getByRole('log').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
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

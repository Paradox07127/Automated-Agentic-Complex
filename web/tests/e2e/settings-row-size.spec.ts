import { expect, test, type Locator, type Page } from '@playwright/test';

// A settings row keeps its size while its switch flips: 已改动 and ↺, a state tag, a button beside the switch or a disabled switch's reason take no room from it.

const box = async (row: Locator) => {
  const [r, s] = [await row.boundingBox(), await row.getByRole('switch').first().boundingBox()];
  return { rowHeight: r!.height, rowWidth: r!.width, switchWidth: s!.width, switchLeft: s!.x - r!.x };
};

async function open(page: Page, group: string) {
  await page.goto(`main.html#/settings?plugins=all&group=${group}&still=1`);
  await page.locator('[data-row] [role=switch]').first().waitFor();
}

for (const [group, ids] of Object.entries({
  general: ['capHide', 'switchTitle', 'login', 'sysnotify'],
  behavior: ['beh.sit', 'beh.lean', 'beh.push', 'beh.touch', 'beh.pinch', 'beh.greet', 'beh.physics', 'beh.bubble', 'beh.hint'],
  render: ['rnd.batt', 'rnd.dof', 'rnd.sway', 'rnd.closeup'],
  perm: ['mute', 'actions', 'brief_weekly'],
  privacy: ['keys', 'mask'],
  about: ['update'],
}))
  test(`${group}: a row keeps its size when its switch flips and flips back`, async ({ page }) => {
    await open(page, group);
    for (const id of ids) {
      const row = page.locator(`[data-row="${id}"]`);
      const sw = row.getByRole('switch');
      const was = await box(row);
      const on = await sw.getAttribute('aria-checked');
      for (const next of [on === 'true' ? 'false' : 'true', on!]) {
        await sw.click();
        await expect(sw).toHaveAttribute('aria-checked', next);
        await expect.poll(() => box(row), { message: `${id} at ${next}` }).toEqual(was);
      }
    }
  });

test('免打扰时段 keeps its switch as wide and in place when it opens its ranges', async ({ page }) => {
  await open(page, 'perm');
  await page.locator('[data-row="speakWhen"]').getByRole('radio').last().click();
  const row = page.locator('[data-row="quiet_hours"]');
  const sw = row.getByRole('switch');
  const was = await box(row);
  const on = await sw.getAttribute('aria-checked');
  await sw.click();
  await expect(sw).toHaveAttribute('aria-checked', on === 'true' ? 'false' : 'true');
  expect(await box(row)).toEqual(was);
});

test('a switch that is off with a reason is as wide as one that works', async ({ page }) => {
  await open(page, 'privacy');
  const wide = (await box(page.locator('[data-row="keys"]'))).switchWidth;
  await page.goto('main.html#/settings?plugins=all&state=error&group=privacy&still=1');
  const sw = page.locator('[data-row="keys"]').getByRole('switch');
  await expect(sw).toHaveAttribute('aria-disabled', 'true');
  expect((await sw.boundingBox())!.width).toBe(wide);
});

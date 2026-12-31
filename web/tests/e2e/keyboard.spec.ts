import { expect, test, type Locator, type Page } from '@playwright/test';

const open = async (page: Page, hash: string) => {
  // A change of the hash alone keeps the page and its open form.
  await page.goto('about:blank');
  await page.goto(`main.html#/${hash}`);
  await page.waitForLoadState('networkidle');
};
const press = async (key: Locator) => {
  await key.focus();
  await key.press('Enter');
};
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true });

test.describe('a choice keeps the focus after it is saved', () => {
  for (const [title, hash, name] of [
    ['主动交互', 'features?plugins=all&perms=granted:all&item=plugins.light_ai', '均衡'],
    ['实时桌面协作', 'features?plugins=all&perms=granted:all&item=plugins.screen_live', '游戏风格'],
  ] as const)
    test(title, async ({ page }) => {
      await open(page, hash);
      const choice = page.getByRole('radio', { name, exact: true });
      await press(choice);
      await expect(choice).toHaveAttribute('aria-checked', 'true');
      await page.waitForTimeout(300);
      await expect(choice).toBeFocused();
    });
});

test('⌘F goes to the search box of the page that is open', async ({ page }) => {
  for (const [hash, name, tab] of [
    ['chat?plugins=all', '搜索话题'],
    ['tasks?plugins=all&tab=done', '搜索历史任务'],
    ['character?plugins=all&pane=mmd&songs=12', '搜索舞蹈'],
    ['character?plugins=all&pane=motion', '搜索动作'],
    ['character?plugins=all&pane=motion', '搜索表情', '表情'],
    ['character?plugins=all&pane=chain', '搜索片段或触发'],
  ] as const) {
    await open(page, `${hash}&still=1`);
    if (tab) await page.getByRole('tab', { name: tab }).click();
    const box = page.getByRole('textbox', { name, exact: true });
    await expect(box).toBeVisible();
    await page.keyboard.press('Meta+f');
    await expect.soft(box, name).toBeFocused({ timeout: 1000 });
  }
});

test('Q and E step through the tabs in the panels of 角色, and are letters in a field there', async ({ page }) => {
  for (const [hash, name] of [['character?pane=voice', '角色页签'], ['character?pane=motion', '角色页签'], ['character?pane=mmd&songs=12', '列表']] as const) {
    await open(page, `${hash}&plugins=all&still=1`);
    const selected = page.getByRole('tablist', { name }).getByRole('tab', { selected: true });
    const first = await selected.textContent();
    await page.keyboard.press('e');
    await expect(selected, hash).not.toHaveText(first!);
    await page.keyboard.press('q');
    await expect(selected, hash).toHaveText(first!);
    const field = page.getByRole('textbox').first();
    if (await field.count()) {
      await field.fill('');
      await field.press('e');
      await expect(field).toHaveValue('e');
      await expect(selected, hash).toHaveText(first!);
    }
  }
});

test('功能 on a small screen at 125% keeps keyboard targets clear of the details and the keys below', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 480 });
  await open(page, 'features?plugins=all&still=1');
  const nodes = page.locator('[data-node]');
  await nodes.first().focus();
  for (const target of await nodes.or(page.locator('[data-dock] button')).all()) {
    await expect(target).toBeFocused();
    await expect.poll(() => target.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })).toBe(true);
    await page.keyboard.press('Tab');
  }
  await page.locator('[data-node="voice"]').press('Enter');
  const details = page.getByRole('complementary', { name: '语音' });
  const off = details.getByRole('switch', { name: '语音', exact: true });
  await expect(off).toBeInViewport({ ratio: 1 });
  await off.focus();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(page.locator('[data-node="voice"]')).toBeFocused();
});

test('派发任务 on the tasks page puts the focus in the chat’s box, 新建定时任务 in its form', async ({ page }) => {
  await open(page, 'tasks?plugins=all&tab=sched');
  await press(button(page, '新建定时任务'));
  await expect(page.getByRole('form').getByRole('textbox', { name: '标题' })).toBeFocused();
  await open(page, 'tasks?plugins=all');
  await press(button(page, '派发任务'));
  await expect(page.getByRole('textbox', { name: '消息' })).toBeFocused();
});

test('the focus shows on 角色’s rail and on 主页’s two yellow keys', async ({ page }) => {
  for (const [hash, name] of [['character?plugins=all', '外观'], ['home?plugins=all', '快速输入'], ['home?plugins=all', '每日简报']] as const) {
    await open(page, `${hash}&still=1`);
    const key = button(page, name);
    const { x, y, width, height } = (await key.boundingBox())!;
    const clip = { x: x - 6, y: y - 6, width: width + 12, height: height + 12 };
    await page.keyboard.press('Shift');
    const rest = await page.screenshot({ clip });
    await key.focus();
    expect((await page.screenshot({ clip })).equals(rest), `${name} looks the same with and without the focus`).toBe(false);
  }
});

test('the focus stays in the list when the pressed control goes', async ({ page }) => {
  await open(page, 'tasks?plugins=all&tab=sched');
  await press(button(page, '取消提醒「交报销单」'));
  await expect(button(page, '取消提醒「交报销单」')).toHaveCount(0);
  await expect(button(page, /^周会/)).toBeFocused();

  const schedules = page.locator('[data-row^="schedule-"]');
  await schedules.nth(1).press('Enter');
  await press(button(page, '删除定时任务'));
  await page.getByRole('dialog').getByRole('button', { name: '删除' }).press('Enter');
  await expect(schedules).toHaveCount(1);
  await expect(schedules).toBeFocused();

  await open(page, 'memory?plugins=all&view=activity');
  await press(button(page, '否认'));
  await expect(button(page, '否认')).toHaveCount(0);
  await expect(page.locator('body')).not.toBeFocused();
});

test('a closed dialog gives the focus to what is left when its opener has gone', async ({ page }) => {
  await open(page, 'character?plugins=all');
  await press(button(page, '全部角色'));
  await press(page.getByRole('navigation', { name: '全部角色' }).getByRole('button', { name: '佩丽卡' }));
  await expect(page.getByRole('dialog', { name: /切换至/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: /切换至/ })).toHaveCount(0);
  await expect(page.locator('body')).not.toBeFocused();
});

test('the import window keeps the focus from its list to a row and back', async ({ page }) => {
  await open(page, 'character?plugins=all');
  await press(button(page, '导入角色'));
  const row = page.getByRole('dialog').getByRole('button', { name: '佩丽卡', exact: true });
  await press(row);
  await expect(page.getByRole('dialog').getByRole('switch')).toBeFocused();
  await press(button(page, '返回列表'));
  await expect(row).toBeFocused();
});

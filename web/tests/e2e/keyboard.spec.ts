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
    ['主动交互', 'features?plugins=all&perms=granted:all', '均衡'],
    ['排除名单', 'features?plugins=all&perms=granted:all&item=plugins.screen_awareness', '仅允许名单'],
    ['实时桌面协作', 'features?plugins=all&perms=granted:all&item=plugins.screen_live', '融入页面'],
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

test('功能 in the smallest window: Tab reaches every feature, Enter opens its details, whose key works, and Esc goes back to it', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await open(page, 'features?plugins=all&still=1');
  const nodes = page.locator('[data-node]');
  const names = await nodes.evaluateAll((all) => all.map((n) => (n as HTMLElement).dataset.node!));
  await nodes.first().focus();
  for (const name of names) {
    await expect(page.locator(`[data-node="${name}"]`)).toBeFocused();
    await expect(page.locator(`[data-node="${name}"]`)).toBeInViewport();
    await page.keyboard.press('Tab');
  }
  await page.locator('[data-node="voice"]').press('Enter');
  const details = page.getByRole('complementary', { name: '语音' });
  const off = details.getByRole('button', { name: '关闭', exact: true });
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
  for (const [hash, name] of [['character?plugins=all', '外观'], ['home?plugins=all', '打开对话'], ['home?plugins=all', '每日简报']] as const) {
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

  await page.locator('[data-row]').nth(1).press('Enter');
  await press(button(page, '删除定时任务'));
  await page.getByRole('dialog').getByRole('button', { name: '删除' }).press('Enter');
  await expect(page.locator('[data-row]')).toHaveCount(1);
  await expect(page.locator('[data-row]')).toBeFocused();

  await open(page, 'memory?plugins=all');
  const asks = page.locator('[data-ask] button');
  const denied = await asks.first().getAttribute('title');
  await press(button(page, '不记录'));
  await press(button(page, '撤销'));
  await expect(page.locator('[data-ask]').getByTitle(denied!)).toBeFocused();
  await press(button(page, '全部确认'));
  await expect(page.locator('[data-ask]')).toHaveCount(0);
  await expect(page.locator('body')).not.toBeFocused();

  await open(page, 'memory?plugins=all&view=pipeline&station=interp');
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
  await press(button(page, '导入角色…'));
  const row = page.getByRole('dialog').getByRole('button', { name: '佩丽卡', exact: true });
  await press(row);
  await expect(page.getByRole('dialog').getByRole('switch')).toBeFocused();
  await press(button(page, '返回列表'));
  await expect(row).toBeFocused();
});

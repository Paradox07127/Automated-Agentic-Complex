import { expect, test, type Page } from '@playwright/test';

// The heads row sits in the shell's top bar between the crumb and the bar's right end. 只看模型 and 角色管理 sit bottom
// left on 总览; in 只看模型 only its key there takes the pointer.

/** What takes the pointer at (x, y): a key by its name, else 'under'. */
const hit = (page: Page, x: number, y: number) =>
  page.evaluate(([x, y]) => {
    const key = document.elementFromPoint(x, y)?.closest('button');
    return key?.getAttribute('aria-label') ?? 'under';
  }, [x, y] as const);

for (const [w, h] of [[1280, 800], [900, 600]] as const) {
  test(`${w}×${h}: the heads row sits in the top bar between the crumb and the bar's right end, as tall as the bar`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto('main.html#/character?still=1&demo=ok');
    const bar = page.getByRole('navigation', { name: '主导航' });
    const row = bar.getByRole('group', { name: '角色头像' });
    await expect(row).toBeVisible();
    const heads = (await row.boundingBox())!;
    // The crumb's first level is her name; the heads row has her head too.
    const crumb = (await bar.getByRole('button', { name: '祀', exact: true }).first().boundingBox())!;
    const top = (await bar.boundingBox())!;
    expect(heads.x).toBeGreaterThanOrEqual(crumb.x + crumb.width);
    expect(heads.x + heads.width).toBeLessThanOrEqual(top.x + top.width);
    expect(heads.y).toBeGreaterThanOrEqual(top.y);
    expect(heads.y + heads.height).toBeLessThanOrEqual(top.y + top.height);
    // The page under the bar starts at its top: no band left for the row; the rail stands 8 to 24 px into the room.
    const panel = page.getByRole('navigation', { name: '角色分区' });
    expect((await panel.boundingBox())!.y).toBeLessThanOrEqual(top.y + top.height + 24);
  });
}

test('全部角色 and 只看模型 sit bottom left; in 只看模型 only the back key top left takes the pointer', async ({ page }) => {
  await page.goto('main.html#/character?still=1&demo=ok');
  const bare = page.getByRole('button', { name: '隐藏界面' });
  await expect(bare).toBeVisible();
  const manage = (await page.getByRole('button', { name: '全部角色' }).boundingBox())!;
  const eye = (await bare.boundingBox())!;
  const view = page.viewportSize()!;
  expect(eye.x).toBeLessThan(view.width / 4);
  expect(eye.y).toBeGreaterThan(view.height * 0.75);
  expect(eye.x).toBeGreaterThan(manage.x + manage.width / 2);
  expect(await hit(page, manage.x + manage.width / 4, manage.y + manage.height * 0.75)).toBe('全部角色');
  await bare.click();
  const back = page.getByRole('button', { name: '显示界面' });
  await expect(back).toBeVisible();
  const key = (await back.boundingBox())!;
  expect(key.x).toBeLessThan(view.width / 4);
  expect(key.y).toBeLessThan(view.height / 4);
  expect(await hit(page, manage.x + manage.width / 4, manage.y + manage.height * 0.75)).toBe('under');
  expect(await hit(page, eye.x + eye.width / 2, eye.y + eye.height / 2)).toBe('under');
  expect(await hit(page, key.x + key.width / 2, key.y + key.height / 2)).toBe('显示界面');
  await expect(page.getByRole('navigation', { name: '角色分区' })).toBeHidden();
});

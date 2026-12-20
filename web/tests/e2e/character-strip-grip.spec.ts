import { expect, test, type Page } from '@playwright/test';

/** What takes the pointer at (x, y): a key by its name, else 'under'. */
const hit = (page: Page, x: number, y: number) =>
  page.evaluate(([x, y]) => {
    const key = document.elementFromPoint(x, y)?.closest('button');
    return key?.getAttribute('aria-label') ?? 'under';
  }, [x, y] as const);

test('when the controls are hidden only the restore button takes the pointer', async ({ page }) => {
  await page.goto('main.html#/character?still=1&demo=ok');
  const bare = page.getByRole('button', { name: '隐藏界面' });
  await expect(bare).toBeVisible();
  const manage = (await page.getByRole('button', { name: '全部角色' }).boundingBox())!;
  const eye = (await bare.boundingBox())!;
  expect(await hit(page, manage.x + manage.width / 4, manage.y + manage.height * 0.75)).toBe('全部角色');
  await bare.click();
  const back = page.getByRole('button', { name: '显示界面' });
  await expect(back).toBeVisible();
  const key = (await back.boundingBox())!;
  expect(await hit(page, manage.x + manage.width / 4, manage.y + manage.height * 0.75)).toBe('under');
  expect(await hit(page, eye.x + eye.width / 2, eye.y + eye.height / 2)).toBe('under');
  expect(await hit(page, key.x + key.width / 2, key.y + key.height / 2)).toBe('显示界面');
  await expect(page.getByRole('navigation', { name: '角色分区' })).toBeHidden();
});

import { expect, test, type Page } from '@playwright/test';

// Base components in the component catalog; each demo opens from the catalog mount, tests/fixtures/catalog/index.html#?c=<Name>&d=<demo>.

const open = async (page: Page, c: string, d: string, extra = '') => {
  await page.goto('about:blank');
  await page.goto(`tests/fixtures/catalog/index.html#?c=${c}&d=${d}&still=1${extra}`);
  await expect(page.locator(`[data-demo="${c}-${d}"]`)).toBeVisible();
};

test('SRow: in a 420 px card the control column gives way so the title stays readable; a wide row gives the control its own width', async ({ page }) => {
  await open(page, 'SRow', 'selected');
  const row = page.locator('[data-demo="SRow-selected"] [data-stub="SRow"]');
  const measure = () =>
    row.evaluate((el) => ({
      title: el.querySelector('[id$="-title"]')!.getBoundingClientRect().width,
      ctl: (el.children[1] as HTMLElement).getBoundingClientRect().width,
      own: (el.children[1]!.firstElementChild as HTMLElement).getBoundingClientRect().width,
    }));
  await row.evaluate((el) => (el.style.width = '900px'));
  const wide = await measure();
  expect(wide.ctl).toBe(wide.own);
  await row.evaluate((el) => (el.style.width = '420px'));
  expect((await measure()).title).toBeGreaterThanOrEqual(140);
});

test('Dialog: a long body scrolls while the footer stays on screen', async ({ page }) => {
  await open(page, 'Dialog', 'long');
  const dialog = page.getByRole('dialog');
  const body = dialog.locator('[data-part="body"]');
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
  const foot = await dialog.locator('[data-part="foot"]').boundingBox();
  const box = await dialog.boundingBox();
  expect(foot && box && foot.y + foot.height <= box.y + box.height + 0.5).toBe(true);
});

test('Table: ↑↓ move the selection and the header sticks', async ({ page }) => {
  await open(page, 'Table', 'sticky');
  const grid = page.getByRole('grid', { name: '运行记录' });
  const rows = grid.locator('tbody tr');
  await rows.first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(rows.nth(2)).toHaveAttribute('aria-selected', 'true');
  await expect(rows.nth(2)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(rows.nth(1)).toHaveAttribute('aria-selected', 'true');

  const wrap = page.locator('[data-demo="Table-sticky"] [data-stub="Table"]');
  await wrap.evaluate((el) => {
    el.scrollTop = 120;
  });
  const head = await grid.getByRole('columnheader', { name: '任务' }).boundingBox();
  const top = await wrap.boundingBox();
  expect(Math.round(head?.y ?? -1)).toBe(Math.round(top?.y ?? -2));
});

test('GameTable rows sit on the header columns', async ({ page }) => {
  await page.goto('tests/fixtures/catalog/index.html#?c=GameTable&d=records&still=1');
  await expect(page.locator('[data-stub="GameTable"]').first()).toBeVisible();
  const table = page.locator('[data-stub="GameTable"]');
  const heads = await table.locator(':scope > div:first-child > span').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  const cells = await table.locator('[data-stub="ExpandRow"] [role="button"]').first().locator(':scope > *').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
  // After the centred chevron, each cell starts where its column name starts.
  expect(cells.slice(1)).toEqual(heads.slice(1, cells.length));
});

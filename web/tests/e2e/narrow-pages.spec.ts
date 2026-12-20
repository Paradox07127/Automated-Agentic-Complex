import { expect, test, type Locator, type Page } from '@playwright/test';

// Pages at the smallest window in the display languages whose words run longest: a line of text or controls stays inside
// its box instead of running under its neighbours, and a scroller leaves room for the focus ring of what it holds.

async function open(page: Page, hash: string) {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto(`main.html#/${hash}&still=1`);
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Descendants of `box` drawn past its left or right edge. */
function pastBox(box: Locator): Promise<string[]> {
  return box.evaluate((root) => {
    const b = root.getBoundingClientRect();
    return [...root.querySelectorAll('*')]
      .filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && (r.right > b.right + 1 || r.left < b.left - 1);
      })
      .map((e) => `${e.tagName.toLowerCase()} "${(e.textContent ?? '').trim().slice(0, 24)}"`);
  });
}

for (const lang of ['en', 'ja']) {
  test(`settings foot keeps the names waiting for a restart clear of its keys in ${lang}`, async ({ page }) => {
    await open(page, `settings?plugins=all&group=privacy&demo=pending&lang=${lang}`);
    const status = page.locator('[role="group"] [role="status"]').first();
    await expect(status).not.toBeEmpty();
    expect(await pastBox(status)).toEqual([]);
  });

  test(`dance library head keeps its title clear of the filters in ${lang}`, async ({ page }) => {
    await open(page, `character?pane=mmd&board=1&lang=${lang}`);
    const head = page.locator('[data-stub="SecHead"][data-variant="panel"]').first();
    await expect(head).toBeVisible();
    expect(await pastBox(head)).toEqual([]);
  });

  test(`MMD import keeps a long role name, its model and length inside the row in ${lang}`, async ({ page }) => {
    await open(page, `character?pane=mmd&board=1&lang=${lang}`);
    await page.getByRole('button', { name: /Import MMD|MMDをインポート/ }).first().click();
    const row = page.locator('label').filter({ hasText: 'SampleDancerA' }).first();
    await expect(row).toBeVisible();
    await row.evaluate((el) => {
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) (n as Text).data = (n as Text).data.replace('SampleDancerA', 'SampleDancerA_with_a_very_long_role_name_from_the_project');
    });
    expect(await pastBox(row)).toEqual([]);
  });
}

test('a delivered file cell keyboard focus ring is not clipped by the strip', async ({ page }) => {
  await open(page, 'tasks?plugins=all');
  const cell = page.locator('section button[aria-label$=" v2"]').first();
  await cell.focus();
  const clipped = await cell.evaluate((el) => {
    const s = getComputedStyle(el);
    const ring = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset);
    const r = el.getBoundingClientRect();
    const box = el.parentElement!.getBoundingClientRect();
    return { top: box.top - (r.top - ring), bottom: r.bottom + ring - box.bottom, left: box.left - (r.left - ring) };
  });
  expect(clipped.top).toBeLessThanOrEqual(0);
  expect(clipped.bottom).toBeLessThanOrEqual(0);
  expect(clipped.left).toBeLessThanOrEqual(0);
});

for (const lang of ['en', 'ja']) {
  test(`MMD page's desk and setlist switches keep each option's words inside it and in view in ${lang}`, async ({ page }) => {
    for (const width of [900, 1280]) {
      await open(page, `character?pane=mmd&board=1&plugins=all&lang=${lang}`);
      await page.setViewportSize({ width, height: 800 });
      const opts = page.locator('[data-stub="GameSeg"] [role="radio"]');
      await expect(opts.first()).toBeVisible();
      const cut = await opts.evaluateAll((els) =>
        els.flatMap((o) => {
          let clip: Element | null = o.parentElement;
          while (clip && getComputedStyle(clip).overflowX === 'visible') clip = clip.parentElement;
          const r = o.getBoundingClientRect();
          const hidden = clip != null && r.right > clip.getBoundingClientRect().right + 1;
          return o.scrollWidth > o.clientWidth + 1 || hidden ? [o.textContent] : [];
        }),
      );
      expect(cut, `${width}`).toEqual([]);
    }
  });

  test(`MMD import shows the lip-sync and camera picks in full in ${lang}`, async ({ page }) => {
    await open(page, `character?pane=mmd&board=1&lang=${lang}`);
    await page.getByRole('button', { name: /Import MMD|MMDをインポート/ }).first().click();
    const values = page.getByRole('dialog').locator('[data-stub="Select"] [data-prefix] + span');
    await expect(values.first()).toBeVisible();
    const cut = await values.evaluateAll((els) => els.slice(0, 2).filter((v) => v.scrollWidth > v.clientWidth + 1).map((v) => v.textContent));
    expect(cut).toEqual([]);
  });
}

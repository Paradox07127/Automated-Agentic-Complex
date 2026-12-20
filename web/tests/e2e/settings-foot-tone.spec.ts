import { expect, test } from '@playwright/test';

// The foot line's tone colours the description it shows, not the status tags inside that description.

test('a status tag inside a warning foot line keeps its own colour', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('main.html#/settings?plugins=all&group=privacy&lang=en&still=1');
  await page.waitForLoadState('networkidle');
  const tag = page.locator('[data-stub="StatusTag"]').first();
  await expect(tag).toBeVisible();
  // A row whose description holds a status tag, in the foot line with the error tone.
  await page.locator('[data-foot]').filter({ hasText: 'Redact Sensitive' }).hover();
  await expect(page.locator('[data-stub="SRowFoot"] > span')).toBeVisible();
  const colours = await page.evaluate(() => {
    const tag = document.querySelector('[data-stub="StatusTag"]')!;
    const foot = document.querySelector('[data-stub="SRowFoot"]')!;
    const desc = foot.querySelector(':scope > span')!;
    desc.append(' ', tag.cloneNode(true));
    foot.setAttribute('data-tone', 'bad');
    const text = (root: Element) => getComputedStyle(root.querySelector('[data-stub="StatusTag"] span')!).color;
    return { own: text(tag.parentElement!), inFoot: text(desc), desc: getComputedStyle(desc).color };
  });
  expect(colours.inFoot).toBe(colours.own);
  expect(colours.desc).not.toBe(colours.own);
});

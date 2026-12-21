import { expect, test, type Page } from '@playwright/test';
import { collectErrors } from './shots.ts';

const mail = (page: Page) => page.locator('main[data-route-id="inbox"]');

test('the 信箱 key on 主页 opens the mailbox, whose mail is then read; the back key returns', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('main.html#/home');
  await page.getByRole('button', { name: '信箱，1 封未读' }).click();
  await expect(mail(page)).toBeVisible();
  await expect(mail(page).getByText('全部已读').first()).toBeVisible();
  await expect(mail(page).locator('[data-stub="VersionMail"][data-on]')).toHaveCount(1);
  await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '回主页' }).click();
  await expect(page.getByRole('button', { name: '信箱', exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

/** Visible text, and keys, past their own box, the window, or a neighbour in the foot. */
function outside(page: Page): Promise<string[]> {
  return mail(page).evaluate((root) => {
    const out: string[] = [];
    const say = (e: Element) => `${e.tagName} "${(e.textContent ?? '').trim().slice(0, 30)}"`;
    if (document.documentElement.scrollWidth > innerWidth) out.push(`page ${document.documentElement.scrollWidth} wide`);
    for (const e of root.querySelectorAll<HTMLElement>('*')) {
      if (e.closest('[aria-hidden="true"], svg') || ![...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) continue;
      const r = e.getBoundingClientRect();
      if (r.width === 0) continue;
      const cut = getComputedStyle(e).textOverflow === 'ellipsis' && e.closest('[title]');
      if (r.left < 0 || r.right > innerWidth || (e.scrollWidth > e.clientWidth + 1 && e.clientWidth > 0 && !cut && getComputedStyle(e).display !== 'inline')) out.push(say(e));
    }
    const keys = [...root.querySelectorAll('[data-stub="Btn"]')].map((e) => e.getBoundingClientRect());
    keys.forEach((r, i) => {
      if (r.right > innerWidth - 24 || (i > 0 && r.left < keys[i - 1]!.right)) out.push(`key ${i} at ${r.left}–${r.right}`);
    });
    return out;
  });
}

for (const lang of ['zh-Hans', 'en', 'ja']) {
  test(`no text leaves its box at 800×600 with a long title in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await page.goto(`main.html#/inbox?still=1&lang=${lang}`);
    const rows = mail(page).locator('[data-stub="VersionMail"]');
    await expect(rows.first()).toBeVisible();
    await page.evaluate(() => {
      const long = 'Features that are switched off now show as locked keys, Do not disturb moves to the desktop ring, 关闭的功能显示为带锁的键、免打扰移到桌面轮盘';
      for (const t of document.querySelectorAll('[data-stub="VersionMail"] b, [data-page="inbox"] header > h2[title]')) t.textContent = long;
    });
    expect(await outside(page)).toEqual([]);
  });
}

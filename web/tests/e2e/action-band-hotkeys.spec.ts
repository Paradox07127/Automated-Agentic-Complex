import { expect, test, type Page } from '@playwright/test';
import { collectErrors, saveShot } from './shots.ts';

const THEMES = ['dark', 'light'] as const;
const suffix = (theme: (typeof THEMES)[number]) => `still=1${theme === 'light' ? '&theme=light' : ''}`;
const shot = (page: Page, name: string, theme: string) => saveShot(page, { path: `.shots/${test.info().project.name}/action-band-hotkeys-${name}-${theme}.png` });

for (const theme of THEMES) {
  test(`${theme}: the overview action band names the saved hotkeys`, async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(`main.html#/overview?plugins=daily_brief&${suffix(theme)}`);
    const band = page.getByRole('toolbar', { name: '常用操作' });
    await expect(band.getByRole('button', { name: /^快速输入/ })).toContainText('⌃Space');
    await expect(band).not.toContainText('⌃⌥Space');
    await shot(page, 'overview-menu', theme);
    expect(errors).toEqual([]);
  });

}

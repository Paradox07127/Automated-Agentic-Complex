import type { Locator, Page } from '@playwright/test';

/** Writes the screenshot only under EF_SHOTS=1: nothing compares these files, they are for looking at by hand. */
export async function saveShot(target: Page | Locator, options: { path: string; omitBackground?: boolean }): Promise<void> {
  if (process.env.EF_SHOTS === '1') await target.screenshot(options);
}

export function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console: ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  return errors;
}

export async function settle(page: Page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.playState === 'running' && a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

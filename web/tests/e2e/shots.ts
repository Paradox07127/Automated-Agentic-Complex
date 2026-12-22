import type { Locator, Page } from '@playwright/test';

/** Writes the screenshot only under EF_SHOTS=1: nothing compares these files, they are for looking at by hand. */
export async function saveShot(target: Page | Locator, options: { path: string; omitBackground?: boolean }): Promise<void> {
  if (process.env.EF_SHOTS === '1') await target.screenshot(options);
}

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** The game's art never ships in the repo: game-ui/ answers from `json` by file name (else an empty description) and a
 *  1 x 1 transparent picture; `missing` answers 404 for all of it. */
export async function stubGameArt(page: Page, json: Record<string, unknown> | 'missing' = {}) {
  await page.route('**/game-ui/**', (route) => {
    const url = route.request().url();
    if (json === 'missing') return route.fulfill({ status: 404, body: '' });
    if (!url.endsWith('.json')) return route.fulfill({ contentType: 'image/png', body: PIXEL });
    const name = Object.keys(json).find((k) => url.endsWith(k));
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(name ? json[name] : {}) });
  });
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

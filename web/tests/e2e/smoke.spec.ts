import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { audit, collectErrors, saveShot, settle } from './shots.ts';

// Route ids come from the directories with a route.ts (the registry enforces id === directory);
// each route's demo list is read from the running app's manifest. Every demo, dark and light, renders without errors
// and keeps the style rules of shots.ts audit.
const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const routeIds = readdirSync(`${srcDir}pages`, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(`${srcDir}pages/${e.name}/route.ts`))
  .map((e) => e.name);
const shotsDir = fileURLToPath(new URL('../../.shots/', import.meta.url));

for (const scheme of ['dark', 'light'] as const) {
  for (const id of routeIds) {
    test(`route ${id} ${scheme}: every demo renders without errors and keeps the style rules`, async ({ page }, info) => {
      test.setTimeout(300_000);
      const errors = collectErrors(page);
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto('main.html');
      const manifest = await page.evaluate(() => window.__EF_ROUTES__ ?? []);
      const route = manifest.find((r) => r.id === id);
      expect(route, `route ${id} is registered`).toBeTruthy();
      if (!route) return;
      expect(route.demos.length).toBeGreaterThan(0);
      const hits: string[] = [];
      for (const demo of route.demos) {
        const qs = new URLSearchParams({ ...demo.params, still: '1' }).toString();
        await page.goto('about:blank');
        await page.goto(`main.html#${route.path}?${qs}`);
        await expect(page.locator(`main[data-route-id="${id}"]`)).toBeVisible();
        await settle(page);
        hits.push(...(await audit(page)).map((h) => `${id}-${demo.name}: ${h}`));
        await saveShot(page, { path: `${shotsDir}${info.project.name}/${id}-${demo.name}-${scheme}.png` });
      }
      expect(hits).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

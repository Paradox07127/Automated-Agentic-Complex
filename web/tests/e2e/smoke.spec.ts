import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { audit, collectErrors, saveShot, settle } from './shots.ts';

// Route ids come from the directories with a route.ts (the registry enforces id === directory);
// each route's demo list is read from the running app's manifest. Every demo renders without errors and keeps the
// style rules of shots.ts audit; light is covered by each route's `theme: 'light'` demos.
const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const routeIds = readdirSync(`${srcDir}pages`, { withFileTypes: true })
  .filter(
    (e) => e.isDirectory() && existsSync(`${srcDir}pages/${e.name}/route.ts`),
  )
  .map((e) => e.name);
const shotsDir = fileURLToPath(new URL('../../.shots/', import.meta.url));
// Each route's demos are split over PARTS tests so the workers run them side by side.
const PARTS = 3;

for (const id of routeIds)
  for (let part = 0; part < PARTS; part++) {
    test(`route ${id} dark: every demo renders without errors and keeps the style rules (${part + 1}/${PARTS})`, async ({
      page,
    }, info) => {
      test.setTimeout(300_000);
      const errors = collectErrors(page);
      await page.goto('main.html');
      // src/i18n.ts awaits the display language at top level, so the route list can be set after the load event.
      await page.waitForFunction(() => window.__EF_ROUTES__ !== undefined);
      const manifest = await page.evaluate(() => window.__EF_ROUTES__ ?? []);
      const route = manifest.find((r) => r.id === id);
      expect(route, `route ${id} is registered`).toBeTruthy();
      if (!route) return;
      expect(route.demos.length).toBeGreaterThan(0);
      const hits: string[] = [];
      for (const demo of route.demos.filter((_, i) => i % PARTS === part)) {
        const qs = new URLSearchParams({
          ...demo.params,
          still: '1',
        }).toString();
        await page.goto('about:blank');
        await page.goto(`main.html#${route.path}?${qs}`);
        await expect(page.locator(`main[data-route-id='${id}']`)).toBeVisible();
        await settle(page);
        hits.push(
          ...(await audit(page)).map((h) => `${id}-${demo.name}: ${h}`),
        );
        await saveShot(page, {
          path: `${shotsDir}${info.project.name}/${id}-${demo.name}.png`,
        });
      }
      expect(hits).toEqual([]);
      expect(errors).toEqual([]);
    });
  }

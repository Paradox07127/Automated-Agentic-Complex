import { expect, test } from '@playwright/test';
import { settle } from './shots.ts';

// The edge ornaments and page marks are ground art: where one shares a point with a key, a field or words, the content is painted over it,
// and the lattice and the right edge's mark show through no half-clear box.
const PAGES = ['chat', 'character', 'character?pane=motion', 'character?pane=chain', 'memory', 'memory?view=projects', 'tasks', 'overview', 'features', 'features?view=list', 'settings', 'settings?group=behavior', 'settings?demo=search&q=a', 'onboarding', 'diag', 'trace', 'nope'];

for (const theme of ['dark', 'light'] as const)
  test(`ornaments lie under every page's content in ${theme}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1000, height: 640 });
    const over: string[] = [];
    const bare: string[] = [];
    let shown = 0;
    for (const at of PAGES) {
      await page.goto('about:blank');
      await page.goto(`main.html#/${at}${at.includes('?') ? '&' : '?'}plugins=all&still=1&theme=${theme}`);
      await page.locator('main [data-shell="content"] > *').first().waitFor();
      await settle(page);
      const r = await page.evaluate(() => {
        document.documentElement.dataset.kit = '';
        return new Promise<{ shown: number; over: string[] }>((done) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              const art = [...document.querySelectorAll<HTMLElement>('[data-stub="DecoLayer"] i, [data-stub="PageMark"]')].filter((e) => e.getClientRects().length > 0);
              for (const e of art) e.style.pointerEvents = 'auto';
              const over = new Set<string>();
              for (const e of document.querySelectorAll<HTMLElement>('[data-stub="DecoLayer"]')) {
                const { x, y, width, height } = e.getBoundingClientRect();
                if (width && (x || y || width !== innerWidth || height !== innerHeight)) over.add(`layer at ${x},${y} ${width}x${height}`);
              }
              for (const e of art) {
                const b = e.getBoundingClientRect();
                for (let x = b.left + 1; x < b.right; x += 8)
                  for (let y = b.top + 1; y < b.bottom; y += 8) {
                    const stack = document.elementsFromPoint(x, y);
                    const i = stack.indexOf(e);
                    const through = e.matches('[data-deco="lattice"], [data-deco="right"]') && stack.slice(0, Math.max(i, 0)).find((n) => {
                      const alpha = Number(/[,/] ?([\d.]+)\)$/.exec(getComputedStyle(n).backgroundColor.replace(/^rgb\(.*/, ''))?.[1] ?? 1);
                      return n.getBoundingClientRect().width < innerWidth * 0.9 && alpha > 0.02 && alpha < 0.9;
                    });
                    if (through) over.add(`${e.dataset.deco} through ${through.textContent!.trim().slice(0, 20)}`);
                    const under = i < 0 ? undefined : stack.slice(i + 1).find((n) => n.matches('button, input, a, label, h1, h2, h3, p, [role="switch"], [role="tab"]') && n.textContent !== '');
                    if (under) over.add(`${e.dataset.deco ?? 'mark'} over ${under.textContent!.trim().slice(0, 20)}`);
                  }
              }
              done({ shown: art.length, over: [...over] });
            }),
          ),
        );
      });
      if (r.shown === 0) bare.push(at);
      shown += r.shown;
      over.push(...r.over.map((o) => `${at}: ${o}`));
    }
    expect(bare).toEqual([]);
    expect(shown).toBeGreaterThan(PAGES.length);
    expect(over).toEqual([]);
  });

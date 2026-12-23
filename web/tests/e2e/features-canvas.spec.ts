import { expect, test } from '@playwright/test';

test('the voice card keeps every element inside the detail column at its narrowest width', async ({ page }) => {
  // 1280 wide: the column at its 460 px floor.
  for (const demo of ['voice-breeze', 'voice-breeze-api']) {
    await page.goto(`main.html#/features?demo=${demo}&item=svc_tts&still=1`);
    const side = page.locator('[data-guide="features-detail"]');
    await expect(side.locator('[data-row="svc_tts"]')).toBeVisible();
    const out = await side.evaluate((root) => {
      const edge = root.getBoundingClientRect().right;
      return {
        width: root.getBoundingClientRect().width,
        past: [...root.querySelectorAll('*')]
          .filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && r.right > edge + 0.5;
          })
          .map((el) => `${el.tagName.toLowerCase()} ${(el.textContent ?? '').trim().slice(0, 20)} +${Math.round(el.getBoundingClientRect().right - edge)}`),
      };
    });
    expect(out.width, demo).toBeGreaterThanOrEqual(460);
    expect(out.past, demo).toEqual([]);
  }
});

test('the features page comes to rest: no animation still runs a few seconds after it opens', async ({ page }) => {
  // A running animation on an SVG part repaints the page every frame, however still it looks.
  await page.goto('main.html#/features?plugins=all');
  await expect(page.locator('[data-guide="features-detail"] svg').first()).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => (a as CSSAnimation).animationName || a.id)), { timeout: 15_000 })
    .toEqual([]);
});

test('a switch the detail column stretches keeps its knob on the chosen half', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1');
  await page.locator('[data-node="screen_awareness"]').click();
  const switches = page.locator('aside [role="switch"], [role="complementary"] [role="switch"]');
  await expect(switches.first()).toBeVisible();
  const halves = await switches.evaluateAll((els) =>
    els.map((sw) => {
      const r = sw.getBoundingClientRect();
      const k = sw.querySelector('[data-part="knob"]')!.getBoundingClientRect();
      const mid = r.left + r.width / 2;
      return { on: sw.getAttribute('aria-checked') === 'true', left: k.left, right: k.right, mid };
    }),
  );
  expect(halves.some((h) => !h.on)).toBe(true);
  for (const h of halves) {
    // The knob covers exactly one half: 开 (left) when on, 关 (right) when off.
    if (h.on) expect(h.right).toBeLessThanOrEqual(h.mid + 1);
    else expect(h.left).toBeGreaterThanOrEqual(h.mid - 1);
  }
});

test('a canvas opened wide and narrowed to the smallest window refits its nodes clear of the detail column', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1&lang=en');
  await expect(page.locator('[data-node]').first()).toBeVisible();
  await page.setViewportSize({ width: 900, height: 600 });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const edge = document.querySelector('[data-guide="features-canvas"]')!.getBoundingClientRect().right;
        return [...document.querySelectorAll('[data-node]')].filter((n) => n.getBoundingClientRect().right > edge + 0.5).map((n) => n.getAttribute('data-node'));
      }),
    )
    .toEqual([]);
});

for (const [w, h] of [[1385, 770], [900, 600]] as const) {
  for (const lang of ['zh-Hans', 'en', 'ja']) {
    for (const theme of ['dark', 'light']) {
      test(`the canvas hint shows whole clear of the zoom bar or not at all at ${w}×${h} in ${lang} ${theme}`, async ({ page }) => {
        await page.setViewportSize({ width: w, height: h });
        await page.goto(`main.html#/features?plugins=all&still=1&lang=${lang}&theme=${theme}`);
        await expect(page.locator('[data-legend]')).toBeVisible();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        const at = () =>
          page.evaluate(() => {
            const box = document.querySelector('[data-guide="features-canvas"]')!;
            const hint = box.querySelector(':scope > span:last-child')!;
            const zoom = box.querySelector('[data-stub="CanvasZoomBar"]')!.getBoundingClientRect().left;
            return { shown: getComputedStyle(hint).visibility !== 'hidden', clear: hint.getBoundingClientRect().right <= zoom };
          });
        // At 1385 wide the Chinese hint has the room to show.
        if (w === 1385 && lang === 'zh-Hans') await expect.poll(at).toEqual({ shown: true, clear: true });
        else expect(await at()).not.toEqual({ shown: true, clear: false });
      });
    }
  }
}

for (const lang of ['zh-Hans', 'en', 'ja']) {
  for (const width of [1280, 1370, 1440]) {
    test(`the goal filters leave every section title clear on the first view at ${width} px in ${lang}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto(`main.html#/features?plugins=all&still=1&lang=${lang}`);
      await expect(page.locator('[data-group] [data-title]').first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const covered = await page.evaluate(() => {
        const bar = document.querySelector('[data-guide="features-canvas"] [role="group"]')!.getBoundingClientRect();
        return [...document.querySelectorAll('[data-group] [data-title]')]
          .filter((t) => {
            const r = t.getBoundingClientRect();
            return r.top < bar.bottom && r.bottom > bar.top && r.left < bar.right && r.right > bar.left;
          })
          .map((t) => t.textContent);
      });
      expect(covered).toEqual([]);
    });
  }
}

for (const lang of ['en', 'ja']) {
  test(`a node name cut short carries its full name as a title in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 600 });
    await page.goto(`main.html#/features?plugins=all&still=1&lang=${lang}`);
    await expect(page.locator('[data-node]').first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const bare = await page.locator('[data-node] b').evaluateAll((els) =>
      els.filter((b) => b.scrollWidth > b.clientWidth + 1 && b.closest('[title]')?.getAttribute('title') !== b.textContent).map((b) => b.textContent),
    );
    expect(bare.length).toBe(0);
  });

  test(`the detail column's keys stay on their own line clear of the values in ${lang}`, async ({ page }) => {
    await page.goto(`main.html#/features?plugins=all&still=1&lang=${lang}`);
    await page.locator('[data-node="screen_awareness"]').click();
    const keys = page.locator('[data-guide="features-detail"] [data-stub="SideKV"] dt');
    await expect(keys.first()).toBeVisible();
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const faults = await keys.evaluateAll((els) =>
      els.flatMap((dt) => {
        const r = dt.getBoundingClientRect();
        const lines = Math.round(r.height / parseFloat(getComputedStyle(dt).lineHeight));
        const fact = dt.closest('[data-look="facts"]') != null;
        return dt.scrollWidth > dt.clientWidth + 1 || (fact && lines > 1) ? [`${dt.textContent} ${dt.scrollWidth}>${dt.clientWidth} lines=${lines}`] : [];
      }),
    );
    expect(faults).toEqual([]);
  });
}

test('a browser automation permission not yet asked reads as optional, not as refused', async ({ page }) => {
  await page.goto('main.html#/features?plugins=all&still=1&lang=ja');
  await page.locator('[data-node="screen_awareness"]').click();
  const facts = page.locator('[data-guide="features-detail"] [data-stub="SideKV"][data-look="facts"]');
  await expect(facts).toContainText('オートメーション（ブラウザ） · 任意');
  await expect(facts).not.toContainText('未許可');
});

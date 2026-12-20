import { expect, test, type Page } from '@playwright/test';
import { inkReach } from '../../src/surfaces/desktop/inkBrush';

// Desktop overlays (`stack.html#/<panel>`) as the stylesheets lay them out: what covers a key, what leaves the window or its
// box, and whether words read over a white desktop.

const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** The game's art never ships in the repo: game-ui/ answers from `json` by file name (else an empty description) and a
 *  1 x 1 transparent picture; `missing` answers 404 for all of it. */
async function art(page: Page, json: Record<string, unknown> | 'missing' = {}) {
  await page.route('**/game-ui/**', (route) => {
    const url = route.request().url();
    if (json === 'missing') return route.fulfill({ status: 404, body: '' });
    if (!url.endsWith('.json')) return route.fulfill({ contentType: 'image/png', body: PIXEL });
    const name = Object.keys(json).find((k) => url.endsWith(k));
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(name ? json[name] : {}) });
  });
}

async function open(page: Page, hash: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.goto('about:blank');
  await page.goto(`stack.html#${hash}${hash.includes('?') ? '&' : '?'}still=1`);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
}

/** Text boxes of the elements matching `selector`, as [left, top, right, bottom] per line. */
const lines = (page: Page, selector: string) =>
  page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return [...r.getClientRects()].filter((b) => b.width > 0).map((b) => [b.left, b.top, b.right, b.bottom] as const);
    }),
  );

/** Each text line's contrast where its plate is thinnest (the right third of the line) on the rendered pixels: its brightest
 *  pixel against its ground, the darkest tenth's (bold glyphs fill much of a short word's box). */
async function contrastOverWhite(page: Page, selector: string): Promise<{ text: string; ratio: number }[]> {
  await page.addStyleTag({ content: 'html, body, #root { background: #fff !important; }' });
  await page.waitForTimeout(100);
  const png = (await page.screenshot()).toString('base64');
  return page.evaluate(
    async ([png, selector]) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const g = canvas.getContext('2d')!;
      g.drawImage(img, 0, 0);
      const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
      const out: { text: string; ratio: number }[] = [];
      for (const el of document.querySelectorAll(selector!)) {
        if (!el.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(el);
        for (const b of range.getClientRects()) {
          const x0 = Math.round(b.left + (b.width * 2) / 3), x1 = Math.round(b.right), y0 = Math.round(b.top), y1 = Math.round(b.bottom);
          if (x1 - x0 < 4 || y1 - y0 < 4) continue;
          const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data;
          const l: number[] = [];
          for (let i = 0; i < d.length; i += 4) l.push(0.2126 * lin(d[i]!) + 0.7152 * lin(d[i + 1]!) + 0.0722 * lin(d[i + 2]!));
          l.sort((a, c) => a - c);
          out.push({ text: (el.textContent ?? '').slice(0, 20), ratio: (l[l.length - 1]! + 0.05) / (l[Math.floor(l.length / 10)]! + 0.05) });
        }
      }
      return out;
    },
    [png, selector] as const,
  );
}

test('on a narrow table the draw and stand keys take a click anywhere on their face', async ({ page }) => {
  await art(page);
  // The demo seat's table is about 730 units each side of her cards: narrower than the keys' row.
  for (const [w, h] of [[1024, 576], [1920, 1080]] as const) {
    await open(page, '/cards?demo=turn', w, h);
    for (const name of ['抽牌', '停牌']) {
      const key = page.getByRole('button', { name, exact: true });
      const box = (await key.boundingBox())!;
      const missed = await key.evaluate((k, b) => {
        const out: string[] = [];
        for (let i = 0; i <= 8; i++)
          for (let j = 1; j <= 3; j++) {
            const x = b.x + 2 + ((b.width - 4) * i) / 8, y = b.y + (b.height * j) / 4;
            if (!k.contains(document.elementFromPoint(x, y))) out.push(`${Math.round(x)},${Math.round(y)}`);
          }
        return out;
      }, box);
      expect(missed, `${name} at ${w}x${h}`).toEqual([]);
    }
  }
});

test('without card art the names on the hand show inside the window', async ({ page }) => {
  await art(page, 'missing');
  await open(page, '/cards?demo=fan', 1024, 576);
  const hand = page.getByRole('list', { name: '你的手牌' });
  await expect(hand.getByText('梅花 A')).toBeVisible();
  for (const card of await lines(page, 'ol[aria-label="你的手牌"] li > span')) {
    expect(card.length).toBeGreaterThan(0);
    for (const [, , , bottom] of card) expect(bottom).toBeLessThanOrEqual(576);
  }
});

test('without card art a small card keeps its name to itself', async ({ page }) => {
  await art(page, 'missing');
  await open(page, '/cards?demo=settle&lang=en', 1024, 576);
  const summary = page.getByRole('region', { name: 'Round 2 points' });
  await expect(summary.getByText('A of spades')).toBeAttached();
  const spill = await summary.locator('li span').evaluateAll((els) =>
    els
      .filter((el) => el.children.length === 0 && /\bof\b/.test(el.textContent ?? ''))
      .flatMap((el) => {
        const card = el.getBoundingClientRect();
        const r = document.createRange();
        r.selectNodeContents(el);
        const drawn = getComputedStyle(el).overflow === 'visible';
        return [...r.getClientRects()].some((b) => drawn && (b.left < card.left - 1 || b.right > card.right + 1 || b.bottom > card.bottom + 1)) ? [el.textContent] : [];
      }),
  );
  expect(spill).toEqual([]);
});

test('a picked card-change option keeps its words inside its bar', async ({ page }) => {
  await art(page);
  for (const lang of ['en', 'ja']) {
    await open(page, `/cards?demo=change&lang=${lang}`, 1024, 576);
    const options = page.getByRole('radiogroup').first().getByRole('radio');
    await expect(options.first()).toBeVisible();
    for (let i = 0; i < (await options.count()); i++) {
      const option = options.nth(i);
      await option.click();
      await expect(option).toHaveAttribute('aria-checked', 'true');
      await option.evaluate((b) => Promise.all(b.getAnimations({ subtree: true }).map((a) => a.finished)));
      const fit = await option.evaluate((b) => {
        const box = b.getBoundingClientRect();
        const r = document.createRange();
        r.selectNodeContents(b.querySelector('span')!);
        const t = r.getBoundingClientRect();
        return { inside: t.top >= box.top - 1 && t.bottom <= box.bottom + 1, text: b.textContent, t: [t.top, t.bottom], box: [box.top, box.bottom] };
      });
      expect(fit.inside, JSON.stringify(fit)).toBe(true);
    }
  }
});

test('the info panel at 900 wide keeps each cell title on one line and the cap beside the ring', async ({ page }) => {
  await art(page);
  await open(page, '/cards?demo=turn', 900, 600);
  await page.getByRole('button', { name: '你的玩家信息' }).click();
  const dialog = page.getByRole('dialog', { name: '你的玩家信息' });
  for (const title of await lines(page, '[role="dialog"] dt')) expect(title.length).toBe(1);
  const cap = await dialog.locator('[data-cell="points"] dd').evaluate((dd) => {
    const ring = getComputedStyle(dd, '::before');
    const right = dd.getBoundingClientRect().left + parseFloat(ring.left) + parseFloat(ring.width);
    const r = document.createRange();
    r.selectNodeContents(dd.querySelector('small')!);
    return { right, text: Math.min(...[...r.getClientRects()].map((b) => b.left)) };
  });
  expect(cap.text, JSON.stringify(cap)).toBeGreaterThanOrEqual(cap.right);
});

// The smallest card art that reads, and shop words long enough to wrap many times on a good.
const RANKS = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), 'r.png']));
const FACE2D = {
  size: [206, 288], face: 'f.png', back: 'b.png', rank: RANKS,
  suit: Object.fromEntries(['spades', 'hearts', 'diamonds', 'clubs'].map((s) => [s, RANKS])),
  rank_color: Object.fromEntries(['spades', 'hearts', 'diamonds', 'clubs'].map((s) => [s, [1, 1, 1, 1]])),
};
const LONG = '抽牌时若这张牌为黑桃，本轮额外点数加一。结算时若手牌中有三张黑桃，牌库中随机两张数字牌的点数减一。';
const CATALOGUE = {
  relics: ['R85', 'R41', 'R96'].map((id) => ({ id, name: '长名字的祝福', description: LONG })),
  goods: ['FaceCardPack', 'FreeCardChange'].map((id) => ({ id, name: '商品', description: LONG })),
};

test('at 900 wide each good on the shelf shows its whole description and the rail its states on one line', async ({ page }) => {
  await art(page, { 'face2d.json': FACE2D, 'catalogue.json': CATALOGUE });
  await open(page, '/cards?demo=shop', 900, 600);
  await expect(page.getByText('长名字的祝福').first()).toBeVisible();
  const cut = await page.locator('li > button [id$="-desc"]').evaluateAll((els) => els.filter((d) => d.scrollHeight > d.clientHeight + 1).length);
  expect(cut).toBe(0);
  for (const state of await lines(page, 'li button > [data-state] > span')) expect(state.length).toBeLessThanOrEqual(1);
});

test('a long unbroken name stays inside the subtitle', async ({ page }) => {
  await open(page, '/bubble?demo=hidden', 1280, 720);
  const band = page.locator('[data-subtitle-band]');
  await expect(band).toBeVisible();
  const fit = await band.evaluate((root) => {
    const name = root.querySelector(':scope > div > p') as HTMLElement;
    name.textContent = 'A'.repeat(120);
    const r = document.createRange();
    r.selectNodeContents(name);
    return { root: root.getBoundingClientRect().right, text: Math.max(...[...r.getClientRects()].map((b) => b.right)) };
  });
  expect(fit.text, JSON.stringify(fit)).toBeLessThanOrEqual(fit.root);
});

test('a notice strip reads over a white window', async ({ page }) => {
  await open(page, '/bubble?demo=reminder', 1280, 720);
  await expect(page.getByText('16:00 组会：带上周报')).toBeVisible();
  const low = (await contrastOverWhite(page, '[data-strip] :is(p, b, span)')).filter((l) => l.ratio < 4.5);
  expect(low).toEqual([]);
});

test('the subtitle reads over a white desktop', async ({ page }) => {
  await open(page, '/bubble?demo=hidden', 1280, 720);
  await expect(page.locator('[data-subtitle-band]')).toBeVisible();
  const low = (await contrastOverWhite(page, '[data-subtitle-band] p, [data-subtitle]')).filter((l) => l.ratio < 4.5);
  expect(low).toEqual([]);
});

test('an ink drop has room for its splat at its largest, turned any way', () => {
  // The splat is a square of half side r, up to 1.12 r while it lands; turned 45° its corners reach √2 times that.
  const r = 40;
  expect(inkReach([], [{ c: { x: 0, y: 0 }, r, cell: 1, turn: Math.PI / 4, at: 0 }])).toBeGreaterThanOrEqual(r * 1.12 * Math.SQRT2);
});

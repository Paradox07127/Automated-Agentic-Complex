import { expect, test, type Locator } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  // Synthetic textures keep the real card renderer independent of the optional art package.
  const textures = await page.evaluate(() => {
    const png = (...colors: string[]) => {
      const canvas = document.createElement('canvas');
      canvas.width = colors.length;
      canvas.height = 1;
      const ctx = canvas.getContext('2d')!;
      colors.forEach((color, x) => {
        ctx.fillStyle = color;
        ctx.fillRect(x, 0, 1, 1);
      });
      return canvas.toDataURL().split(',')[1]!;
    };
    return { base: png('grey'), clear: png('transparent'), lut: png('red', 'lime', 'blue') };
  });
  const map = (png: string) => ({ png, scale: [1, 1], offset: [0, 0] });
  const side = (rainbow: boolean) => ({
    keywords: rainbow ? ['_PLAYINGCARD_RAINBOW'] : [],
    properties: {
      _BaseColor: [1, 1, 1, 1], _BaseColorMap: map('base.png'), _RainbowLUT: map('lut.png'), _RainbowNoise: map('base.png'),
      _RainbowTint: [1, 1, 1, 1], _RainbowIntensity: 0.6, _RainbowLutFlowSpeed: 0.5,
      _RainbowAffectBaseColor: 0.5, _RainbowAffectEmissive: 1,
    },
  });
  const rank = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [i + 1, 'clear.png']));
  const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
  const faces = {
    size: [206, 288], face: 'base.png', back: 'base.png', rank,
    suit: Object.fromEntries(suits.map((s) => [s, rank])),
    joker: { rank: 'clear.png', little: 'clear.png', big: 'clear.png' },
    rank_color: Object.fromEntries(suits.map((s) => [s, [0, 0, 0, 1]])),
    styles: { colorful: { front: side(true), back: side(false) }, gold: { front: side(false), back: side(false) } },
  };
  await page.route('**/game-ui/**', (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!;
    if (name.endsWith('.json')) return route.fulfill({ json: name === 'face2d.json' ? faces : { relics: [], goods: [], enhances: [], card_changes: [], effect_types: {} } });
    const image = name === 'base.png' ? textures.base : name === 'lut.png' ? textures.lut : textures.clear;
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') });
  });

  await page.goto('stack.html#/cards?demo=peek');
});

/** The middle pixel of a card's canvas; null until it is drawn. */
const colour = (canvas: Locator) => canvas.evaluate((element) => {
  const c = element as HTMLCanvasElement;
  if (!c.width || !c.height) return null;
  const [r, g, b, a] = c.getContext('2d')!.getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
  return a ? [r, g, b].join(',') : null;
});

async function animates(canvas: Locator) {
  const colors = new Set<string>();
  await expect.poll(async () => {
    const color = await colour(canvas);
    if (color) colors.add(color);
    return colors.size;
  }).toBeGreaterThan(1);
}

test('the enhanced card animates while the plain and gold cards stay static', async ({ page }) => {
  await animates(page.getByRole('dialog').locator('[data-enh="colorful"] canvas'));
  await expect(page.locator('[data-enh="gold"]').first()).toBeVisible();
  await expect(page.locator('[data-suit="clubs"]:not([data-enh])').first()).toBeVisible();
  await expect(page.locator('[data-enh="gold"] canvas, [data-suit="clubs"]:not([data-enh]) canvas')).toHaveCount(0);
});

test('the table blurs and its cards stand still under a choice, and both come back once it is folded away', async ({ page }) => {
  const held = page.locator('[data-region] [data-enh="colorful"] canvas').first(), offered = page.getByRole('dialog').locator('[data-enh="colorful"] canvas');
  const blurred = () => held.evaluate((el) => {
    for (let e: Element | null = el; e; e = e.parentElement) if (getComputedStyle(e).filter.includes('blur')) return true;
    return false;
  });
  await animates(offered);
  await expect.poll(() => colour(held)).not.toBeNull();
  const still = await colour(held);
  await animates(offered);
  expect(await colour(held)).toBe(still);
  expect(await blurred()).toBe(true);
  await page.getByRole('button', { name: '收起' }).click();
  await animates(held);
  expect(await blurred()).toBe(false);
});

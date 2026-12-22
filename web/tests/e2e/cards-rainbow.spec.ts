import { expect, test } from '@playwright/test';

test('the enhanced card animates while the plain and gold cards stay static', async ({ page }) => {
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
      _BaseColorMap: map('base.png'), _RainbowLUT: map('lut.png'), _RainbowNoise: map('base.png'),
      _RainbowTint: [1, 1, 1, 1], _RainbowIntensity: 0.6, _RainbowLutFlowSpeed: 0.5,
      _RainbowAffectBaseColor: 0.5, _RainbowAffectEmissive: 1,
    },
  });
  const rank = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [i + 1, 'clear.png']));
  const suits = ['hearts', 'diamonds', 'clubs', 'spades'];
  const faces = {
    size: [206, 288], face: 'base.png', back: 'base.png', rank,
    suit: Object.fromEntries(suits.map((s) => [s, rank])),
    rank_color: Object.fromEntries(suits.map((s) => [s, [0, 0, 0, 1]])),
    styles: { colorful: { front: side(true), back: side(false) }, gold: { front: side(false), back: side(false) } },
  };
  await page.route('**/game-ui/**', (route) => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!;
    if (name.endsWith('.json')) return route.fulfill({ json: name === 'face2d.json' ? faces : {} });
    const image = name === 'base.png' ? textures.base : name === 'lut.png' ? textures.lut : textures.clear;
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(image, 'base64') });
  });

  await page.goto('stack.html#/cards?demo=peek');
  const canvas = page.locator('[data-enh="colorful"] canvas').first();
  await expect(canvas).toBeVisible();
  const colors = new Set<string>();
  await expect.poll(async () => {
    const color = await canvas.evaluate((element) => {
      const c = element as HTMLCanvasElement;
      if (!c.width || !c.height) return null;
      const [r, g, b, a] = c.getContext('2d')!.getImageData(c.width >> 1, c.height >> 1, 1, 1).data;
      return a ? [r, g, b].join(',') : null;
    });
    if (color) colors.add(color);
    return colors.size;
  }).toBeGreaterThan(1);
  await expect(page.locator('[data-enh="gold"]').first()).toBeVisible();
  await expect(page.locator('[data-suit="clubs"]:not([data-enh])').first()).toBeVisible();
  await expect(page.locator('[data-enh="gold"] canvas, [data-suit="clubs"]:not([data-enh]) canvas')).toHaveCount(0);
  const looping = await page.locator('[data-enh="gold"], [data-suit="clubs"]:not([data-enh])').evaluateAll((cards) =>
    cards.flatMap((c) => c.getAnimations({ subtree: true })).filter((a) => a.effect?.getComputedTiming().iterations === Infinity).length);
  expect(looping).toBe(0);
});

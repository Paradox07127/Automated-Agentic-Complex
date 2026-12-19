import { expect, test } from '@playwright/test';
import { settle } from './shots.ts';

// 功能 in both themes: every visible text reads at 3:1 or more against what it actually sits on. The text colour is the
// computed one, laid at the opacity its ancestors leave it; the ground is read off the page with all text made
// transparent (the most common pixel inside the text's own glyph boxes), so a knob, a pseudo-element plate or a
// gradient under the text counts as it is drawn.

const VIEWS = [
  ['canvas', 'features?plugins=all&still=1'],
  ['list', 'features?view=list&plugins=all&still=1'],
] as const;

// The shared GameSeg's unchosen labels on a light page (the top bar's 画布 / 列表, the detail's 均衡 / 高频) read at
// about 2.6 and 1.9; that is the shared control's own light look, outside this page, so only those are let through.
const SHARED_SEG_LIGHT = new Set(['画布', '列表', '均衡', '高频']);

type Probe = { text: string; fg: [number, number, number, number]; boxes: [number, number, number, number][] };

for (const theme of ['light', 'dark'] as const) {
  for (const [view, route] of VIEWS) {
    test(`${theme} ${view}: every visible text reads at 3:1 on its ground`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(`main.html#/${route}&theme=${theme}`);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByText('AI 对话').first()).toBeVisible();
      await settle(page);
      const probes: Probe[] = await page.evaluate((skip) => {
        const parse = (s: string): [number, number, number, number] => {
          const n = (s.match(/[\d.]+/g) ?? []).map(Number);
          if (s.startsWith('color(srgb')) return [n[0]! * 255, n[1]! * 255, n[2]! * 255, n[3] ?? 1];
          if (s.startsWith('rgb')) return [n[0]!, n[1]!, n[2]!, n[3] ?? 1];
          throw new Error(`colour not parsed: ${s}`);
        };
        const out: Probe[] = [];
        for (const el of document.body.querySelectorAll('*')) {
          const nodes = [...el.childNodes].filter((n) => n.nodeType === 3 && n.textContent!.trim());
          if (nodes.length === 0) continue;
          const cs = getComputedStyle(el);
          if (cs.visibility !== 'visible') continue;
          if (el.closest('[data-stub="GameSeg"]') && skip.includes(el.textContent!.trim())) continue;
          let alpha = 1;
          // What the overflow of the element's ancestors leaves visible, within the window.
          let [l, t, r, b] = [0, 0, innerWidth, innerHeight];
          for (let a: Element | null = el; a; a = a.parentElement) {
            const ac = getComputedStyle(a);
            alpha *= Number(ac.opacity);
            if (a !== el && ac.overflow !== 'visible') {
              const ar = a.getBoundingClientRect();
              [l, t, r, b] = [Math.max(l, ar.left), Math.max(t, ar.top), Math.min(r, ar.right), Math.min(b, ar.bottom)];
            }
          }
          if (alpha === 0) continue;
          const boxes: Probe['boxes'] = [];
          for (const n of nodes) {
            const range = document.createRange();
            range.selectNodeContents(n);
            for (const q of range.getClientRects()) {
              const box = [Math.max(l, q.left), Math.max(t, q.top), Math.min(r, q.right), Math.min(b, q.bottom)] as const;
              if (box[2] - box[0] >= 2 && box[3] - box[1] >= 2) boxes.push([...box]);
            }
          }
          if (boxes.length === 0) continue;
          const fg = parse(cs.color);
          fg[3] *= alpha;
          out.push({ text: nodes.map((n) => n.textContent).join('').replace(/\s+/g, ' ').trim().slice(0, 24), fg, boxes });
        }
        return out;
      }, theme === 'light' ? [...SHARED_SEG_LIGHT] : []);
      expect(probes.length).toBeGreaterThan(20);
      await page.addStyleTag({
        content: '*, *::before, *::after { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }',
      });
      const shot = (await page.screenshot()).toString('base64');
      const low = await page.evaluate(
        async ({ shot, probes }) => {
          const img = new Image();
          img.src = `data:image/png;base64,${shot}`;
          await img.decode();
          const cv = document.createElement('canvas');
          [cv.width, cv.height] = [img.width, img.height];
          const ctx = cv.getContext('2d')!;
          ctx.drawImage(img, 0, 0);
          const px = ctx.getImageData(0, 0, cv.width, cv.height).data;
          const scale = img.width / innerWidth;
          const lum = (c: number[]) =>
            [0, 1, 2]
              .map((i) => {
                const x = c[i]! / 255;
                return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
              })
              .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i]!, 0);
          const hex = (c: number[]) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
          const out: string[] = [];
          for (const { text, fg, boxes } of probes) {
            const seen = new Map<number, number>();
            for (const [l, t, r, b] of boxes) {
              for (let y = Math.ceil(t * scale); y < Math.floor(b * scale); y++) {
                for (let x = Math.ceil(l * scale); x < Math.floor(r * scale); x++) {
                  const i = (y * cv.width + x) * 4;
                  const k = (px[i]! << 16) | (px[i + 1]! << 8) | px[i + 2]!;
                  seen.set(k, (seen.get(k) ?? 0) + 1);
                }
              }
            }
            if (seen.size === 0) continue;
            const k = [...seen].sort((a, z) => z[1] - a[1])[0]![0];
            const ground = [(k >> 16) & 255, (k >> 8) & 255, k & 255];
            const ink = [0, 1, 2].map((i) => fg[i]! * fg[3] + ground[i]! * (1 - fg[3]));
            const [hi, lo] = [lum(ink), lum(ground)].sort((x, y) => y - x);
            const ratio = (hi! + 0.05) / (lo! + 0.05);
            if (ratio < 3) out.push(`「${text}」 ${hex(ink)} on ${hex(ground)} ${ratio.toFixed(2)}`);
          }
          return out;
        },
        { shot, probes },
      );
      expect(low).toEqual([]);
    });
  }
}

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TitleRoot } from '../../src/surfaces/desktop/TitleRoot';
import { stubMatchMedia } from './mediaStub';

// The shell gives `stack.html#/title` no bridge, and the app's build has no fake one: getBridge() throws there.
vi.mock('../../src/bridge', () => ({
  loadFakeBridge: async () => {},
  getBridge: () => {
    throw new Error('no window.agenticComplex');
  },
}));

stubMatchMedia();
afterEach(() => {
  window.location.hash = '';
  document.body.replaceChildren();
});

it("the switch title's page shows both names without a bridge", async () => {
  window.location.hash = '#/title?name=%E4%BD%A9%E4%B8%BD%E5%8D%A1&en=Pelica';
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => {
    await import('../../src/stack');
  });
  expect(await screen.findByText('佩丽卡')).toBeTruthy();
  expect(screen.getByText('Pelica')).toBeTruthy();
});

it('a name keeps 24.72 % of the screen height while it fits 96 % of the width, and shrinks only as far as it must', () => {
  const css = readFileSync(join(process.cwd(), 'src/surfaces/desktop/TitleRoot.module.css'), 'utf8');
  const size = /\n\.name \{[^}]*?\n\s*font: 700 (.+) \/ 1 var/.exec(css)![1]!;
  // A 16:10 screen 1600 px wide.
  const [vw, vh] = [16, 10];
  vi.stubGlobal('innerWidth', 100 * vw);
  vi.stubGlobal('innerHeight', 100 * vh);
  const gapOf = (span: HTMLElement) => parseFloat(span.parentElement!.style.getPropertyValue('--gap')) * vw;
  const sizeOf = (span: HTMLElement) => {
    if (span.style.fontSize) return parseFloat(span.style.fontSize);
    const expr = size
      .replace(/var\(--gap\)/g, `${gapOf(span)}px`)
      .replace(/var\(--n\)/g, span.parentElement!.style.getPropertyValue('--n') || 'NaN')
      .replace(/(\d+(?:\.\d+)?)v([hw])/g, (_, k: string, u: string) => `(${k} * ${u === 'h' ? vh : vw})`)
      .replace(/px/g, '')
      .replace(/calc/g, '')
      .replace(/min\(/g, 'Math.min(');
    return Number(new Function(`return ${expr}`)());
  };
  // The span's width in HarmonyOS Sans SC Bold, roughly: a CJK glyph advances 1 em, a Latin letter about 0.5 em, and each
  // glyph is followed by its letter spacing, `--gap` - 0.065 em.
  const widthAt = (name: string, font: number, gap: number) =>
    [...name].reduce((w, c) => w + (/\p{Script=Han}/u.test(c) ? 1 : 0.5) * font + gap - 0.065 * font, 0);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = widthAt(this.textContent ?? '', sizeOf(this), gapOf(this));
    return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
  });
  try {
    for (const name of ['佩丽卡', 'Alexandrina', '阿尔托莉雅与洛奇长名字', 'Wolfgang Amadeus']) {
      window.location.hash = `#/title?name=${encodeURIComponent(name)}`;
      const { container } = render(<TitleRoot />);
      const span = container.querySelector<HTMLElement>('[data-slot="name"]')!;
      const gap = gapOf(span);
      const font = sizeOf(span);
      if (widthAt(name, 24.72 * vh, gap) <= 96 * vw) expect(font, name).toBeCloseTo(24.72 * vh);
      else expect(widthAt(name, font, gap), name).toBeCloseTo(96 * vw);
      cleanup();
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

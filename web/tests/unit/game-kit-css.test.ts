// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const GAME = new URL('../../src/ui/game/', import.meta.url);

/** The rules of a game kit stylesheet, in order, those inside @media too: each selector of the list and the declarations. */
function rules(file: string) {
  const css = readFileSync(new URL(file, GAME), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    sels: m[1]!.split(/,(?![^(]*\))/).map((s) => s.trim().replace(/\s+/g, ' ')),
    decl: Object.fromEntries(m[2]!.split(';').map((d) => d.split(/:(.*)/s).map((s) => s.trim())).filter((d) => d[0]) as [string, string][]),
  }));
}

/** The values a stylesheet gives `prop` for exactly `sel`, in order. */
const valuesOf = (file: string, sel: string, prop: string) => rules(file).filter((r) => r.sels.includes(sel) && prop in r.decl).map((r) => r.decl[prop]!);

describe('game kit stylesheets', () => {
  it('LoadBar: reduced motion and the still view stop the done sweep too', () => {
    for (const sel of ['.bar[data-done] .fill::after', ':global(.still) .bar[data-done] .fill::after', ':global([data-reduce-motion]) .bar[data-done] .fill::after']) {
      expect(valuesOf('LoadBar.module.css', sel, 'animation'), sel).toContain('none');
    }
  });

  it('LoadBar: the port meter\'s fill does not ease its width, which would lay the page out for every frame of each step', () => {
    for (const value of valuesOf('LoadBar.module.css', '.portFill', 'transition')) expect(value).not.toMatch(/\bwidth\b/);
  });

  it('MoodMark: the tinted dots, drawn without a stroke, get none from the stylesheet', () => {
    const stroked = rules('MoodMark.module.css').filter((r) => 'stroke' in r.decl && r.decl.stroke !== 'none').flatMap((r) => r.sels);
    expect(stroked.filter((s) => s.includes('[data-tint]') && !s.includes('path[data-tint]'))).toEqual([]);
  });

  it('Marks: with the sprites the orange diamond is as wide as the drawn one', () => {
    const [inset] = valuesOf('Marks.module.css', ":global(html[data-kit]) .diamond[data-tone='orange']::before", 'inset');
    for (const d of [6, 9]) {
      const px = Number(new Function(`return ${inset!.replace(/^calc/, '').replaceAll('var(--d)', String(d)).replaceAll('px', '')}`)());
      // The sprite is 52 px across and its diamond 22 of them; the drawn diamond is d square turned 45°.
      expect(((d - 2 * px) * 22) / 52).toBeCloseTo(d * Math.SQRT2, 1);
    }
  });

  it('OptionStack: with the sprites the recording disc stays round', () => {
    expect(valuesOf('OptionStack.module.css', ':global(html[data-kit]) .stack:not([data-compact]) .opt[data-live] .ico[data-sprite]', 'border-radius')).toEqual(['50%']);
  });

  it('PalRow: a row that cannot run stays grey when it is selected', () => {
    const all = rules('PalRow.module.css');
    const selected = all.findIndex((r) => r.sels.includes(".row[aria-selected='true']") && 'color' in r.decl);
    const off = all.findIndex((r) => r.sels.includes(".row[aria-selected='true'][aria-disabled='true']") && 'color' in r.decl);
    expect(off).toBeGreaterThan(selected);
  });

  it('RadioPill: hovering the chosen pill keeps its ring', () => {
    const hovers = rules('RadioPill.module.css').filter((r) => 'box-shadow' in r.decl).flatMap((r) => r.sels.filter((s) => s.includes(':hover')));
    expect(hovers.length).toBeGreaterThan(0);
    for (const s of hovers) expect(s).toMatch(/:not\([^)]*\[data-on\]/);
  });

  it('SnsHead: the title and its line end before the grey block over the right end', () => {
    const px = (v: string) => Number(/(\d+(?:\.\d+)?)px/.exec(v)?.[1] ?? 0);
    const block = px(valuesOf('SnsHead.module.css', '.obj', 'right')[0]!) + px(valuesOf('SnsHead.module.css', '.obj', 'width')[0]!);
    const pad = valuesOf('SnsHead.module.css', '.hd', 'padding-right');
    expect(pad.length).toBe(1);
    expect(px(pad[0]!)).toBeGreaterThanOrEqual(block);
  });

  it('StatusMark: the still view stops the flash after a screen read', () => {
    expect(valuesOf('StatusMark.module.css', ':global(.still) .mark[data-flash] .disc', 'animation')).toContain('none');
  });
});

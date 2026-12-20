// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Tokens } from '../../src/design/gen-tokens.ts';
import tokensJson from '../../src/design/tokens.json';

const tokens = tokensJson as unknown as Tokens;

type Theme = 'dark' | 'light';

function palette(theme: Theme): Record<string, string> {
  return theme === 'dark' ? { ...tokens.color.dark } : { ...tokens.color.dark, ...tokens.color.light };
}

function resolve(theme: Theme, name: string): string {
  const p = palette(theme);
  let v = p[name];
  for (let i = 0; v?.startsWith('var(--ef-') && i < 5; i++) v = p[v.slice(9, -1)];
  if (!v || !/^#[0-9A-F]{6}$/i.test(v)) throw new Error(`${theme} ${name} is not an opaque hex color: ${v}`);
  return v;
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r = 0, g = 0, b = 0] = c.map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('readable controls and warnings', () => {
  it('keeps the warning legible on the light approval card', () => {
    expect(contrast(resolve('light', 'warn-text'), resolve('light', 'paper'))).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['dark', 'light'] as const)('%s theme keeps text legible on its background', (theme) => {
    for (const [fg, bg] of [
      ['text-1', 'base'],
      ['text-2', 'base'],
      ['field-text', 'field'],
      ['on-danger', 'danger'],
      ['btn-accent-text', 'accent'],
      ['danger-text', 'base'],
    ] as const) {
      expect(contrast(resolve(theme, fg), resolve(theme, bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});

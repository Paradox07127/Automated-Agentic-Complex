// jsdom runs no CSS animation, so the progress pieces' motion is read from their stylesheets as text.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(resolve(__dirname, '../../src/ui', name), 'utf8');
/** The declarations of the first rule whose selector list is exactly `sel`. */
const rule = (css: string, sel: string) => {
  const i = css.indexOf(`\n${sel} {`);
  expect(i, sel).toBeGreaterThanOrEqual(0);
  return css.slice(i, css.indexOf('}', i));
};

describe('progress motion uses the motion tokens', () => {
  it('writes no millisecond, second or rgb literal in the progress stylesheets', () => {
    for (const f of ['game/LoadBar.module.css', 'Spinner.module.css', 'Skel.module.css', 'Region.module.css']) {
      const css = read(f);
      expect(css, f).not.toMatch(/[\s(]\d*\.?\d+m?s\b/);
      expect(css, f).not.toMatch(/rgba?\(/);
    }
  });

  it('LoadBar: the fill moves on the progress token, the done sweep on the complete token, the unknown sweep one way on the loop token', () => {
    const css = read('game/LoadBar.module.css');
    expect(rule(css, '.fill')).toMatch(/transition: width var\(--ef-dur-g-progress\) var\(--ef-ease-g-progress\)/);
    expect(rule(css, '.fill')).toMatch(/var\(--ef-dur-g-hatch\) linear infinite/);
    expect(rule(css, '.bar[data-done] .fill::after')).toMatch(/var\(--ef-dur-g-complete\) var\(--ef-ease-g-enter\)/);
    expect(rule(css, '.bar[data-done] .fill::after')).toContain('var(--ef-accent)');
    const sweep = rule(css, '.bar[data-indeterminate] .fill');
    expect(sweep).toMatch(/lb-sweep var\(--ef-dur-g-loop\) linear infinite/);
    expect(sweep).not.toContain('alternate');
    expect(rule(css, '.portFill')).toMatch(/width var\(--ef-dur-g-progress\) var\(--ef-ease-g-progress\)/);
    expect(rule(css, '.portFill')).toMatch(/background-color var\(--ef-dur-g-btn\)/);
  });

  it('Spinner and Skel loop on the loop token; the spinner opens like the game loading plate', () => {
    expect(rule(read('Spinner.module.css'), '.spin')).toMatch(/run var\(--ef-dur-g-loop\) steps\(10\) infinite/);
    expect(rule(read('Spinner.module.css'), '.spin')).toMatch(/spin-in var\(--ef-dur-g-toast-in\)/);
    expect(read('Skel.module.css')).toMatch(/sk-sweep var\(--ef-dur-g-loop\) linear infinite/);
  });

  it('Region fades its content, empty and failed lines in on the cell-in token', () => {
    const css = read('Region.module.css');
    expect(css).toMatch(/\.region:not\(\[data-state='wait'\], \[data-state='loading'\], \[data-state='slow'\]\) \{\n\s+animation: cell-fade var\(--ef-dur-g-cell-in\) var\(--ef-ease-g-fade\) both;/);
  });
});

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it } from 'vitest';
import table from '../../../protocol/voice/formula-cases.json';
import { MessageText } from '../../src/features/message';
import { type Block, parseBlocks, pieces } from '../../src/features/markdown/parse';

afterEach(cleanup);

/** A drawn message, its formulas there. */
async function drawn(text: string, streaming = false) {
  const { container, rerender } = render(<MessageText text={text} streaming={streaming} />);
  await waitFor(() => expect([...container.querySelectorAll('[data-formula]')].filter((f) => !f.hasChildNodes())).toEqual([]));
  return { container, more: (next: string) => rerender(<MessageText text={next} streaming={streaming} />) };
}
const sources = (root: Element) => [...root.querySelectorAll<HTMLElement>('[data-formula]')].map((f) => f.dataset.formula);
/** Its words without its formulas and the spaces beside them. */
const unmathed = (root: Element) => {
  const copy = root.cloneNode(true) as Element;
  for (const f of copy.querySelectorAll('[data-formula]')) f.remove();
  return copy.textContent!.replace(/\s/g, '');
};

// KaTeX is a chunk of its own; once it is there, a formula is drawn at once.
beforeAll(async () => void (await import('../../src/features/markdown/katex')));

it.each(table.cases)('$text', async ({ text, formulas }) => {
  const found = (blocks: Block[]): string[] =>
    blocks.flatMap((b) => (b.kind === 'math' ? b.source : b.kind === 'p' ? pieces(b.text).flatMap((p) => (typeof p !== 'string' && p.mark === 'math' ? p.source : [])) : []));
  expect(found(parseBlocks(text))).toEqual(formulas);
});

it('a formula still arriving shows nothing of its source, and amounts do not wait', async () => {
  // The fence of a ```math block is there before its name is.
  for (const { text, formulas } of table.cases.filter((c) => c.formulas.length > 0 && !c.text.includes('```'))) {
    const whole = unmathed((await drawn(text)).container);
    const { container, more } = await drawn('', true);
    for (let end = 1; end <= text.length; end += 1) {
      more(text.slice(0, end));
      expect(whole.startsWith(unmathed(container)), text.slice(0, end)).toBe(true);
    }
    expect(sources(container)).toEqual(formulas);
    cleanup();
  }
  expect(unmathed((await drawn('花了 $12.50，又花', true)).container)).toBe('花了$12.50，又花');
  expect(unmathed((await drawn('也就是 $x + 1', true)).container)).toBe('也就是');
  expect(unmathed((await drawn('也就是 $x + 1')).container)).toBe('也就是$x+1');
});

it.each(table.lone)('a `$` that opens no formula holds nothing back past a sentence mark: %s', async (text) => {
  const { container, more } = await drawn('', true);
  for (const mark of text.matchAll(/[，。、？]/g)) {
    more(text.slice(0, mark.index + 1));
    expect(container.textContent).toBe(text.slice(0, mark.index + 1));
  }
});

it('a ```math block arrives without its source and ends as a formula', async () => {
  const { container, more } = await drawn('这样：\n```math\n\\frac{a}', true);
  expect(unmathed(container)).toBe('这样：');
  more('这样：\n```math\n\\frac{a}{b}\n```\n对吧');
  expect(sources(container)).toEqual(['```math\n\\frac{a}{b}\n```']);
  expect(unmathed(container)).toBe('这样：对吧');
});

it('a drawn formula keeps its nodes while the reply goes on', async () => {
  const { container, more } = await drawn('设 $x^2$ 为正', true);
  const first = container.querySelector('.katex');
  more('设 $x^2$ 为正，$$y = 1$$ 也');
  expect(container.querySelector('.katex')).toBe(first);
  expect(container.querySelectorAll('[data-formula] .katex')).toHaveLength(2);
});

it('a formula stands in a heading, a list, a quote, bold text and a table cell with its bars', async () => {
  const { container } = await drawn('## 求 $a$\n\n- 设 $b$，$$\n- c\n$$\n- 又设\n\n> 引 $d$\n\n**令 $e^*$ 为** 解\n\n| 名 | 值 |\n|---|---|\n| $|x|$ | `a` |');
  expect(container.querySelector('strong')!.querySelector('[data-formula="$a$"]')).toBeTruthy();
  expect([...container.querySelectorAll('li')].map(sources)).toEqual([['$b$', '$$\n- c\n$$'], []]);
  expect(sources(container.querySelector('blockquote')!)).toEqual(['$d$']);
  expect(sources(container.querySelectorAll('strong')[1]!)).toEqual(['$e^*$']);
  expect([...container.querySelectorAll('td')].map(sources)).toEqual([['$|x|$'], []]);
});

it('a formula is drawn with MathML for the screen reader and follows the text colour', async () => {
  const { container } = await drawn('$\\sqrt{x}$ 和 $\\nosuchcommand x$');
  expect(container.querySelector('math msqrt')).toBeTruthy();
  expect(container.querySelector<HTMLElement>('[data-formula^="$\\\\nosuch"] [style*="color"]')!.style.color).toBe('currentcolor');
});

it('a formula that is wrong, endless or too long is its source, and the next one is drawn', async () => {
  const bad = ['$\\frac{1}{$', '$\\def\\a{\\a\\a}\\a$', `$${'x+'.repeat(3000)}x$`];
  const { container } = await drawn([...bad, '$y^2$'].join(' 和 '));
  const all = [...container.querySelectorAll<HTMLElement>('[data-formula]')];
  expect(all.map((f) => f.querySelector('.katex') != null)).toEqual([false, false, false, true]);
  expect(all.slice(0, 3).map((f) => f.textContent)).toEqual(bad);
});

it('what one formula defines, the next does not know', async () => {
  const { container } = await drawn('$\\gdef\\mine{\\mathbb{K}}\\mine$ 和 $\\mine x$');
  const [first, second] = container.querySelectorAll('[data-formula]');
  expect(first!.querySelector('.mathbb')).toBeTruthy();
  expect(second!.querySelector('.mathbb')).toBeNull();
});

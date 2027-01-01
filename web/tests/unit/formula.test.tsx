import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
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

it.each([
  ['This costs $10.99 each.', 'This costs $10.99 eac'],
  ['It was $5, now it is free.', 'It was $5, now'],
  ['**Only $20** 一个月', '**Only $20**'],
  ['*Only $20* 一个月', '*Only $20* 一'],
  ['Use $HOME/.config.', 'Use $HOME/'],
  ['Open $PATH, then look.', 'Open $PATH,'],
])('an amount or a variable in English shows as soon as it is told from a formula: %s', async (text, told) => {
  const { container, more } = await drawn('', true);
  for (let end = told.length; end <= text.length; end += 1) {
    more(text.slice(0, end));
    expect(container.textContent).toBe(text.slice(0, end).replaceAll('*', ''));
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

it('a double bar in a table cell stays a double bar', async () => {
  const { container } = await drawn('| 范数 | 值 |\n|---|---|\n| $\\|x\\|$ | a\\|b |');
  expect(sources(container.querySelector('td')!)).toEqual(['$\\|x\\|$']);
  expect(container.querySelectorAll('td')[1]!.textContent).toBe('a|b');
});

it('a line that ends in $…$ takes no list or code after it', () => {
  expect(parseBlocks('\\(x\\) and $y$\n- first\n- second').map((b) => b.kind)).toEqual(['p', 'ul']);
  expect(parseBlocks('- \\(x\\) 和 $y$\n- 乙\n```sh\nls\n```')).toMatchObject([{ kind: 'ul', items: [{}, {}] }, { kind: 'code' }]);
  expect(parseBlocks('它要 $5。\\[\n- x\n\\]\n- 乙').map((b) => b.kind)).toEqual(['p', 'ul']);
});

it('a formula in Greek letters or signs alone is one, and its marks pair', async () => {
  expect(sources((await drawn('One $$α+β$$ and $$c$$, $$∀∃$$')).container)).toEqual(['$$α+β$$', '$$c$$', '$$∀∃$$']);
  expect(sources((await drawn('| 店 | 价 |\n|---|---|\n| $$ | $$ |\n\n$$ ~ $$ 都有')).container)).toEqual([]);
});

it('a formula in emphasis, struck text or a link keeps its own marks', async () => {
  const { container } = await drawn('_The norm $x_i$_ ~~$a~b$~~ [$x_[i]$](https://a.b)');
  expect(['em', 'del', 'a'].map((mark) => sources(container.querySelector(mark)!))).toEqual([['$x_i$'], ['$a~b$'], ['$x_[i]$']]);
  for (const text of ['**a $x*y', '*a $x*y', '_a $x_']) {
    const { container: part } = await drawn(text, true);
    expect(part.querySelector('em'), text).toBeNull();
    expect(part.textContent, text).toBe(text.slice(0, text.indexOf('$')));
  }
});

it('a formula is drawn with MathML for the screen reader and follows the text colour', async () => {
  const { container } = await drawn('$\\sqrt{x}$ 和 $\\nosuchcommand x$');
  expect(container.querySelector('math msqrt')).toBeTruthy();
  expect(container.querySelector<HTMLElement>('[data-formula^="$\\\\nosuch"] [style*="color"]')!.style.color).toBe('currentcolor');
});

it('a formula that is wrong, endless or too long is its source, and the next one is drawn', async () => {
  const bad = ['$\\frac{1}{$', '$\\genfrac{(}{)}{}{\\displaystyle}{a}{b}$', '$\\def\\a{\\a\\a}\\a$', `$${'x+'.repeat(3000)}x$`];
  const { container } = await drawn([...bad, '$y^2$'].join(' 和 '));
  const all = [...container.querySelectorAll<HTMLElement>('[data-formula]')];
  expect(all.map((f) => f.querySelector('.katex') != null)).toEqual([false, false, false, false, true]);
  expect(all.slice(0, 4).map((f) => f.textContent)).toEqual(bad);
});

it('what one formula defines, the next does not know', async () => {
  const { container } = await drawn('$\\gdef\\mine{\\mathbb{K}}\\mine$ 和 $\\mine x$');
  const [first, second] = container.querySelectorAll('[data-formula]');
  expect(first!.querySelector('.mathbb')).toBeTruthy();
  expect(second!.querySelector('.mathbb')).toBeNull();
});

it('a formula that is gone before KaTeX is there is not drawn', async () => {
  vi.resetModules();
  const draw = vi.fn();
  vi.doMock('../../src/features/markdown/katex', () => ({ draw }));
  const { Formula } = await import('../../src/features/markdown/Formula');
  const formula = (tex: string) => <Formula tex={tex} display={false} source={tex} />;
  const { rerender } = render(formula('a'));
  rerender(formula('b'));
  await waitFor(() => expect(draw).toHaveBeenCalled());
  expect(draw.mock.calls.map(([, tex]) => tex)).toEqual(['b']);
  vi.doUnmock('../../src/features/markdown/katex');
});

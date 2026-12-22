import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MarkdownView } from '../../src/features/codex/MarkdownView';
import { ToastHost } from '../../src/shell/toast';

vi.mock('../../src/features/codex/images', () => ({ imageUrl: (name: string) => (name === 'home.webp' ? 'built/home.webp' : undefined) }));

afterEach(cleanup);

const place = { isEntry: () => false, onEntry: () => {}, onApp: () => {}, onWeb: vi.fn(), keyLabel: (id: string) => id };
const show = (text: string) => render(<MarkdownView text={text} place={place} />).container.firstElementChild!;

it('a heading keeps its level and holds what stands under it, up to the next heading of its level or above', () => {
  const root = show('start\n\n## A\n\na\n\n### B\n\nb\n\n#### C\n\n## D\n\nd');
  const outline = (e: Element): unknown[] => [...e.children].map((x) => (x.tagName === 'SECTION' ? outline(x) : `${x.tagName} ${x.textContent}`));
  expect(outline(root)).toEqual(['P start', ['H3 A', 'P a', ['H4 B', 'P b', ['H5 C']]], ['H3 D', 'P d']]);
});

it('a list holds sub-lists, further paragraphs and code; blank lines between entries do not split it', () => {
  const root = show('1. one\n   - in *one*\n   - more\n\n   second paragraph\n\n2. two\n\n   ```bash\n   run\n   ```\n\nafter');
  expect([...root.children].map((e) => e.tagName)).toEqual(['OL', 'P']);
  const [one, two] = root.querySelectorAll('ol > li');
  expect([...one!.querySelectorAll(':scope > ul > li')].map((e) => e.textContent)).toEqual(['in one', 'more']);
  expect(one!.querySelector(':scope > p')?.textContent).toBe('second paragraph');
  expect(two!.querySelector('pre')?.textContent).toBe('run');
});

it('a numbered list starts at its first number', () => {
  expect(show('3. three\n4. four').querySelector('ol')?.start).toBe(3);
});

it('italic, struck and broken text, and no italic from a lone or spaced star', () => {
  const root = show('*soft* ~~gone~~ a<br>b, 2 * 3 * 4, **bold**');
  expect([root.querySelector('em')?.textContent, root.querySelector('del')?.textContent, root.querySelectorAll('br').length]).toEqual(['soft', 'gone', 1]);
  expect(root.querySelectorAll('em')).toHaveLength(1);
  expect(root.textContent).toContain('2 * 3 * 4');
});

it('a table column keeps its alignment, and a line of dashes divides', () => {
  const root = show('| a | b | c |\n|---|:-:|--:|\n| 1 | 2 | 3 |\n\n---\n\nend');
  expect([...root.querySelectorAll('td')].map((e) => e.style.textAlign)).toEqual(['', 'center', 'right']);
  expect(root.querySelector('hr')).not.toBeNull();
});

it('a picture of docs/images shows; one this build lacks becomes a link to it on the website', () => {
  const root = show('![Home](../../images/home.webp)\n\n![New page](../../images/new.webp)');
  const [img] = root.querySelectorAll('img');
  expect([img!.getAttribute('src'), img!.alt, root.querySelectorAll('img').length]).toEqual(['built/home.webp', 'Home', 1]);
  const link = root.querySelector('a')!;
  expect(link.textContent).toContain('New page');
  fireEvent.click(link);
  expect(place.onWeb).toHaveBeenCalledWith(expect.stringMatching(/^https:.*\/images\/new\.webp$/));
});

it('a code block whose copy the clipboard refuses says so and how to copy by hand', async () => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('Document is not focused.')) } });
  try {
    render(<><MarkdownView text={'```bash\nrun\n```'} place={place} /><ToastHost /></>);
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(await screen.findByText('没能复制：剪贴板没有接受。请手动选中代码复制')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制' })).toBeTruthy();
  } finally {
    Reflect.deleteProperty(navigator, 'clipboard');
  }
});

it('an app: link to a place this build lacks is plain text', () => {
  const root = show('[Volume](app:features/voice_volume) [Later](app:features/not_here) [Page](app:nowhere) [Group](app:settings/nowhere/mask)');
  expect([...root.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Volume']);
  expect(root.textContent).toBe('Volume Later Page Group');
});

it('a link to a manual page’s English file opens that entry', () => {
  const onEntry = vi.fn();
  const root = render(<MarkdownView text="[Install](install.en.md) [Voice](../talk/voice.md#a)" place={{ ...place, isEntry: () => true, onEntry }} />).container;
  for (const b of root.querySelectorAll('button')) fireEvent.click(b);
  expect(onEntry.mock.calls).toEqual([['install'], ['voice']]);
});

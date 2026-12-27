import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { MarkdownView } from '../../src/features/codex/MarkdownView';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const place = { isEntry: () => false, onEntry: () => {}, onApp: () => {}, onWeb: () => {}, keyLabel: (id: string) => id };
const show = (text: string) => render(<MarkdownView text={text} place={place} />).container.firstElementChild!;

it('a list holds sub-lists, further paragraphs and code; blank lines between entries do not split it', () => {
  const root = show('1. one\n   - in *one*\n   - more\n\n   second paragraph\n\n2. two\n\n   ```bash\n   run\n   ```\n\nafter');
  expect([...root.children].map((e) => e.tagName)).toEqual(['OL', 'P']);
  const [one, two] = root.querySelectorAll('ol > li');
  expect([...one!.querySelectorAll(':scope > ul > li')].map((e) => e.textContent)).toEqual(['in one', 'more']);
  expect(one!.querySelector(':scope > p')?.textContent).toBe('second paragraph');
  expect(two!.querySelector('pre')?.textContent).toBe('run');
});

it('text becomes no HTML, and a picture is one of docs/images or its words', () => {
  const root = show('<script>alert(1)</script> <img src=x> ![there](https://img.example.org/a.png)');
  expect(root.querySelector('script, img')).toBeNull();
  expect(root.textContent).toBe('<script>alert(1)</script> <img src=x> there');
});

it('a link opens nothing but a web page or a place this app has', () => {
  const root = show('[Volume](app:features/voice_volume) [Later](app:features/not_here) [Script](javascript:alert`1`) [Site](https://example.com/)');
  expect([...root.querySelectorAll('button, a')].map((e) => e.textContent)).toEqual(['Volume', 'Site']);
});

it('an address in a link\'s own text opens nothing of its own', () => {
  const root = show('[https://good.example/a](https://other.example/b)');
  expect([...root.querySelectorAll('a')].map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['https://good.example/a', 'https://other.example/b']]);
});

it('lists nest 20 deep, and what stands deeper is text', () => {
  const root = show(`${'- '.repeat(1000)}x`);
  expect(root.querySelectorAll('ul')).toHaveLength(20);
  expect(root.textContent).toBe(`${'- '.repeat(980)}x`);
});

it('only code can be selected, and its key copies all of it', async () => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  const write = vi.spyOn(window.agenticComplex.clipboard, 'writeText');
  const root = show('Run `this`:\n\n```bash\nollama pull qwen3\nollama serve\n```');
  expect([...root.parentElement!.querySelectorAll('[data-selectable]')].map((e) => e.textContent)).toEqual(['ollama pull qwen3\nollama serve']);
  await act(async () => void fireEvent.click(within(root as HTMLElement).getByRole('button', { name: '复制' })));
  expect(write).toHaveBeenCalledWith('ollama pull qwen3\nollama serve');
  expect(within(root as HTMLElement).getByRole('button', { name: '已复制' })).toBeTruthy();
});

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { MarkdownView } from '../../src/features/codex/MarkdownView';

afterEach(cleanup);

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

it('a link opens nothing but a web page or a place this app has', () => {
  const root = show('[Volume](app:features/voice_volume) [Later](app:features/not_here) [Script](javascript:alert`1`) [Site](https://example.com/)');
  expect([...root.querySelectorAll('button, a')].map((e) => e.textContent)).toEqual(['Volume', 'Site']);
});

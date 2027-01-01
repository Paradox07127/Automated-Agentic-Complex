import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MessageText } from '../../src/features/message';
import { parseBlocks, pieces } from '../../src/features/markdown/parse';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

const dialog = () => screen.getByRole('dialog', { name: '打开外部链接？' });

it('raw HTML, a javascript: link and an outside picture run and load nothing', () => {
  const { container } = render(<MessageText text={'<img src=x onerror=alert(1)> <script>alert(2)</script> [这里](javascript:alert(1))\n\n![训练场](https://img.example.org/a.png)\n\n![点](data:image/png;base64,iVBORw0KGgo=)'} />);
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
  expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual(['data:image/png;base64,iVBORw0KGgo=']);
  expect([...container.querySelectorAll('a')].map((a) => a.href)).toEqual(['https://img.example.org/a.png']);
});

it.each([
  ['a click', new MouseEvent('click', { bubbles: true, cancelable: true })],
  ['a Cmd click', new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })],
  ['a middle click', new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 })],
])('%s on a link opens it only after its dialog', (_name, click) => {
  const open = vi.spyOn(bridge.open, 'url');
  render(<MessageText text="[https://trusted.example](https://example.org/p?q=1)" />);
  fireEvent(screen.getByRole('link'), click);
  expect(click.defaultPrevented).toBe(true);
  expect(dialog().textContent).toContain('https://example.org/p?q=1');
  expect(open).not.toHaveBeenCalled();
  fireEvent.click(within(dialog()).getByRole('button', { name: '打开' }));
  expect(open.mock.calls).toEqual([['https://example.org/p?q=1']]);
});

it('the dialog marks the real host, not one written into the user name', () => {
  render(<MessageText text="[甲](https://evil.com.trusted.com@evil.com/login)" />);
  fireEvent.click(screen.getByRole('link'));
  const host = dialog().querySelector('b')!;
  expect(host.textContent).toBe('evil.com');
  expect(host.previousSibling?.textContent).toBe('https://evil.com.trusted.com@');
});

it('an open dialog keeps its address while the reply goes on', () => {
  const { rerender } = render(<MessageText text={'Intro\n\nhttps://first.dev'} streaming />);
  fireEvent.click(screen.getByRole('link'));
  rerender(<MessageText text={'Intro\n\nhttps://first.dev\n\nhttps://second.dev'} streaming />);
  expect(dialog().textContent).toContain('first.dev');
  expect(dialog().textContent).not.toContain('second.dev');
});

it('a reply reads the same lists, code and table once it is whole', () => {
  const text = '- 甲\r\n- [x] 乙\r\n\r\n```ts\r\nconst a = 1;\r\n```\r\n\r\n| 名 | 数 |\r\n|---|---|\r\n| 丙 | 2 |';
  for (const streaming of [true, false]) {
    const { container, unmount } = render(<MessageText text={streaming ? `${text}\r\n\r\n然后` : text} streaming={streaming} />);
    expect([...container.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['甲', '乙']);
    expect(container.querySelector('pre')!.textContent).toBe('const a = 1;');
    expect([...container.querySelectorAll('td')].map((td) => td.textContent)).toEqual(['丙', '2']);
    unmount();
  }
});

it('a list goes on over blank lines and holds its own code; + and 1) open one too', () => {
  const { container } = render(<MessageText text={'1) 甲\n\n   ```sh\n   ls\n   ```\n\n2) 乙\n\n+ 丙'} />);
  expect([...container.querySelectorAll('ol > li')].map((li) => li.textContent)).toEqual(['甲ls', '乙']);
  expect(container.querySelector('ul')!.textContent).toBe('丙');
});

it('the settled part of a streaming reply keeps its elements as more arrives', () => {
  const { container, rerender } = render(<MessageText text={'- 甲\n\n乙'} streaming />);
  const first = container.querySelector('li');
  rerender(<MessageText text={'- 甲\n\n乙丙'} streaming />);
  expect(container.querySelector('li')).toBe(first);
});

it('long text without an end to its marks is read at once', () => {
  const began = performance.now();
  const units = ['**a', '[a](', '```\n', '- a\n\n', '| a', '_a', '> a\n'];
  for (const text of [...units.map((unit) => unit.repeat(20_000)), '[$a'.repeat(10_000)]) {
    pieces(text);
    parseBlocks(text);
  }
  expect(performance.now() - began).toBeLessThan(4000);
});

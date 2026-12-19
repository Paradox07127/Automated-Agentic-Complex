import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MessageText } from '../../src/features/message';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
});

describe('MessageText', () => {
  it('shows a Markdown link as its label, without the brackets or the target', () => {
    const { container } = render(<MessageText text="喏，[summary.md](../outputs/run-1/summary.md) 已生成。" />);
    expect(container.textContent).toBe('喏，summary.md 已生成。');
    expect(container.querySelector('span')?.textContent).toBe('summary.md');
  });

  it('copies a code block, trimmed at the end, through its 复制代码 button', () => {
    const write = vi.spyOn(bridge.clipboard, 'writeText');
    render(<MessageText text={'试试这个：\n```sh\nls -la ~/Desktop\n\n```\n好了。'} />);
    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    expect(write).toHaveBeenCalledWith('ls -la ~/Desktop');
  });

  it('gives each code block its own button that copies its own code', () => {
    const write = vi.spyOn(bridge.clipboard, 'writeText');
    render(<MessageText text={'先：\n```\nnpm ci\n```\n再：\n```ts\nconst a = 1;\nconst b = 2;\n```'} />);
    const buttons = screen.getAllByRole('button', { name: '复制代码' });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[1]!);
    expect(write).toHaveBeenLastCalledWith('const a = 1;\nconst b = 2;');
    fireEvent.click(buttons[0]!);
    expect(write).toHaveBeenLastCalledWith('npm ci');
  });

  it('has no copy button while the reply is streaming', () => {
    render(<MessageText text={'试试：\n```\nnpm ci\n```\n'} streaming />);
    expect(screen.queryByRole('button', { name: '复制代码' })).toBeNull();
  });

  it('has no copy button on a reply without code blocks', () => {
    render(<MessageText text="只是一句话，带 `npm ci` 行内代码。" />);
    expect(screen.queryByRole('button', { name: '复制代码' })).toBeNull();
  });

  it('draws a table that follows a line of text, with a divider of any dash count', () => {
    const { container } = render(<MessageText text={'对比如下：\n| 项 | A |\n|--|:-:|\n| 价格 | 1 |'} />);
    expect(container.textContent).toContain('对比如下：');
    expect([...container.querySelectorAll('th, td')].map((c) => c.textContent)).toEqual(['项', 'A', '价格', '1']);
    expect(container.textContent).not.toContain('|');
  });

  it('nests an indented list item under the one above it and keeps an ordered list\'s first number', () => {
    const { container } = render(<MessageText text={'- 一\n  - 一点一\n- 二\n\n3. 三\n4. 四'} />);
    expect(container.querySelector('ul > li > ul > li')?.textContent).toBe('一点一');
    expect(container.querySelectorAll(':scope > div > ul > li')).toHaveLength(2);
    expect(container.querySelector('ol')?.getAttribute('start')).toBe('3');
  });

  it('marks a task list item done or open with a checkbox instead of its brackets', () => {
    render(<MessageText text={'- [ ] 待办\n- [x] 完成'} />);
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([false, true]);
    expect(document.body.textContent).not.toContain('[x]');
  });

  it('strikes ~~text~~ through and draws a lone --- as a rule', () => {
    const { container } = render(<MessageText text={'这是~~删掉~~的\n\n---\n\n下面'} />);
    expect(container.querySelector('del')?.textContent).toBe('删掉');
    expect(container.querySelector('hr')).not.toBeNull();
    expect(container.textContent).not.toContain('~~');
  });

  it('draws a list whose lines end in Windows line breaks, streaming or not', () => {
    for (const streaming of [false, true]) {
      for (const [text, tag] of [['- a\r\n- b', 'ul'], ['1. a\r\n2. b', 'ol']] as const) {
        // While streaming only paragraphs before the last blank line are drawn as blocks.
        const { container, unmount } = render(<MessageText text={streaming ? `${text}\r\n\r\n然后` : text} streaming={streaming} />);
        expect([...container.querySelectorAll(`${tag} > li`)].map((li) => li.textContent)).toEqual(['a', 'b']);
        unmount();
      }
    }
  });

  it('keeps a bullet group and a numbered group under the same item in that item', () => {
    const { container } = render(<MessageText text={'- parent\n  - A\n  1. B\n- sibling'} />);
    const top = container.querySelectorAll(':scope > div > ul');
    expect(top).toHaveLength(1);
    const items = top[0]!.querySelectorAll(':scope > li');
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector(':scope > ul > li')?.textContent).toBe('A');
    expect(items[0]!.querySelector(':scope > ol > li')?.textContent).toBe('B');
    expect(items[1]!.textContent).toBe('sibling');
    expect(container.querySelectorAll(':scope > div > ol')).toHaveLength(0);
  });

  it('keeps list items that are all indented as siblings', () => {
    for (const text of ['  - A\n  - B\n  - C', '\n  - A\n  - B\n  - C']) {
      const { container, unmount } = render(<MessageText text={text} />);
      expect(container.querySelectorAll('ul')).toHaveLength(1);
      expect([...container.querySelectorAll('ul > li')].map((li) => li.textContent)).toEqual(['A', 'B', 'C']);
      unmount();
    }
  });

  it('never moves an open link confirm to the next link that streams in', () => {
    const { rerender } = render(<MessageText text={'Intro\n\nhttps://first.dev'} streaming />);
    fireEvent.click(screen.getByRole('link', { name: 'https://first.dev' }));
    expect(screen.getByRole('dialog').textContent).toContain('first.dev');
    rerender(<MessageText text={'Intro\n\nhttps://first.dev\n\nhttps://second.dev'} streaming />);
    const dialog = screen.queryByRole('dialog');
    if (dialog) expect(dialog.textContent).toContain('first.dev');
    expect(dialog?.textContent ?? '').not.toContain('second.dev');
  });

  it('draws the finished paragraphs of a streaming reply, the last one still as it arrives', () => {
    const { container } = render(<MessageText text={'| 项 | A |\n| --- | --- |\n| 价格 | 1 |\n\n然后 **加'} streaming />);
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.textContent).toContain('**加');
  });

  it('ends a table at a line of another width, so the list after it stays a list', () => {
    const { container } = render(<MessageText text={'| a | b |\n| - | - |\n| 1 | 2 |\n- abc | def | ghi'} />);
    expect(container.querySelectorAll('table')).toHaveLength(1);
    expect(container.querySelectorAll('tbody > tr')).toHaveLength(1);
    expect(container.querySelectorAll('ul')).toHaveLength(1);
    expect(container.querySelectorAll('ul > li')).toHaveLength(1);
  });

  it('keeps an address inside a still open code block as text while streaming', () => {
    const { container } = render(<MessageText text={'```js\nhttps://x.dev\n```foo\n\nmore'} streaming />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).toContain('https://x.dev');
  });

  it('names a task checkbox by its item text', () => {
    render(<MessageText text={'- [x] 买牛奶'} />);
    expect((screen.getByRole('checkbox', { name: '买牛奶' }) as HTMLInputElement).checked).toBe(true);
  });
});

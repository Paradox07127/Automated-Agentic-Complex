import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { MessageText, messageBlocks } from '../../src/features/message';
import { LinkCard } from '../../src/features/message/LinkConfirm';

// LinkCard as a spy, so a case can count how often a message's link card is drawn.
vi.mock('../../src/features/message/LinkConfirm', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/features/message/LinkConfirm')>();
  return { ...real, LinkCard: vi.fn(real.LinkCard) };
});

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

  it('never moves an open link confirm to the next link that streams in', () => {
    const { rerender } = render(<MessageText text={'Intro\n\nhttps://first.dev'} streaming />);
    fireEvent.click(screen.getByRole('link', { name: 'https://first.dev' }));
    expect(screen.getByRole('dialog').textContent).toContain('first.dev');
    rerender(<MessageText text={'Intro\n\nhttps://first.dev\n\nhttps://second.dev'} streaming />);
    const dialog = screen.queryByRole('dialog');
    if (dialog) expect(dialog.textContent).toContain('first.dev');
    expect(dialog?.textContent ?? '').not.toContain('second.dev');
  });

  it('keeps an address inside a still open code block as text while streaming', () => {
    const { container } = render(<MessageText text={'```js\nhttps://x.dev\n```foo\n\nmore'} streaming />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).toContain('https://x.dev');
  });

  it('draws a list item whose text holds a Unicode line or paragraph separator', () => {
    for (const [text, tag, item] of [['- foo\u2028bar', 'ul', 'foo\u2028bar'], ['1. a\u2029b', 'ol', 'a\u2029b']] as const) {
      const { container, unmount } = render(<MessageText text={text} />);
      expect([...container.querySelectorAll(`${tag} > li`)].map((li) => li.textContent)).toEqual([item]);
      unmount();
    }
  });

  it('keeps a streaming code block whole past a line inside it that starts with ``` without closing it', () => {
    const { container } = render(<MessageText streaming text={'```md\nline1\n```js [a](http://x.example) **b**\nline3\n```\n[c](https://y.example)'} />);
    expect([...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))).toEqual(['https://y.example/']);
    expect(container.querySelector('strong')).toBeNull();
    expect(container.textContent).toContain('[a](http://x.example) **b**');
  });

  it('wraps no file name, home path or CamelCase word in an element of its own', () => {
    const { container } = render(<MessageText text="改 notes.md 和 ~/work/a，见 MessageText" />);
    expect(container.querySelectorAll('span')).toHaveLength(0);
    expect(container.textContent).toBe('改 notes.md 和 ~/work/a，见 MessageText');
  });

  it('does not draw a finished message again when the page around it redraws', () => {
    function Page({ tick }: { tick: number }) {
      return <div data-tick={tick}><MessageText text={'见\n\nhttps://example.com/a'} /></div>;
    }
    const { rerender } = render(<Page tick={0} />);
    const drawn = vi.mocked(LinkCard).mock.calls.length;
    expect(drawn).toBeGreaterThan(0);
    rerender(<Page tick={1} />);
    expect(vi.mocked(LinkCard).mock.calls.length).toBe(drawn);
  });
});

describe('messageBlocks', () => {
  it('keeps the settled paragraphs of a streaming reply while the last one arrives', () => {
    const first = messageBlocks('第一段：**同步**完成。\n\n第二', true, false);
    const next = messageBlocks('第一段：**同步**完成。\n\n第二段', true, false);
    expect(next[0]).toBe(first[0]);
  });
});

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
});

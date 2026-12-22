import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCardWidth } from '../../src/surfaces/desktop/bubble/useCardWidth';

// useCardWidth: the bubble card's width per text, measured once per new text.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Card({ textKey, text }: { textKey: string; text: string }) {
  return <i data-width={useCardWidth(true, textKey, text, false, false)} />;
}

describe('useCardWidth', () => {
  it('measures each new text on the one canvas it keeps', () => {
    const make = vi.spyOn(document, 'createElement');
    const canvases = () => make.mock.calls.filter(([tag]) => tag === 'canvas').length;
    const { rerender } = render(<Card textKey="line:a" text="好的" />);
    make.mockClear();
    for (const [i, text] of ['我看看', '测试又红了', '跑完了'].entries()) rerender(<Card textKey={`line:${i}`} text={text} />);
    expect(canvases()).toBe(0);
  });
});

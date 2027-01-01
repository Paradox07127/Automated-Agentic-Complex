import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Sheet } from '../../src/ui';
import { stubMatchMedia } from './mediaStub';

afterEach(cleanup);

describe('Sheet', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps its children, and what was typed in them, when the window crosses dockFrom either way', () => {
    const media = stubMatchMedia(new Set(['(min-width: 1100px)']));
    render(
      <Sheet open title="详情" dockFrom={1100}>
        <input aria-label="备注" defaultValue="" />
      </Sheet>,
    );
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: '备注' });
    fireEvent.change(box, { target: { value: 'abc' } });
    act(() => media.set('(min-width: 1100px)', false));
    expect(screen.getByRole('dialog', { name: '详情' }).contains(box)).toBe(true);
    expect(box.value).toBe('abc');
    act(() => media.set('(min-width: 1100px)', true));
    expect(screen.getByRole('complementary', { name: '详情' }).contains(box)).toBe(true);
    expect(box.value).toBe('abc');
  });

  it('stops standing beside the page when it is no longer asked to', () => {
    stubMatchMedia(new Set(['(min-width: 1100px)']));
    const { rerender } = render(<Sheet open={false} title="详情" dockFrom={1100} />);
    expect(screen.getByRole('complementary', { name: '详情' })).toBeTruthy();
    rerender(<Sheet open={false} title="详情" />);
    expect(screen.queryByRole('complementary')).toBeNull();
  });
});

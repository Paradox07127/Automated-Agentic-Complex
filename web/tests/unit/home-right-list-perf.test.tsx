import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RightList } from '../../src/pages/home/RightList';
import { stubMatchMedia } from './mediaStub';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('uses the current action when a home key remains visible across an update', () => {
  stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  const initial = vi.fn();
  const current = vi.fn();
  const list = (onClick: () => void) => (
    <RightList keys={[{ id: 'search', icon: 'search', title: '搜索', onClick }]} scale={1} style={{}} />
  );
  const { rerender } = render(list(initial));
  rerender(list(current));
  fireEvent.click(screen.getByRole('button', { name: '搜索' }));
  expect(initial).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledTimes(1);
});

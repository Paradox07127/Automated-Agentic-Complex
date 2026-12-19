import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WatchKeyProps } from '../../src/ui/game/WatchKey';

const keyRenders = new Map<string, number>();

vi.mock('../../src/ui/game', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/ui/game')>();
  return {
    ...actual,
    WatchKey: (props: WatchKeyProps) => {
      keyRenders.set(props.title, (keyRenders.get(props.title) ?? 0) + 1);
      return actual.WatchKey(props);
    },
  };
});

import { RightList, type ListKey } from '../../src/pages/home/RightList';
import { stubMatchMedia } from './mediaStub';

function makeKeys(count: number, onClick: (id: string) => void): ListKey[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `k${i}`,
    icon: 'search',
    title: `Key${i}`,
    onClick: () => onClick(`k${i}`),
  }));
}

describe('RightList memoization, selective clip masks, and visibility pausing', () => {
  beforeEach(() => {
    keyRenders.clear();
    stubMatchMedia(new Set(['(prefers-reduced-motion: reduce)']));
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('skips WatchKey re-renders on parent ticks with fresh key arrays/handlers while invoking the latest click handler', () => {
    const firstClick = vi.fn();
    const latestClick = vi.fn();

    const { rerender } = render(<RightList keys={makeKeys(14, firstClick)} scale={1} style={{ transform: 'translateZ(40px)' }} />);
    expect(keyRenders.get('Key0')).toBe(1);
    expect(keyRenders.get('Key13')).toBe(1);

    // Simulate parent re-renders (e.g. home clock ticking every second) with newly allocated arrays, handlers, and style objects.
    for (let tick = 0; tick < 3; tick += 1) {
      rerender(<RightList keys={makeKeys(14, latestClick)} scale={1} style={{ transform: 'translateZ(40px)' }} />);
    }

    for (let i = 0; i < 14; i += 1) {
      expect(keyRenders.get(`Key${i}`), `Key${i}`).toBe(1);
    }

    fireEvent.click(screen.getByRole('button', { name: 'Key0' }));
    expect(firstClick).not.toHaveBeenCalled();
    expect(latestClick).toHaveBeenCalledWith('k0');
  });

  it('omits redundant clip masks at rest and applies clip masks only to keys intersecting a fade edge', () => {
    const { container } = render(<RightList keys={makeKeys(14, () => {})} scale={1} style={{ transform: 'translateZ(40px)' }} />);
    // At scroll=0, all visible keys sit inside the un-faded interior and off-screen keys have data-out: zero keys need data-clip.
    expect(container.querySelectorAll('[data-stub="WatchKey"][data-clip]').length).toBe(0);

    // Scrolling partway moves row 0 into the top fade band so it acquires data-clip while interior keys stay unclipped.
    fireEvent.wheel(screen.getByRole('button', { name: 'Key0' }), { deltaY: 100 });
    const clipped = [...container.querySelectorAll<HTMLElement>('[data-stub="WatchKey"][data-clip]')];
    expect(clipped.length).toBeGreaterThan(0);
    expect(clipped.length).toBeLessThan(10);
  });

  it('tracks document visibility state with data-hidden', () => {
    let state: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);

    render(<RightList keys={makeKeys(6, () => {})} scale={1} style={{ transform: 'translateZ(40px)' }} />);
    const group = screen.getByRole('group');
    expect(group.hasAttribute('data-hidden')).toBe(false);

    state = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(group.hasAttribute('data-hidden')).toBe(true);

    state = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(group.hasAttribute('data-hidden')).toBe(false);
  });
});

// 片段库: what drags, what a search with no match shows, and the full name on a row.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOTION_GRAPH } from '../../src/mock/motionGraph';
import { indexGraph } from '../../src/pages/character/graph/chainPath';
import type { MotionGraph } from '../../src/pages/character/graph/graph';
import { GraphLibrary } from '../../src/pages/character/graph/GraphLibrary';
import { libraryItems } from '../../src/pages/character/graph/library';
import { poolsOf } from '../../src/pages/character/graph/pools';

const G = MOTION_GRAPH as unknown as MotionGraph;
const ITEMS = libraryItems(G, indexGraph(G), poolsOf(G), (id) => id);
const row = (id: string) => document.querySelector<HTMLElement>(`[data-lib-item="${id}"]`)!;

afterEach(cleanup);

describe('片段库', () => {
  it('drags clips but not stances, which a drop only shows', async () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    // A clip group lists three until a search narrows it.
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'a' } }));
    expect(row('idle_a').getAttribute('draggable')).toBe('false');
    expect(row('wave_a').getAttribute('draggable')).toBe('true');
  });

  it('says so when a search matches nothing', async () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'zzzz' } }));
    expect(screen.getByText('没有符合搜索的内容')).toBeTruthy();
  });

  it('gives each row its full name as a tip', async () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'wave' } }));
    expect(row('wave_a').getAttribute('title')).toBe('挥手');
  });
});

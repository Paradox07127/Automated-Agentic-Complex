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
const holder = (id: string) => row(id).closest<HTMLElement>('[draggable]')!;

afterEach(cleanup);

describe('片段库', () => {
  it('drags clips but not stances, which a drop only shows', () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    expect(holder('idle_a').getAttribute('draggable')).toBe('false');
    expect(holder('wave_a').getAttribute('draggable')).toBe('true');
  });

  it('says so when a search matches nothing', async () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    await act(async () => void fireEvent.change(screen.getByRole('textbox', { name: '搜索片段或触发' }), { target: { value: 'zzzz' } }));
    expect(screen.getByText('没有符合搜索的内容')).toBeTruthy();
  });

  it('gives each row its full name as a tip', () => {
    render(<GraphLibrary items={ITEMS} onPick={vi.fn()} />);
    expect(row('wave_a').closest('[title]')?.getAttribute('title')).toBe('挥手');
  });
});

import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fact } from '../../src/domain';
import type { RowProps } from '../../src/pages/memory/parts';

const rowRenders = new Map<string, number>();

vi.mock('../../src/pages/memory/parts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pages/memory/parts')>();
  return {
    ...actual,
    Row: (props: RowProps) => {
      const key = typeof props.title === 'string' ? props.title : 'other';
      rowRenders.set(key, (rowRenders.get(key) ?? 0) + 1);
      return actual.Row(props);
    },
  };
});

import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import { Archive, type ArchiveProps } from '../../src/pages/memory/Archive';

const NOW = 1_700_000_000_000;

function makeFacts(count: number): Fact[] {
  return Array.from({ length: count }, (_, i): Fact => ({
    id: `fact-${i}`,
    version: 1,
    owner: null,
    kind: 'preference',
    text: `Preference item ${i}`,
    source: 'asserted_by_user',
    recorded_at: NOW - (count - i) * 60_000,
    how: '',
    uses_today: 0,
    last_used_at: NOW - 10_000,
    uses: [],
    evidence: [],
    episode_refs: [],
    locked: false,
    quiet: false,
  }));
}

function makeArchiveProps(facts: Fact[], now: number): ArchiveProps {
  return {
    facts,
    error: null,
    onRetry: () => {},
    now,
    still: true,
    interactive: true,
    fresh: new Set(),
    initialSel: null,
    q: '',
    write: {
      confirm: async () => true,
      correct: async () => true,
      reject: async () => true,
      forget: async () => true,
      mark: async () => true,
      add: async () => true,
    },
    onJump: () => {},
    onChat: () => {},
    actions: null,
  };
}

describe('Archive list memoization', () => {
  beforeEach(() => {
    rowRenders.clear();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
  });

  afterEach(() => {
    cleanup();
    delete window.agenticComplex;
  });

  it('re-renders only the deselected and newly selected rows when changing selection, and zero rows on benign now ticks', () => {
    const facts = makeFacts(30);
    const client = createQueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <Archive {...makeArchiveProps(facts, NOW)} />
      </QueryClientProvider>,
    );

    // Order is newest first: fact-29 is selected initially.
    expect(rowRenders.get('Preference item 29')).toBe(1);
    expect(rowRenders.get('Preference item 10')).toBe(1);
    expect(rowRenders.get('Preference item 5')).toBe(1);

    const row10 = document.querySelector<HTMLElement>('[data-fact="fact-10"] [role="button"]')!;
    fireEvent.click(row10);

    expect(rowRenders.get('Preference item 29')).toBe(2);
    expect(rowRenders.get('Preference item 10')).toBe(2);
    expect(rowRenders.get('Preference item 5')).toBe(1);

    // Rerender with an updated timestamp that does not change any row's displayed recent-use string.
    rerender(
      <QueryClientProvider client={client}>
        <Archive {...makeArchiveProps(facts, NOW + 5000)} />
      </QueryClientProvider>,
    );

    expect(rowRenders.get('Preference item 29')).toBe(2);
    expect(rowRenders.get('Preference item 10')).toBe(2);
    expect(rowRenders.get('Preference item 5')).toBe(1);
  });
});

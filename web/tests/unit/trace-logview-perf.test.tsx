import { createRef } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogLevel } from '../../src/bridge/logs';

let levelMarkRenders = 0;

vi.mock('../../src/pages/trace/Glyphs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/pages/trace/Glyphs')>();
  return {
    ...actual,
    LevelMark: (props: { l: LogLevel }) => {
      levelMarkRenders += 1;
      return actual.LevelMark(props);
    },
  };
});

import { DEFAULT_LEVELS, LogView, type LogFilters } from '../../src/pages/trace/LogView';
import type { Logs, Seq } from '../../src/pages/trace/useLogs';

const NOW = 1_700_000_000_000;

function makeLogs(count: number): Logs {
  const lines: Seq[] = Array.from({ length: count }, (_, i) => ({
    source: 'agentd',
    off: i * 100,
    at: NOW - (count - i) * 1000,
    level: 'info',
    text: `log message ${i}`,
    more: i === 5 ? ['traceback line 1', 'traceback line 2'] : [],
    turn: null,
    seq: i + 1,
    key: `agentd:${i * 100}`,
  }));
  return {
    status: 'ok',
    error: null,
    sources: [{ id: 'agentd', file: 'agentd.log', bytes: 4096, mtime: NOW, exists: true }],
    dirs: null,
    lines,
    last: count,
    truncated: new Set(),
    retry: () => {},
  };
}

const FILTERS: LogFilters = {
  on: ['agentd'],
  levels: DEFAULT_LEVELS,
  q: '',
  win: null,
  follow: true,
  pausedAt: 0,
};

describe('LogView row memoization and visibility pausing', () => {
  beforeEach(() => {
    levelMarkRenders = 0;
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('re-renders only affected log rows on selection and fold toggles', () => {
    const logs = makeLogs(40);
    const searchRef = createRef<HTMLInputElement>();
    const base = {
      logs,
      f: FILTERS,
      now: NOW,
      searchRef,
      turnNo: () => null,
      onF: () => {},
      onSelect: () => {},
      onTurn: () => {},
      onCopy: () => {},
    };

    const { rerender } = render(<LogView {...base} sel={new Set()} />);
    expect(levelMarkRenders).toBe(40);

    // Selecting one row re-renders only that row, not all 40.
    levelMarkRenders = 0;
    rerender(<LogView {...base} sel={new Set(['agentd:1000'])} now={NOW + 500} turnNo={() => null} onSelect={() => {}} />);
    expect(levelMarkRenders).toBe(1);

    // Moving selection from one row to another re-renders only the two rows.
    levelMarkRenders = 0;
    rerender(<LogView {...base} sel={new Set(['agentd:2000'])} now={NOW + 1000} turnNo={() => null} onSelect={() => {}} />);
    expect(levelMarkRenders).toBe(2);

    // Expanding traceback lines on row 5 re-renders only row 5.
    levelMarkRenders = 0;
    const row5 = document.querySelector<HTMLElement>('[data-key="agentd:500"]')!;
    fireEvent.click(row5.querySelector('button')!);
    expect(levelMarkRenders).toBe(1);
  });

  it('marks rail and main pane hidden when document visibility changes to hidden', () => {
    const logs = makeLogs(5);
    const searchRef = createRef<HTMLInputElement>();
    let state: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);

    const { container } = render(
      <LogView
        logs={logs}
        f={FILTERS}
        sel={new Set()}
        now={NOW}
        searchRef={searchRef}
        turnNo={() => null}
        onF={() => {}}
        onSelect={() => {}}
        onTurn={() => {}}
        onCopy={() => {}}
      />,
    );

    const rail = container.querySelector('aside')!;
    const main = container.querySelector('section')!;
    expect(rail.hasAttribute('data-hidden')).toBe(false);
    expect(main.hasAttribute('data-hidden')).toBe(false);

    state = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(rail.hasAttribute('data-hidden')).toBe(true);
    expect(main.hasAttribute('data-hidden')).toBe(true);

    state = 'visible';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(rail.hasAttribute('data-hidden')).toBe(false);
    expect(main.hasAttribute('data-hidden')).toBe(false);
  });
});

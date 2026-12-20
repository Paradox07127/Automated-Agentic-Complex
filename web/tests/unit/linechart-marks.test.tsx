import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LineChart, type Pt } from '../../src/charts';

afterEach(cleanup);

const t0 = 1_000_000;

describe('LineChart values', () => {
  const m = 60_000;
  const fmtT = (t: number) => String((t - t0) / m);
  const tableRows = (c: HTMLElement) => {
    fireEvent.click(c.querySelector('[data-table-toggle]') as Element);
    return [...c.querySelectorAll('[data-chart-table] tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent ?? ''));
  };

  it('builds table rows from every series’ timestamps', () => {
    const series = [
      { id: 'a', label: 'A', pts: [[t0, 1], [t0 + m, 2]] as Pt[] },
      { id: 'b', label: 'B', pts: [[t0 + 2 * m, 7]] as Pt[] },
    ];
    const { container } = render(<LineChart label="读数" series={series} w={400} fmtT={fmtT} />);
    expect(tableRows(container)).toEqual([['0', '1', '—'], ['1', '2', '—'], ['2', '—', '7']]);
    cleanup();
    const empty = render(<LineChart label="读数" series={[{ id: 'a', label: 'A', pts: [] }, series[1]!]} w={400} fmtT={fmtT} />);
    expect(tableRows(empty.container)).toEqual([['2', '—', '7']]);
  });
});

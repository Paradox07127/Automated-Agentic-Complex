import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

  it('leaves points before t0 out of the line, the table and the read-out', () => {
    const pts: Pt[] = [[t0 - 5 * m, 90], [t0 - 4 * m, 1], [t0, 3], [t0 + m, 4]];
    const { container } = render(<LineChart label="读数" series={[{ id: 'a', label: 'A', pts }]} t0={t0} t1={t0 + m} w={400} fmtT={fmtT} />);
    expect(container.querySelector('svg[role="img"]')!.getAttribute('aria-label')).not.toMatch(/90/);
    expect(container.querySelector('[data-series="a"]')!.getAttribute('d')!.match(/M[\d.]+/g)).toEqual(['M34.0']);
    expect(tableRows(container)).toEqual([['0', '3'], ['1', '4']]);
  });

  it('keeps value labels beyond yMin..yMax inside the drawing', () => {
    const h = 180;
    const fmtY = (v: number | null) => `${v} ms`;
    const peak: Pt[] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => [t0 + i * 1000, i === 3 ? 100 : 5]);
    const low: Pt[] = [[t0, 40], [t0 + 1000, 5]];
    const { container } = render(
      <>
        <LineChart label="帧时间" series={[{ id: 'p', label: 'P', pts: peak }]} yMin={0} yMax={30} h={h} w={400} fmtY={fmtY} />
        <LineChart label="帧率" series={[{ id: 'f', label: 'F', pts: low }]} yMin={20} yMax={66} h={h} w={400} fmtY={fmtY} />
      </>,
    );
    const ys = ['100 ms', '5 ms'].map((v) => [...container.querySelectorAll('text')].filter((x) => x.textContent === v).map((x) => Number(x.getAttribute('y'))));
    expect(ys.flat().length).toBeGreaterThanOrEqual(3);
    for (const y of ys.flat()) {
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(h);
    }
  });

  it('writes the table’s cells only while the table is shown', () => {
    const pts = Array.from({ length: 60 }, (_, i): Pt => [t0 + i * m, i]);
    const told = vi.fn(fmtT);
    const { container } = render(<LineChart label="读数" series={[{ id: 'a', label: 'A', pts }]} w={400} fmtT={told} />);
    expect(told.mock.calls.length).toBeLessThan(pts.length);
    expect(tableRows(container)).toHaveLength(pts.length);
  });

  it('switches to the table and back', () => {
    const { container } = render(<LineChart label="读数" series={[{ id: 'a', label: 'A', pts: [[t0, 1], [t0 + m, 2]] }]} w={400} fmtT={fmtT} />);
    const root = container.querySelector('[data-stub="LineChart"]') as HTMLElement;
    fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
    expect(root.getAttribute('data-table')).toBe('true');
    expect(root.querySelectorAll('[data-chart-table] tbody tr').length).toBeGreaterThan(0);
    expect(root.querySelector('[data-table-toggle]')?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
    expect(root.querySelector('[data-chart-table]')).toBeNull();
  });
});

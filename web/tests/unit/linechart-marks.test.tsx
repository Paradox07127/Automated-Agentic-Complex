import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { LineChart } from '../../src/charts';

it('lists every series at its own times in the table, without points before t0', () => {
  const series = [
    { id: 'a', label: 'A', pts: [[-5, 90], [0, 1], [1, 2]] as [number, number][] },
    { id: 'b', label: 'B', pts: [[2, 7]] as [number, number][] },
  ];
  render(<LineChart label="读数" series={series} t0={0} t1={2} yMin={0} yMax={10} h={120} fmtY={String} fmtT={String} limits={[]} st="ok" empty="" />);
  fireEvent.click(screen.getByRole('button'));
  const rows = screen.getAllByRole('row').slice(1);
  expect(rows.map((r) => [...r.children].map((c) => c.textContent))).toEqual([['0', '1', '—'], ['1', '2', '—'], ['2', '—', '7']]);
});

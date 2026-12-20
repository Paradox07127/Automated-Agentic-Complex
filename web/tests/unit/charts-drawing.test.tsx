import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { LineChart } from '../../src/charts';
import { LineChartDemos } from '../../src/charts/LineChart.demos';

afterEach(cleanup);

const full = LineChartDemos.find((d) => d.name !== 'empty' && !('st' in d.props))!;

describe('charts: drawing, empty state, table view', () => {
  it('LineChart switches to the table and back', () => {
    const { container } = render(<LineChart {...full.props} />);
    const root = container.querySelector('[data-stub="LineChart"]') as HTMLElement;
    fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
    expect(root.getAttribute('data-table')).toBe('true');
    expect(root.querySelectorAll('[data-chart-table] tbody tr').length).toBeGreaterThan(0);
    expect(root.querySelector('[data-table-toggle]')?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
    expect(root.querySelector('[data-chart-table]')).toBeNull();
  });
});

import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LineChart } from '../../src/charts';
import { LineChartDemos } from '../../src/charts/LineChart.demos';

afterEach(cleanup);

const full = LineChartDemos.find((d) => d.name !== 'empty' && !('st' in d.props))!;
const empty = LineChartDemos.find((d) => d.name === 'empty')!;

describe('charts: drawing, empty state, table view', () => {
  it('LineChart draws a labelled chart in a frame', () => {
    const { container } = render(<LineChart {...full.props} />);
    const root = container.querySelector('[data-stub="LineChart"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.hasAttribute('data-empty')).toBe(false);
    const drawing = root.querySelector('[role="img"][aria-label], [role="group"][aria-label]');
    expect(drawing?.getAttribute('aria-label')).toMatch(/^.+：.+/);
    expect(root.querySelector('[data-table-toggle]')?.getAttribute('aria-label')).toBe('以表格查看');
  });

  it('LineChart shows one line of reason when empty, without axes or table switch', () => {
    const { container } = render(<LineChart {...empty.props} />);
    const root = container.querySelector('[data-stub="LineChart"]') as HTMLElement;
    expect(root.hasAttribute('data-empty')).toBe(true);
    expect(root.querySelector('svg:not([aria-hidden]), [data-table-toggle], [role="img"]')).toBeNull();
    expect(root.textContent).toBe(empty.props.empty);
  });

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

  it('keeps the loading skeleton and the stale data of an error, with its time and retry', () => {
    const loading = render(<LineChart label="加载态" st="loading" series={[]} h={40} />);
    expect(loading.container.querySelector('[data-state="loading"]')).not.toBeNull();
    expect(loading.container.querySelector('[data-table-toggle]')).toBeNull();
    cleanup();
    const onRetry = vi.fn();
    const err = render(<LineChart {...LineChartDemos[0]!.props} st="error" stoppedAt={new Date(2026, 9, 29, 14, 31).getTime()} onRetry={onRetry} />);
    expect(err.container.querySelector('[data-state="error"] [data-stale] svg[role="img"]')).not.toBeNull();
    const alert = within(err.container).getByRole('alert');
    expect(alert.textContent).toContain('14:31 的数据');
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe('monochrome plus one emphasis', () => {
  it('bare writes no y ticks, end values or peak in the plot; the legend keeps the latest values', () => {
    const props = LineChartDemos.find((d) => d.name === 'emph')!.props;
    const { container } = render(<LineChart {...props} w={400} bare />);
    const texts = [...container.querySelectorAll('svg[role="img"] text')].map((t) => t.textContent ?? '');
    expect(texts.some((t) => /^-?\d+(\.\d+)?$/.test(t))).toBe(false);
    expect(container.textContent).toMatch(/精力 [-\d.]+/);
  });

  it('dashes only the limit line and labels it directly', () => {
    const { container } = render(<LineChart {...LineChartDemos.find((d) => d.name === 'limit')!.props} />);
    expect(container.querySelector('[data-limit] text')?.textContent).toBe('预算 16.7 ms');
  });
});

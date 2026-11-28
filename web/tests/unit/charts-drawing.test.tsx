import { cleanup, fireEvent, render } from '@testing-library/react';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { LineChart, LineChartDemos } from '../../src/charts';

afterEach(cleanup);

type Entry = [string, ComponentType<Record<string, unknown>>, Array<{ name: string; props: object }>];
const NEW: Entry[] = [
  ['LineChart', LineChart as never, LineChartDemos],
];

describe('charts: drawing, empty state, table view', () => {
  for (const [name, C, demos] of NEW) {
    const full = demos.find((d) => d.name !== 'empty' && !('st' in d.props))!;
    const empty = demos.find((d) => d.name === 'empty')!;

    it(`${name} draws a labelled chart in a frame`, () => {
      const { container } = render(<C {...(full.props as Record<string, unknown>)} />);
      const root = container.querySelector(`[data-stub="${name}"]`) as HTMLElement;
      expect(root).not.toBeNull();
      expect(root.hasAttribute('data-empty')).toBe(false);
      const drawing = root.querySelector('[role="img"][aria-label], [role="group"][aria-label]');
      expect(drawing?.getAttribute('aria-label')).toMatch(/^.+：.+/);
      expect(root.querySelector('[data-table-toggle]')?.getAttribute('aria-label')).toBe('以表格查看');
    });

    it(`${name} shows one line of reason when empty, without axes or table switch`, () => {
      const { container } = render(<C {...(empty.props as Record<string, unknown>)} />);
      const root = container.querySelector(`[data-stub="${name}"]`) as HTMLElement;
      expect(root.hasAttribute('data-empty')).toBe(true);
      expect(root.querySelector('svg:not([aria-hidden]), [data-table-toggle], [role="img"]')).toBeNull();
      expect(root.textContent).toBe((empty.props as { empty: string }).empty);
    });

    it(`${name} switches to the table and back`, () => {
      const { container } = render(<C {...(full.props as Record<string, unknown>)} />);
      const root = container.querySelector(`[data-stub="${name}"]`) as HTMLElement;
      fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
      expect(root.getAttribute('data-table')).toBe('true');
      expect(root.querySelectorAll('[data-chart-table] tbody tr').length).toBeGreaterThan(0);
      expect(root.querySelector('[data-table-toggle]')?.getAttribute('aria-pressed')).toBe('true');
      fireEvent.click(root.querySelector('[data-table-toggle]') as Element);
      expect(root.querySelector('[data-chart-table]')).toBeNull();
    });
  }

  it('keeps the loading skeleton and the stale data of an error', () => {
    const loading = render(<LineChart label="加载态" st="loading" series={[]} h={40} />);
    expect(loading.container.querySelector('[data-state="loading"]')).not.toBeNull();
    expect(loading.container.querySelector('[data-table-toggle]')).toBeNull();
    cleanup();
    const err = render(<LineChart {...LineChartDemos[0]!.props} st="error" />);
    expect(err.container.querySelector('[data-state="error"] [data-stale] svg[role="img"]')).not.toBeNull();
  });
});

describe('monochrome plus one emphasis', () => {
  it('draws series in ink greys and the emph one in the emphasis colour', () => {
    const { container } = render(<LineChart {...LineChartDemos.find((d) => d.name === 'emph')!.props} />);
    expect(container.querySelector('path[data-series="e"]')?.getAttribute('stroke')).toBe('var(--v3-emph)');
    // The emphasis is ink on paper, so the other series start one step lighter.
    expect(container.querySelector('path[data-series="m"]')?.getAttribute('stroke')).toBe('var(--v3-ink-2)');
  });

  it('bare writes no y ticks, end values or peak in the plot; the legend keeps the latest values', () => {
    const props = LineChartDemos.find((d) => d.name === 'emph')!.props;
    const { container } = render(<LineChart {...props} w={400} bare />);
    const texts = [...container.querySelectorAll('svg[role="img"] text')].map((t) => t.textContent ?? '');
    expect(texts.some((t) => /^-?\d+(\.\d+)?$/.test(t))).toBe(false);
    expect(container.textContent).toMatch(/精神 [-\d.]+/);
  });

  it('dashes only the limit line and labels it directly', () => {
    const { container } = render(<LineChart {...LineChartDemos.find((d) => d.name === 'limit')!.props} />);
    expect(container.querySelector('[data-limit] text')?.textContent).toBe('预算 16.7 ms');
  });
});

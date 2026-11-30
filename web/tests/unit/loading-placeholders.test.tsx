import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ChartState } from '../../src/charts/ChartState';

afterEach(cleanup);

describe('loading placeholders', () => {
  it('ChartState loading shows the chart skeleton, not text', () => {
    const { container } = render(
      <ChartState state="loading" emptyText="空" height={48}>
        图
      </ChartState>,
    );
    expect(container.querySelector('[aria-busy="true"] i[aria-hidden="true"]')).not.toBeNull();
    expect(container.textContent).not.toContain('正在读取');
  });
});

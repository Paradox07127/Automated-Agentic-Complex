import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataTable } from '../../src/charts/ChartTable';

afterEach(cleanup);

describe('pick targets are keyboard buttons', () => {
  const press = (el: Element, key: string) => fireEvent.keyDown(el, { key });

  it('DataTable rows with onRow', () => {
    const onRow = vi.fn();
    const { container } = render(<DataTable caption="表" columns={[{ label: '名' }]} rows={[{ key: 'a', cells: ['A'] }, { key: 'b', cells: ['B'] }]} onRow={onRow} />);
    const rows = [...container.querySelectorAll('tbody tr')];
    for (const r of rows) expect(r.getAttribute('tabindex')).toBe('0');
    press(rows[1]!, 'Enter');
    expect(onRow).toHaveBeenCalledWith('b');
    cleanup();
    const still = render(<DataTable caption="表" columns={[{ label: '名' }]} rows={[{ key: 'a', cells: ['A'] }]} />);
    expect(still.container.querySelector('tbody tr[tabindex]')).toBeNull();
  });
});

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NumberField, parseTime, TimeField } from '../../src/ui';

afterEach(cleanup);

describe('NumberField', () => {
  const commit = (box: HTMLElement, text: string) => {
    fireEvent.change(box, { target: { value: text } });
    fireEvent.blur(box);
  };

  it('saves an empty box as null where the row allows 不限', () => {
    const onChange = vi.fn();
    render(<NumberField label="每日 Token 上限" value={2000} min={1} max={1e12} nullable onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '每日 Token 上限' }) as HTMLInputElement;
    commit(box, '');
    expect(onChange).toHaveBeenLastCalledWith(null);
    cleanup();
    render(<NumberField label="每日 Token 上限" value={null} min={1} max={1e12} nullable onChange={onChange} />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).placeholder).toBe('不限');
  });

  it('clamps a value out of range and goes back on text that is no number', () => {
    const onChange = vi.fn();
    render(<NumberField label="单价" value={3} min={0} max={1000} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '单价' }) as HTMLInputElement;
    commit(box, '5000');
    expect(onChange).toHaveBeenLastCalledWith(1000);
    commit(box, '-2');
    expect(onChange).toHaveBeenLastCalledWith(0);
    onChange.mockClear();
    commit(box, 'abc');
    expect(onChange).not.toHaveBeenCalled();
    expect(box.value).toBe('3');
  });
});

describe('TimeField', () => {
  it('reads 7, 0730 and 7:30; an hour-only row refuses minutes', () => {
    expect(parseTime('7', 'minute')).toBe(7 * 60);
    expect(parseTime('0730', 'minute')).toBe(7 * 60 + 30);
    expect(parseTime('7:30', 'minute')).toBe(7 * 60 + 30);
    expect(parseTime('24:00', 'minute')).toBeNull();
    expect(parseTime('7', 'hour')).toBe(7 * 60);
    expect(parseTime('07:00', 'hour')).toBe(7 * 60);
    expect(parseTime('7:30', 'hour')).toBeNull();
  });

  it('takes 0730 typed into the hour part and moves on to the minutes', () => {
    const onChange = vi.fn();
    render(<TimeField label="时间" value={18 * 60 + 30} onChange={onChange} />);
    const h = screen.getByRole('spinbutton', { name: '时间 时' });
    h.focus();
    for (const key of ['0', '7']) fireEvent.keyDown(h, { key });
    const m = screen.getByRole('spinbutton', { name: '时间 分' });
    expect(document.activeElement).toBe(m);
    for (const key of ['3', '0']) fireEvent.keyDown(m, { key });
    fireEvent.keyDown(m, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(7 * 60 + 30);
  });

  it('shows only the hour part on an hour-only row and refuses a pasted time with minutes', () => {
    const onChange = vi.fn();
    render(<TimeField label="简报生成时间" precision="hour" value={9 * 60} onChange={onChange} />);
    expect(screen.queryByRole('spinbutton', { name: '简报生成时间 分' })).toBeNull();
    const h = screen.getByRole('spinbutton', { name: '简报生成时间 时' });
    fireEvent.paste(h, { clipboardData: { getData: () => '7:30' } });
    fireEvent.keyDown(h, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.paste(h, { clipboardData: { getData: () => '21' } });
    fireEvent.keyDown(h, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(21 * 60);
  });

  it('saves a time still being set when the page goes away with it', () => {
    const onChange = vi.fn();
    const { unmount } = render(<TimeField label="简报生成时间" precision="hour" value={9 * 60} onChange={onChange} />);
    const h = screen.getByRole('spinbutton', { name: '简报生成时间 时' });
    h.focus();
    fireEvent.keyDown(h, { key: 'ArrowUp' });
    expect(onChange).not.toHaveBeenCalled();
    unmount();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(10 * 60);
  });

  it('opens hour and minute columns to pick from', () => {
    const onChange = vi.fn();
    render(<TimeField label="时间" value={18 * 60 + 30} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '选择时间' }));
    const pop = screen.getByRole('dialog', { name: '选择时间' });
    expect(within(pop).getAllByRole('option')).toHaveLength(24 + 60);
    fireEvent.click(within(screen.getByRole('listbox', { name: '时间 时' })).getByRole('option', { name: '07' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '时间 分' })).getByRole('option', { name: '45' }));
    expect(onChange).toHaveBeenLastCalledWith(7 * 60 + 45);
  });
});

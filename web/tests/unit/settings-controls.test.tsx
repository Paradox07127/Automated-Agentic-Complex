import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NumberField, parseTime, PresetField, TimeField } from '../../src/ui';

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

  it('steps from the typed number when + is pressed before the save of the old one returns', () => {
    const onChange = vi.fn();
    render(<NumberField label="上下文窗口" value={10} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '上下文窗口' }) as HTMLInputElement;
    box.focus();
    fireEvent.change(box, { target: { value: '50' } });
    const inc = screen.getByRole('button', { name: '增加上下文窗口' });
    // The browser moves focus off the box on a press it did not cancel.
    if (fireEvent.mouseDown(inc)) fireEvent.blur(box);
    fireEvent.click(inc);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(51);
  });

  it('lets + step from a typed number below a saved maximum, since the press keeps focus in the box', () => {
    const onChange = vi.fn();
    render(<NumberField label="上下文窗口" value={100} min={0} max={100} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '上下文窗口' }) as HTMLInputElement;
    box.focus();
    fireEvent.change(box, { target: { value: '50' } });
    const inc = screen.getByRole('button', { name: '增加上下文窗口' });
    expect(inc.getAttribute('aria-disabled')).not.toBe('true');
    fireEvent.mouseDown(inc);
    fireEvent.click(inc);
    expect(onChange).toHaveBeenLastCalledWith(51);
  });

  it('keeps the plain number in a formatted box while it has focus, so it can be edited again', () => {
    const onChange = vi.fn();
    const k = (v: number) => `${v / 1000}k`;
    const { rerender } = render(<NumberField label="最大输出" value={128000} step={1000} format={k} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '最大输出' }) as HTMLInputElement;
    fireEvent.focus(box);
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(129000);
    rerender(<NumberField label="最大输出" value={129000} step={1000} format={k} onChange={onChange} />);
    expect(box.value).toBe('129000');
    fireEvent.change(box, { target: { value: '130000' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(130000);
    fireEvent.blur(box);
    expect(box.value).toBe('129k');
  });

  it('reads commas only as thousands separators', () => {
    const onChange = vi.fn();
    render(<NumberField label="费用上限" value={20} min={0} nullable onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '费用上限' }) as HTMLInputElement;
    commit(box, '1,5');
    commit(box, ',');
    expect(onChange).not.toHaveBeenCalled();
    commit(box, '1,000');
    expect(onChange).toHaveBeenLastCalledWith(1000);
  });

  it('steps from a typed number written with thousands separators', () => {
    const onChange = vi.fn();
    render(<NumberField label="费用上限" value={50} onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '费用上限' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: '1,000' } });
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(onChange).toHaveBeenLastCalledWith(1001);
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

  it('does not offer the minute that would make the time the other end of the span', () => {
    const onChange = vi.fn();
    render(<TimeField label="开始" value={12 * 60} exclude={13 * 60} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '选择开始' }));
    fireEvent.click(within(screen.getByRole('listbox', { name: '开始 时' })).getByRole('option', { name: '13' }));
    const minutes = screen.getByRole('listbox', { name: '开始 分' });
    expect(within(minutes).queryByRole('option', { name: '00' })).toBeNull();
    fireEvent.click(within(minutes).getByRole('option', { name: '01' }));
    expect(onChange).toHaveBeenLastCalledWith(13 * 60 + 1);
  });

  it('never shows the other end of the span after an hour is picked, and closing saves what it shows', () => {
    const onChange = vi.fn();
    render(<TimeField label="开始" value={12 * 60} exclude={13 * 60} onChange={onChange} />);
    const trigger = screen.getByRole('button', { name: '选择开始' });
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole('listbox', { name: '开始 时' })).getByRole('option', { name: '13' }));
    expect(screen.getByRole('group', { name: '开始' }).textContent).toContain('13:01');
    const minutes = screen.getByRole('listbox', { name: '开始 分' });
    expect(document.getElementById(minutes.getAttribute('aria-activedescendant')!)?.textContent).toBe('01');
    fireEvent.keyDown(minutes, { key: 'ArrowDown' });
    expect(screen.getByRole('group', { name: '开始' }).textContent).toContain('13:02');
    fireEvent.click(trigger);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(13 * 60 + 2);
  });

  it('Escape puts back the time a form had before the edit, when the form takes each unsaved time as its value', () => {
    let at = 18 * 60 + 30;
    function Form() {
      const [v, setV] = useState(at);
      at = v;
      return <TimeField label="时间" value={v} onChange={setV} onInput={setV} />;
    }
    render(<Form />);
    const h = screen.getByRole('spinbutton', { name: '时间 时' });
    h.focus();
    fireEvent.keyDown(h, { key: 'ArrowUp' });
    expect(at).toBe(19 * 60 + 30);
    fireEvent.keyDown(h, { key: 'Escape' });
    expect(at).toBe(18 * 60 + 30);
    expect(h.getAttribute('aria-valuenow')).toBe('18');
  });

  it('steps the minute list from a typed time the list leaves out to its neighbour', () => {
    render(<TimeField label="开始" value={12 * 60} exclude={13 * 60} />);
    const h = screen.getByRole('spinbutton', { name: '开始 时' });
    h.focus();
    for (const key of ['1', '3']) fireEvent.keyDown(h, { key });
    fireEvent.click(screen.getByRole('button', { name: '选择开始' }));
    const minutes = screen.getByRole('listbox', { name: '开始 分' });
    expect(minutes.getAttribute('aria-activedescendant')).toBeNull();
    fireEvent.keyDown(minutes, { key: 'ArrowDown' });
    expect(screen.getByRole('group', { name: '开始' }).textContent).toContain('13:01');
  });
});

describe('PresetField', () => {
  const presets = [{ value: 'unset', label: '服务默认' }];

  it('keeps the number box while a custom number is saved and folds it when the value goes back to a preset', () => {
    const field = (value: string | number | null) => <PresetField label="温度" presets={presets} value={value} min={0} max={2} step={0.1} />;
    const { rerender } = render(field('unset'));
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    const box = screen.getByRole('spinbutton');
    expect(document.activeElement).toBe(box);
    rerender(field(0.7));
    expect(screen.getByRole('spinbutton')).toBe(box);
    expect(document.activeElement).toBe(box);
    rerender(field('unset'));
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('does not take focus when a number comes back from outside after 自定义 was folded away', () => {
    const field = (value: string | number | null) => (
      <>
        <PresetField label="温度" presets={presets} value={value} min={0} max={2} step={0.1} />
        <button type="button">撤销</button>
      </>
    );
    const undo = () => screen.getByRole('button', { name: '撤销' });
    const { rerender } = render(field('unset'));
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    fireEvent.click(screen.getByRole('radio', { name: '服务默认' }));
    undo().focus();
    rerender(field(0.7));
    expect(document.activeElement).toBe(undo());
    rerender(field('unset'));
    fireEvent.click(screen.getByRole('radio', { name: '自定义' }));
    rerender(field(0.5));
    rerender(field('unset'));
    undo().focus();
    rerender(field(0.5));
    expect(document.activeElement).toBe(undo());
  });
});

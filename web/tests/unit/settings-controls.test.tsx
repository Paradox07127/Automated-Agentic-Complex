import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NumberField, Slider, TimeField } from '../../src/ui';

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
    expect(screen.getByRole('status').textContent).toBe('单价最大为 1000，已按上限取值');
    commit(box, '-2');
    expect(onChange).toHaveBeenLastCalledWith(0);
    onChange.mockClear();
    commit(box, 'abc');
    expect(onChange).not.toHaveBeenCalled();
    expect(box.value).toBe('3');
    expect(screen.getByRole('status').textContent).toBe('单价没有更改：请输入数字');
  });

  it('reads commas only as thousands separators', () => {
    const onChange = vi.fn();
    render(<NumberField label="费用上限" value={20} min={0} nullable onChange={onChange} />);
    const box = screen.getByRole('spinbutton', { name: '费用上限' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: '１' } });
    fireEvent.keyDown(box, { key: 'ArrowUp', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(box.value).toBe('１');
    commit(box, '1,5');
    commit(box, ',');
    expect(onChange).not.toHaveBeenCalled();
    commit(box, '1,000');
    expect(onChange).toHaveBeenLastCalledWith(1000);
  });
});

it('a slider reads a typed number as every other box does, and says when it took the limit', () => {
  const onChange = vi.fn();
  render(<Slider label="音量" value={50} min={0} max={2000} onChange={onChange} />);
  for (const [text, saved] of [['1,500', 1500], ['３０', 30], ['9,999', 2000]] as const) {
    fireEvent.click(screen.getByRole('button', { name: '音量：50，点击输入' }));
    const box = screen.getByRole('spinbutton');
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(screen.getByRole<HTMLInputElement>('spinbutton').value).toBe(text);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith(saved);
  }
  expect(screen.getByRole('status').textContent).toBe('音量最大为 2000，已按上限取值');
});

it('a wheel over a focused slider or time scrolls the page and changes nothing', () => {
  const onChange = vi.fn();
  render(<><Slider label="音量" value={50} min={0} max={100} onChange={onChange} /><TimeField label="开始" value={9 * 60} onChange={onChange} onInput={onChange} /></>);
  for (const el of [screen.getByRole('slider', { name: '音量' }), screen.getByRole('spinbutton', { name: '开始 时' })]) {
    el.focus();
    // False once a listener keeps the page still.
    expect(fireEvent.wheel(el, { deltaY: 100 })).toBe(true);
  }
  expect(onChange).not.toHaveBeenCalled();
});

describe('TimeField', () => {
  it('saves a time still being set when the page goes away with it', () => {
    const onChange = vi.fn();
    const { unmount } = render(<TimeField label="简报生成时间" value={9 * 60} onChange={onChange} />);
    const h = screen.getByRole('spinbutton', { name: '简报生成时间 时' });
    h.focus();
    fireEvent.keyDown(h, { key: 'ArrowUp' });
    expect(onChange).not.toHaveBeenCalled();
    unmount();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(10 * 60);
  });

  it('a digit after Home or End starts a new number', () => {
    const onChange = vi.fn();
    render(<TimeField label="开始" value={9 * 60} onChange={onChange} />);
    const h = screen.getByRole('spinbutton', { name: '开始 时' });
    h.focus();
    for (const key of ['1', 'Home', '5', 'Enter']) fireEvent.keyDown(h, { key });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(5 * 60);
  });

  it.each(['click', 'Enter'])('a minute picked by %s before the hour waits for the hour', (how) => {
    const onChange = vi.fn();
    render(<TimeField label="开始" value={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '选择开始' }));
    const minutes = within(screen.getByRole('listbox', { name: '开始 分' }));
    if (how === 'click') fireEvent.click(minutes.getByRole('option', { name: '30' }));
    else {
      const list = screen.getByRole('listbox', { name: '开始 分' });
      for (const key of ['End', 'ArrowUp', 'Enter']) fireEvent.keyDown(list, { key });
    }
    fireEvent.click(within(screen.getByRole('listbox', { name: '开始 时' })).getByRole('option', { name: '08' }));
    fireEvent.keyDown(screen.getByRole('listbox', { name: '开始 时' }), { key: 'Enter' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(8 * 60 + (how === 'click' ? 30 : 58));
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
});
